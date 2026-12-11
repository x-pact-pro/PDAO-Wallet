import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import type { ExchangeCatalogService } from './lib/exchangeCatalog'
import './ServiceInputEditor.css'

type InputRecord = Record<string, unknown>
type SchemaField = { title?: unknown; description?: unknown; type?: unknown; enum?: unknown; default?: unknown; format?: unknown }

export function numericInputValue(type: string, raw: string): number | string {
  if (type === 'integer') return /^-?\d+$/.test(raw) && raw !== '-0' ? Number(raw) : raw
  if (type !== 'number' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) || raw === '-0') return raw
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : raw
}

export function numericInputText(draft: string | undefined, current: unknown): string {
  if (draft !== undefined) return draft
  return typeof current === 'string' || typeof current === 'number' ? String(current) : ''
}

export function shouldResetNumericDrafts(value: string, lastLocalValue: string | null): boolean {
  return lastLocalValue !== value
}

function readObject(value: string): InputRecord {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as InputRecord : {}
  } catch { return {} }
}

function titleFor(name: string, field: SchemaField) {
  if (typeof field.title === 'string' && field.title.trim()) return field.title
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^\w/, character => character.toUpperCase())
}

function simpleField(field: unknown): field is SchemaField {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return false
  const value = field as SchemaField
  return ['string', 'number', 'integer', 'boolean'].includes(String(value.type)) ||
    (Array.isArray(value.enum) && value.enum.every(item => ['string', 'number', 'boolean'].includes(typeof item)))
}

export default function ServiceInputEditor({ service, value, onChange }: {
  service: ExchangeCatalogService
  value: string
  onChange: (value: string) => void
}) {
  const schema = service.input_schema
  const fields = useMemo(() => {
    const properties = schema?.properties
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return []
    return Object.entries(properties as Record<string, unknown>).filter((entry): entry is [string, SchemaField] => simpleField(entry[1]))
  }, [schema])
  const required = new Set(Array.isArray(schema?.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [])
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({})
  const lastLocalValue = useRef<string | null>(value)
  useEffect(() => {
    if (shouldResetNumericDrafts(value, lastLocalValue.current)) setNumericDrafts({})
    lastLocalValue.current = value
  }, [value])
  useEffect(() => {
    setNumericDrafts({})
    lastLocalValue.current = value
  }, [service.id])
  const formValue = readObject(value)
  const hasAdvancedFields = fields.length === 0 || fields.length !== Object.keys(
    schema?.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties as object : {},
  ).length

  function update(name: string, nextValue: unknown) {
    const next = readObject(value)
    if (nextValue === undefined) delete next[name]
    else next[name] = nextValue
    const serialized = JSON.stringify(next, null, 2)
    lastLocalValue.current = serialized
    onChange(serialized)
  }

  function updateText(event: ChangeEvent<HTMLTextAreaElement>) {
    lastLocalValue.current = null
    setNumericDrafts({})
    onChange(event.target.value)
  }

  return <div className="service-input-editor">
    {fields.length > 0 ? <div className="service-input-fields">
      {fields.map(([name, field]) => {
        const label = titleFor(name, field)
        const description = typeof field.description === 'string' ? field.description : ''
        const options = Array.isArray(field.enum) ? field.enum : undefined
        const type = typeof field.type === 'string' ? field.type : typeof options?.[0]
        const current = formValue[name]
        return <label className="service-input-field" key={name}>
          <span>{label}{required.has(name) && <i aria-label="required">*</i>}</span>
          {options ? <select value={current === undefined ? '' : String(current)} onChange={event => {
            const selected = options.find(option => String(option) === event.target.value)
            update(name, selected)
          }}>
            <option value="">Choose {label.toLowerCase()}</option>
            {options.map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}
          </select> : type === 'boolean' ? <input type="checkbox" checked={current === true} onChange={event => update(name, event.target.checked)} />
            : <input type={field.format === 'url' ? 'url' : 'text'} inputMode={type === 'number' || type === 'integer' ? 'decimal' : 'text'}
              value={type === 'number' || type === 'integer' ? numericInputText(numericDrafts[name], current)
                : typeof current === 'string' || typeof current === 'number' ? String(current) : ''}
              placeholder={typeof field.default === 'string' || typeof field.default === 'number' ? String(field.default) : `Enter ${label.toLowerCase()}`}
              onChange={event => {
                const raw = event.target.value
                if (type === 'number' || type === 'integer') setNumericDrafts(previous => ({ ...previous, [name]: raw }))
                if (!raw) { update(name, required.has(name) ? '' : undefined); return }
                // Preserve intermediate decimal/sign forms in this controlled field.
                update(name, type === 'number' || type === 'integer' ? numericInputValue(type, raw) : raw)
              }}
              onBlur={type === 'number' || type === 'integer' ? event => {
                const parsed = numericInputValue(type, event.currentTarget.value)
                if (typeof parsed !== 'number') return
                update(name, parsed)
                setNumericDrafts(previous => {
                  const next = { ...previous }
                  delete next[name]
                  return next
                })
              } : undefined} />}
          {description && <small>{description}</small>}
        </label>
      })}
    </div> : <p className="service-input-hint">Add the details requested by this service.</p>}
    {hasAdvancedFields && <details className="service-input-advanced" open={advancedOpen} onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
      <summary>Advanced input</summary>
      <label>Service data<textarea value={value} onChange={updateText} spellCheck={false} /></label>
      <small>Keep private keys and recovery phrases out of service requests.</small>
    </details>}
  </div>
}
