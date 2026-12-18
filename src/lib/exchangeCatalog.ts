import { LEGACY_PRIVATEPAY_ORIGIN, PREVIOUS_PRIVATEPAY_ORIGIN, PRIVATEPAY_ORIGIN } from './exchangeOrigin'

export const privatePayServiceId = 'privatepay.x402'

export function catalogPublicLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return
  try {
    const url = new URL(value)
    if (url.username || url.password) return
    if (url.origin === PREVIOUS_PRIVATEPAY_ORIGIN || url.origin === LEGACY_PRIVATEPAY_ORIGIN) {
      url.host = new URL(PRIVATEPAY_ORIGIN).host
    }
    return url.href
  } catch { return undefined }
}

export type ExchangeCatalogService = { id?: string; name?: string; title?: string; description?: string; summary?: string; category?: string; privatepay_x402_available?: boolean; price?: number | string | null; currency?: string; pricing?: unknown; public_url?: string; input?: string; input_schema?: Record<string, unknown>; input_requirements?: Record<string, unknown>; free?: boolean; status?: string; execution?: string; payment_network?: string; supported_target_networks?: string[] }

type CatalogTerms = {
  id?: string
  price?: unknown
  currency?: unknown
  free?: unknown
  payment_network?: unknown
  supported_target_networks?: unknown
}

type CatalogPrice = { kind: 'paid' | 'free' | 'variable' | 'unavailable'; label: string }

export function catalogPrice(service: CatalogTerms): CatalogPrice {
  if (service.id === privatePayServiceId) return { kind: 'variable', label: 'Quoted in PrivatePAY' }
  const { price, currency, free } = service
  const amount = typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price) ? Number(price) : price
  if (free === true && amount === 0) return { kind: 'free', label: 'Free' }
  if (free !== true && typeof amount === 'number' && Number.isFinite(amount) && amount > 0 &&
      typeof currency === 'string' && /^[A-Z][A-Z0-9]{1,11}$/.test(currency)) {
    return { kind: 'paid', label: `${price} ${currency}` }
  }
  return { kind: 'unavailable', label: 'Price unavailable' }
}

const networkNames = new Map([
  ['solana-mainnet-beta', 'Solana Mainnet'],
  ['ethereum-mainnet', 'Ethereum Mainnet'],
  ['base-mainnet', 'Base Mainnet'],
  ['arbitrum-mainnet', 'Arbitrum Mainnet'],
])

export function catalogTargetNetworks(service: CatalogTerms): string[] | undefined {
  const networks: unknown = service.supported_target_networks
  if (!Array.isArray(networks) || !networks.every(network => typeof network === 'string' && network.trim())) return undefined
  return [...new Set(networks)]
}

export function catalogNetworks(service: CatalogTerms) {
  const networks = catalogTargetNetworks(service)
  return {
    targets: !networks ? 'Unavailable' : networks.length ? networks.map(network => networkNames.get(network) ?? network).join(', ') : 'No blockchain target',
    payment: typeof service.payment_network === 'string' && service.payment_network.trim()
      ? networkNames.get(service.payment_network) ?? service.payment_network
      : 'Unavailable',
  }
}

export function catalogCounts(services: CatalogTerms[]) {
  const capabilities = services.filter(service => service.id !== privatePayServiceId)
  return {
    capabilities: capabilities.length,
    paid: capabilities.filter(service => catalogPrice(service).kind === 'paid').length,
    free: capabilities.filter(service => catalogPrice(service).kind === 'free').length,
    paymentService: capabilities.length < services.length,
  }
}

export function serviceInputTemplate(service: ExchangeCatalogService): string {
  if (service.id === 'verify.basic' || service.id === 'verify.deep') {
    const networks = catalogTargetNetworks(service) ?? []
    const network = networks.includes('solana-mainnet-beta') ? 'solana-mainnet-beta' : networks[0]
    if (network === 'solana-mainnet-beta' || !network) return JSON.stringify({ network: 'solana-mainnet-beta' }, null, 2)
    return JSON.stringify({ network }, null, 2)
  }
  const schema = service.input_schema as {
    properties?: Record<string, { default?: unknown; type?: unknown }>
    required?: unknown
  } | undefined
  const properties = schema?.properties ?? {}
  const input: Record<string, unknown> = {}
  for (const [name, property] of Object.entries(properties)) {
    if (!property || typeof property !== 'object' || Array.isArray(property)) continue
    if (Object.hasOwn(property, 'default')) input[name] = property.default
  }
  return JSON.stringify(input, null, 2)
}

export function validateServiceInput(inputSchema: Record<string, unknown> | undefined, text: string, serviceId?: string): string | undefined {
  let value: unknown
  try { value = JSON.parse(text) }
  catch { return 'Enter valid JSON before running this service.' }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Service input must be a JSON object.'
  if (!inputSchema) return

  const root = value as Record<string, unknown>
  if (serviceId === 'verify.basic' && isRecordValue(root.record)) {
    const entries = Object.entries(root.record)
    if (entries.length === 1) {
      const [label, details] = entries[0]!
      if (typeof details === 'string') {
        if (!label.trim() && details.trim()) return 'Enter a label for this evidence detail.'
        if (!label.trim() || !details.trim()) return 'Add an evidence label and details to continue.'
      }
    }
  }
  const matchesType = (candidate: unknown, expected: unknown): boolean => {
    const types = Array.isArray(expected) ? expected : [expected]
    return types.some(type => {
      if (type === 'null') return candidate === null
      if (type === 'string') return typeof candidate === 'string'
      if (type === 'object') return Boolean(candidate) && typeof candidate === 'object' && !Array.isArray(candidate)
      if (type === 'array') return Array.isArray(candidate)
      if (type === 'number') return typeof candidate === 'number' && Number.isFinite(candidate)
      if (type === 'integer') return typeof candidate === 'number' && Number.isSafeInteger(candidate)
      if (type === 'boolean') return typeof candidate === 'boolean'
      return false
    })
  }
  const objectSchemaError = (schema: Record<string, unknown>, candidate: Record<string, unknown>): string | undefined => {
    const schemaProperties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, unknown> : {}
    const required = Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === 'string') : []
    if (typeof schema.minProperties === 'number' && Object.keys(candidate).length < schema.minProperties)
      return `Add at least ${schema.minProperties} field${schema.minProperties === 1 ? '' : 's'} to the record.`
    for (const name of required) {
      if (!Object.hasOwn(candidate, name)) return `This service requires the “${name}” field.`
      if (typeof candidate[name] === 'string' && !candidate[name].trim()) {
        return `Enter a value for “${name}” before running this service.`
      }
    }
    if (schema.additionalProperties === false) {
      const unexpected = Object.keys(candidate).find(name => !Object.hasOwn(schemaProperties, name))
      if (unexpected) return `“${unexpected}” is not an input field for this service.`
    }
    for (const [name, rawProperty] of Object.entries(schemaProperties)) {
      if (!Object.hasOwn(candidate, name) || !rawProperty || typeof rawProperty !== 'object' || Array.isArray(rawProperty)) continue
      const property = rawProperty as Record<string, unknown>
      const entry = candidate[name]
      const type = property.type
      if (type !== undefined && !matchesType(entry, type)) {
        const expected = Array.isArray(type) ? type.join(' or ') : String(type)
        return `“${name}” must be ${expected}.`
      }
      if (isRecordValue(entry) && typeof property.minProperties === 'number' &&
          Object.keys(entry).length < property.minProperties) {
        return `“${name}” needs at least ${property.minProperties} field${property.minProperties === 1 ? '' : 's'}.`
      }
      if (typeof entry === 'string' && typeof property.pattern === 'string') {
        let pattern: RegExp
        try { pattern = new RegExp(property.pattern) }
        catch { return `The validation rule for “${name}” is unavailable. Refresh the service catalog before continuing.` }
        if (!pattern.test(entry)) return `“${name}” does not match the required format.`
      }
      if (typeof entry === 'string' && typeof property.minLength === 'number' && entry.length < property.minLength) {
        return `“${name}” needs at least ${property.minLength} characters.`
      }
      if (Array.isArray(property.enum) && !property.enum.some(option => option === entry)) {
        return `Choose a supported value for “${name}”.`
      }
    }
    if (Array.isArray(schema.anyOf)) {
      const alternatives = schema.anyOf.filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      if (alternatives.length && !alternatives.some(alternative => !objectSchemaError(alternative, candidate))) {
        const fields = [...new Set(alternatives.flatMap(alternative =>
          Array.isArray(alternative.required) ? alternative.required.filter((name): name is string => typeof name === 'string') : []))]
        return fields.length
          ? `Enter at least one non-empty field: ${fields.map(name => `“${name}”`).join(', ')}.`
          : 'Service input does not meet any accepted input format.'
      }
    }
    return
  }
  return objectSchemaError(inputSchema, root)
}

function verificationInputPresence(text: string) {
  let input: Record<string, unknown> = {}
  let validObject = false
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      input = parsed as Record<string, unknown>
      validObject = true
    }
  } catch { /* Keep incomplete evidence private; the input control guides the user. */ }
  const hasAddress = [input.mint, input.asset].some(value => typeof value === 'string' && value.trim())
  const hasRecord = input.record && typeof input.record === 'object' && !Array.isArray(input.record) &&
    Object.entries(input.record).some(([label, details]) => label.trim() && (typeof details !== 'string' || details.trim()))
  return { input, validObject, hasAddress: Boolean(hasAddress), hasRecord: Boolean(hasRecord) }
}

function verificationInputIsGuidance(error: string, state: ReturnType<typeof verificationInputPresence>): boolean {
  if (!state.validObject || state.hasAddress || state.hasRecord) return false
  if (/network/i.test(error) && /(supported|format|enum|value)/i.test(error)) return false
  if (/^Enter at least one non-empty field:/i.test(error) ||
      /^Add at least \d+ fields? to the record\.$/i.test(error) ||
      /^“record” needs at least \d+ fields?\.$/i.test(error) ||
      /^This service requires the “(?:mint|asset|record)” field\.$/i.test(error) ||
      /^Enter a value for “(?:mint|asset|record)” before running this service\.$/i.test(error) ||
      /^Add an evidence label and details to continue\.$/i.test(error)) return true
  const blankAddress = ['mint', 'asset'].some(name =>
    Object.hasOwn(state.input, name) && typeof state.input[name] === 'string' && !state.input[name].trim())
  return blankAddress && /(?:format|required format|minLength|characters)/i.test(error)
}

export function serviceInputIsActionableError(serviceId: string | undefined, text: string, error: string | undefined): boolean {
  if (!error) return false
  if (serviceId === 'verify.basic' || serviceId === 'verify.deep') {
    if (/network/i.test(error) && /(supported|format|enum|value)/i.test(error)) return true
    return !verificationInputIsGuidance(error, verificationInputPresence(text))
  }
  return true
}

export function serviceInputMessage(serviceId: string | undefined, text: string, error: string | undefined): string | undefined {
  if (!error) return undefined
  if (serviceId === 'verify.basic' || serviceId === 'verify.deep') {
    const state = verificationInputPresence(text)
    const { input, hasAddress: address, hasRecord: record } = state
    if (/network/i.test(error) && /(supported|format|enum|value)/i.test(error))
      return 'Choose a supported target network: Solana, Ethereum, Base, or Arbitrum Mainnet.'
    if (verificationInputIsGuidance(error, state)) return serviceId === 'verify.deep'
      ? 'Enter a token or contract address to continue.'
      : 'Enter a token or contract address, or add evidence details.'
    if (!state.validObject || (!address && !record))
      return error === 'Enter a label for this evidence detail.'
        ? 'Add a short label for this evidence detail.'
        : 'Review the verification details and correct the highlighted input.'
    const network = typeof input.network === 'string' ? input.network : 'solana-mainnet-beta'
    const selectedEvm = ['ethereum-mainnet', 'base-mainnet', 'arbitrum-mainnet'].includes(network)
    const value = typeof input.mint === 'string' ? input.mint : typeof input.asset === 'string' ? input.asset : ''
    if (value && selectedEvm && !/^0x[0-9a-fA-F]{40}$/.test(value))
      return 'Enter a valid token contract address for the selected network.'
    if (value && !selectedEvm && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value))
      return 'Enter a valid Solana token address.'
    if (serviceId === 'verify.deep' && /address|network|mint|asset|contract/i.test(error)) return selectedEvm
      ? 'Enter the token contract address for the selected network. A wallet address will not work.'
      : 'Enter the token mint address for Solana Mainnet. A wallet or merchant address will not work.'
    return 'Review the verification details and correct the highlighted input.'
  }
  return 'Review the requested information and try again.'
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function firstPartyPaymentService(service: ExchangeCatalogService) {
  if (!service.id || service.id === privatePayServiceId || service.id.startsWith('external.')) return false
  const { kind } = catalogPrice(service)
  return kind === 'free' || (kind === 'paid' && service.currency === 'USDC' &&
    service.payment_network === 'solana-mainnet-beta' && service.privatepay_x402_available === true)
}
