import { useEffect, useId, useState } from 'react'
import type { ExchangeCatalogService } from './lib/exchangeCatalog'
import { simpleEvidenceRecord } from './verificationEvidence'

type InputObject = Record<string, unknown>
type InputMode = 'asset' | 'record'

const NETWORK_LABELS: Record<string, string> = {
  'solana-mainnet-beta': 'Solana Mainnet',
  'ethereum-mainnet': 'Ethereum Mainnet',
  'base-mainnet': 'Base Mainnet',
  'arbitrum-mainnet': 'Arbitrum Mainnet',
}

function parseObject(value: string): InputObject | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as InputObject : undefined
  } catch { return undefined }
}

function isObject(value: unknown): value is InputObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export default function VerificationInputEditor({ service, value, onChange }: {
  service: ExchangeCatalogService
  value: string
  onChange: (value: string) => void
}) {
  const supported = service.supported_target_networks?.filter(network => network in NETWORK_LABELS) ?? Object.keys(NETWORK_LABELS)
  const networks = supported.length ? supported : ['solana-mainnet-beta']
  const addressHelpId = useId()
  const allowsRecords = service.id === 'verify.basic'
  const initialInput = parseObject(value) ?? {}
  const initialRecord = allowsRecords && isObject(initialInput.record) ? initialInput.record : undefined
  const initialRecordEntries = Object.entries(initialRecord ?? {})
  const [mode, setMode] = useState<InputMode>(initialRecord ? 'record' : 'asset')
  const [network, setNetwork] = useState(typeof initialInput.network === 'string' && networks.includes(initialInput.network)
    ? initialInput.network : networks.includes('solana-mainnet-beta') ? 'solana-mainnet-beta' : networks[0]!)
  const [address, setAddress] = useState(typeof initialInput.mint === 'string' ? initialInput.mint
    : typeof initialInput.asset === 'string' ? initialInput.asset : '')
  const [recordText, setRecordText] = useState(initialRecord ? JSON.stringify(initialRecord, null, 2) : '{}')
  const [recordLabel, setRecordLabel] = useState(initialRecordEntries.length === 1 && typeof initialRecordEntries[0]![1] === 'string'
    ? initialRecordEntries[0]![0] : 'evidence')
  const [recordDetails, setRecordDetails] = useState(initialRecordEntries.length === 1 && typeof initialRecordEntries[0]![1] === 'string'
    ? initialRecordEntries[0]![1] as string : '')
  const [advancedRecord, setAdvancedRecord] = useState(false)

  useEffect(() => {
    const input = parseObject(value)
    if (!input) return
    const record = isObject(input.record) ? input.record : undefined
    setMode(allowsRecords && record ? 'record' : 'asset')
    const nextNetwork = typeof input.network === 'string' && networks.includes(input.network) ? input.network : networks[0]!
    setNetwork(nextNetwork)
    setAddress(typeof input.mint === 'string' ? input.mint : typeof input.asset === 'string' ? input.asset : '')
    if (record) {
      const entries = Object.entries(record)
      setRecordText(JSON.stringify(record, null, 2))
      if (entries.length === 1 && typeof entries[0]![1] === 'string') {
        setRecordLabel(entries[0]![0])
        setRecordDetails(entries[0]![1] as string)
      } else {
        setRecordLabel('evidence')
        setRecordDetails('')
      }
    }
  }, [allowsRecords, networks.join(','), value])

  function updateAsset(nextAddress: string, nextNetwork = network) {
    const input = parseObject(value) ?? {}
    const next: InputObject = { ...input, network: nextNetwork }
    delete next.record
    delete next.mint
    delete next.asset
    if (nextAddress.trim()) next[nextNetwork === 'solana-mainnet-beta' ? 'mint' : 'asset'] = nextAddress
    onChange(JSON.stringify(next, null, 2))
  }

  function selectMode(nextMode: InputMode) {
    setMode(nextMode)
    const input = parseObject(value) ?? {}
    delete input.record
    delete input.mint
    delete input.asset
    if (nextMode === 'record') {
      delete input.network
      input.record = {}
      setRecordText('{}')
    } else {
      const nextNetwork = networks.includes(network) ? network : networks[0]!
      input.network = nextNetwork
    }
    onChange(JSON.stringify(input, null, 2))
  }

  function editRecord(nextText: string) {
    setRecordText(nextText)
    let parsed: unknown
    try { parsed = JSON.parse(nextText) } catch { onChange(nextText); return }
    if (!isObject(parsed) || Object.keys(parsed).length === 0) { onChange(nextText); return }
    const input = parseObject(value) ?? {}
    delete input.network
    delete input.mint
    delete input.asset
    input.record = parsed
    onChange(JSON.stringify(input, null, 2))
  }

  function updateSimpleRecord(label: string, details: string) {
    const input = parseObject(value) ?? {}
    delete input.network
    delete input.mint
    delete input.asset
    // Preserve the user's in-progress label and trailing spaces/newlines.
    const record = simpleEvidenceRecord(label, details)
    input.record = record
    setRecordText(JSON.stringify(record, null, 2))
    onChange(JSON.stringify(input, null, 2))
  }

  const solana = network === 'solana-mainnet-beta'
  const addressPattern = solana ? '[1-9A-HJ-NP-Za-km-z]{32,44}' : '0x[0-9a-fA-F]{40}'
  const addressIsInvalid = Boolean(address && !new RegExp(`^${addressPattern}$`).test(address))
  return <div className="verification-input-editor">
    <div className="verification-input-heading">
      <span>What would you like to verify?</span>
      {allowsRecords && <div className="verification-input-modes" role="group" aria-label="Verification input type">
        <button type="button" className={mode === 'asset' ? 'is-selected' : ''} aria-pressed={mode === 'asset'} onClick={() => selectMode('asset')}>Token or contract</button>
        <button type="button" className={mode === 'record' ? 'is-selected' : ''} aria-pressed={mode === 'record'} onClick={() => selectMode('record')}>Evidence record</button>
      </div>}
    </div>
    {mode === 'asset' ? <div className="verification-input-fields">
      <label>Network<select value={network} onChange={event => {
        const next = event.target.value
        setNetwork(next)
        updateAsset(address, next)
      }}>
        {networks.map(id => <option key={id} value={id}>{NETWORK_LABELS[id] ?? id}</option>)}
      </select></label>
      <label>{solana ? 'Token address' : 'Contract address'}<input type="text" inputMode="text" autoCapitalize="off" autoCorrect="off"
        spellCheck={false} autoComplete="off" required pattern={addressPattern} aria-describedby={addressHelpId} aria-invalid={addressIsInvalid} value={address}
        placeholder={solana ? 'Paste the public token address' : 'Paste the public contract address'}
        onChange={event => { setAddress(event.target.value); updateAsset(event.target.value) }} /></label>
      <p id={addressHelpId} role={addressIsInvalid ? 'alert' : undefined} className={`verification-input-help${addressIsInvalid ? ' is-invalid' : ''}`}>
        {addressIsInvalid
          ? solana ? 'This does not look like a Solana token address.' : 'This does not look like a contract address for this network.'
          : 'Enter the token’s public address on this network, not your personal wallet address.'}
      </p>
    </div> : <div className="verification-record-simple">
      <label>Evidence label<input value={recordLabel} maxLength={80} placeholder="e.g. source" onChange={event => {
        setRecordLabel(event.target.value)
        updateSimpleRecord(event.target.value, recordDetails)
      }} /></label>
      <label>Evidence details<textarea value={recordDetails} maxLength={4000} placeholder="Add the public details you want to record" onChange={event => {
        setRecordDetails(event.target.value)
        updateSimpleRecord(recordLabel, event.target.value)
      }} /></label>
      <details className="verification-record-advanced" open={advancedRecord} onToggle={event => setAdvancedRecord(event.currentTarget.open)}>
        <summary>Advanced JSON</summary>
        <textarea value={recordText} onChange={event => editRecord(event.target.value)} spellCheck={false} aria-label="Advanced evidence JSON" />
      </details>
      <p id="verification-record-help" className="verification-input-help">This records the details you provide. It does not independently verify claims or visit links. Never include private keys or recovery phrases.</p>
    </div>}
  </div>
}
