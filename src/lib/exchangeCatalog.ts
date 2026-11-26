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
  const schema = service.input_schema as {
    properties?: Record<string, { enum?: unknown[]; type?: unknown }>
    required?: unknown
    anyOf?: Array<{ required?: unknown }>
  } | undefined
  const properties = schema?.properties ?? {}
  const required = Array.isArray(schema?.required) ? schema.required.filter((name): name is string => typeof name === 'string') : []
  const alternative = schema?.anyOf?.find(item => Array.isArray(item.required))?.required
  const alternativeName = Array.isArray(alternative) ? alternative.find((name): name is string => typeof name === 'string') : undefined
  const names = [...new Set([...required, ...(alternativeName ? [alternativeName] : [])])]
  if (!names.length && properties.record) names.push('record')
  const input: Record<string, unknown> = {}
  for (const name of names) {
    const property = properties[name]
    const option = property?.enum?.find(value => typeof value === 'string')
    if (option !== undefined) input[name] = option
    else if (property?.type === 'object') input[name] = {}
    else if (property?.type === 'array') input[name] = []
    else input[name] = ''
  }
  return JSON.stringify(input, null, 2)
}

export function firstPartyPaymentService(service: ExchangeCatalogService) {
  if (!service.id || service.id === privatePayServiceId || service.id.startsWith('external.')) return false
  const { kind } = catalogPrice(service)
  return kind === 'free' || (kind === 'paid' && service.currency === 'USDC' &&
    service.payment_network === 'solana-mainnet-beta' && service.privatepay_x402_available === true)
}
