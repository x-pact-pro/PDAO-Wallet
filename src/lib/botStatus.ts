import { PRIVATEPAY_ORIGIN as exchangeOrigin } from './exchangeOrigin'

export type BotStatusUnavailable =
  | { state: 'unavailable'; reason: 'network' | 'schema' | 'unsupported' | 'network-mismatch' }
  | { state: 'unavailable'; reason: 'permission' | 'http'; status: number }

export type BotStatusRead<T> =
  | { state: 'loading' }
  | { state: 'ready'; value: T }
  | BotStatusUnavailable

type ReadOptions = { signal?: AbortSignal; fetcher?: typeof fetch }

export type PrivatePayAutopilotStatus = {
  enabled: boolean
  configured: boolean
  storage: 'mongodb' | 'unavailable'
  blockers: string[]
}

export type BotCatalogService = {
  id: string
  status: string
  title?: string
  name?: string
  supported_target_networks?: string[]
}

const researchServiceIds = new Set([
  'wallet.intelligence', 'wallet.bot.classify', 'risk.score', 'market.snapshot',
  'research.asset', 'research.wallet', 'agent.research.report', 'portfolio.intelligence',
  'swap.quote', 'transaction.simulate', 'decision.context',
])

// An implementation-level catalog entry can be linked to a local profile.
// Its published status remains visible and the link grants no execution authority.
const researchStatuses = new Set([
  'Implementation', 'Mainnet Read-only', 'Mainnet Live',
  'Mainnet Live · read-only', 'Mainnet Live · quote-only',
])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function parseAutopilot(value: unknown): PrivatePayAutopilotStatus | undefined {
  if (!record(value)) return undefined
  const { enabled, configured, storage, blockers } = value
  if (
    typeof enabled !== 'boolean' || typeof configured !== 'boolean' ||
    (storage !== 'mongodb' && storage !== 'unavailable') ||
    !Array.isArray(blockers) || !blockers.every(nonemptyString) ||
    enabled !== (configured && storage === 'mongodb') ||
    enabled !== (blockers.length === 0)
  ) return undefined
  return { enabled, configured, storage, blockers }
}

function catalogService(value: unknown): value is BotCatalogService {
  return record(value) && nonemptyString(value.id) && nonemptyString(value.status) &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.name === undefined || typeof value.name === 'string') &&
    ((value.supported_target_networks === undefined && !researchServiceIds.has(value.id)) ||
      (Array.isArray(value.supported_target_networks) && value.supported_target_networks.every(nonemptyString)))
}

function parseCatalog(value: unknown): BotCatalogService[] | undefined {
  const services = Array.isArray(value) ? value : record(value) ? value.services : undefined
  if (!Array.isArray(services) || !services.every(catalogService)) return undefined
  if (new Set(services.map(service => service.id)).size !== services.length) return undefined
  return services
}

async function readExchange<T>(
  path: string,
  parse: (value: unknown) => T | undefined,
  { signal, fetcher = fetch }: ReadOptions,
): Promise<BotStatusRead<T>> {
  let response: Response
  try {
    response = await fetcher(`${exchangeOrigin}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal,
    })
  } catch {
    return { state: 'unavailable', reason: 'network' }
  }
  if (response.status === 401 || response.status === 403) {
    return { state: 'unavailable', reason: 'permission', status: response.status }
  }
  if (!response.ok) return { state: 'unavailable', reason: 'http', status: response.status }

  try {
    const value = parse(await response.json())
    return value === undefined ? { state: 'unavailable', reason: 'schema' } : { state: 'ready', value }
  } catch (error) {
    return { state: 'unavailable', reason: error instanceof SyntaxError ? 'schema' : 'network' }
  }
}

export function readPrivatePayAutopilot(options: ReadOptions = {}) {
  return readExchange('/api/privatepay/autopilot/status', parseAutopilot, options)
}

export function privatePaySetupLabel(status: BotStatusRead<PrivatePayAutopilotStatus>): string {
  if (status.state === 'loading') return 'Checking PrivatePAY setup…'
  if (status.state === 'unavailable') return botStatusFailureLabel(status)
  return status.value.enabled ? 'Configuration ready' : 'Configuration incomplete'
}

export function readExchangeCatalog(options: ReadOptions = {}) {
  return readExchange('/api/services', parseCatalog, options)
}

function botNetwork(selection: unknown) {
  switch (selection) {
    case 'Solana Mainnet': return { id: 'solana-mainnet-beta', label: 'Solana Mainnet' }
    case 'Base': return { id: 'base-mainnet', label: 'Base Mainnet' }
    case 'Ethereum': return { id: 'ethereum-mainnet', label: 'Ethereum Mainnet' }
    default: return null
  }
}

export function projectBotRoutes(catalog: BotStatusRead<BotCatalogService[]>, selectedNetwork: unknown): BotStatusRead<BotCatalogService[]> {
  if (catalog.state !== 'ready') return catalog
  const network = botNetwork(selectedNetwork)
  if (!network) return { state: 'unavailable', reason: 'network-mismatch' }
  const routes = catalog.value.filter(service =>
    researchServiceIds.has(service.id) && researchStatuses.has(service.status) &&
    service.supported_target_networks?.includes(network.id),
  )
  return { state: 'ready', value: routes }
}

type NetworkCount = BotStatusRead<{ network: string; count: number }>

function projectCount(observation: NetworkCount | undefined, network: string | undefined): BotStatusRead<number> {
  if (!observation) return { state: 'unavailable', reason: 'unsupported' }
  if (observation.state !== 'ready') return observation
  const { network: observedNetwork, count } = observation.value
  if (!network || observedNetwork !== network) return { state: 'unavailable', reason: 'network-mismatch' }
  if (!Number.isSafeInteger(count) || count < 0) return { state: 'unavailable', reason: 'schema' }
  return { state: 'ready', value: count }
}

export function projectBotTradingStatus(
  selectedNetwork: unknown,
  observations: { positions?: NetworkCount; fills?: NetworkCount } = {},
) {
  const network = botNetwork(selectedNetwork)
  return {
    network,
    execution: 'local-configuration-only' as const,
    positions: projectCount(observations.positions, network?.id),
    fills: projectCount(observations.fills, network?.id),
  }
}

export function botStatusFailureLabel(failure: BotStatusUnavailable): string {
  switch (failure.reason) {
    case 'network': return 'Services are temporarily unavailable.'
    case 'permission': return 'This feature is not available for this wallet.'
    case 'http': return 'Could not complete the request. Try again.'
    case 'schema': return 'Could not verify the current status.'
    case 'unsupported': return 'Not available yet.'
    case 'network-mismatch': return 'Not available on this network.'
  }
}
