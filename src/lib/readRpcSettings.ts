export const READ_RPC_NETWORKS = [
  { id: 'solana-mainnet', label: 'Solana', kind: 'solana', expected: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' },
  { id: 'ethereum-mainnet', label: 'Ethereum', kind: 'evm', expected: '0x1' },
  { id: 'base-mainnet', label: 'Base', kind: 'evm', expected: '0x2105' },
  { id: 'arbitrum-mainnet', label: 'Arbitrum One', kind: 'evm', expected: '0xa4b1' },
  { id: 'robinhood-mainnet', label: 'Robinhood Chain', kind: 'evm', expected: '0x1237' },
  { id: 'arc-mainnet', label: 'Arc', kind: 'evm', expected: '0x13b2' },
] as const

export type ReadRpcNetwork = typeof READ_RPC_NETWORKS[number]['id']
export type ReadRpcEndpoints = Partial<Record<ReadRpcNetwork, string>>

const STORAGE_KEY = 'pdao.read-rpc-endpoints.session.v1'
function hostIsLocal(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') ||
      host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.example') ||
      host.includes(':') || /^\d+(?:\.\d+){0,3}$/.test(host) ||
      /^[0-9a-f.]+$/i.test(host) && host.includes('.')) return true
  return false
}

export function validateReadRpcUrl(value: string): string {
  if (value.length > 2048) throw new Error('RPC URL is too long.')
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error('Enter a valid HTTPS RPC URL.') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || hostIsLocal(url.hostname))
    throw new Error('Use a public HTTPS endpoint without embedded credentials or a local network address.')
  if (typeof window !== 'undefined' && url.origin === window.location.origin)
    throw new Error('Use a separate RPC provider origin.')
  return url.toString()
}

export function readRpcEndpoints(storage?: Pick<Storage, 'getItem'>): ReadRpcEndpoints {
  try {
    const raw = (storage ?? window.sessionStorage).getItem(STORAGE_KEY)
    if (!raw) return {}
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const result: ReadRpcEndpoints = {}
    for (const network of READ_RPC_NETWORKS) {
      const candidate = (value as Record<string, unknown>)[network.id]
      if (typeof candidate !== 'string') continue
      try { result[network.id] = validateReadRpcUrl(candidate) } catch { /* Ignore invalid saved data. */ }
    }
    return result
  } catch {
    return {}
  }
}

export function saveReadRpcEndpoint(
  network: ReadRpcNetwork,
  endpoint: string | null,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): ReadRpcEndpoints {
  const target = storage ?? window.sessionStorage
  const next = readRpcEndpoints(target)
  if (endpoint === null) delete next[network]
  else next[network] = validateReadRpcUrl(endpoint)
  target.setItem(STORAGE_KEY, JSON.stringify(next))
  return next
}

export async function verifyReadRpcEndpoint(
  network: ReadRpcNetwork,
  input: string,
  request: typeof fetch = fetch,
): Promise<string> {
  const endpoint = validateReadRpcUrl(input)
  const target = READ_RPC_NETWORKS.find(item => item.id === network)
  if (!target) throw new Error('Choose a supported Mainnet network.')
  const method = target.kind === 'solana' ? 'getGenesisHash' : 'eth_chainId'
  const response = await request(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('RPC endpoint could not be reached.')
  const body: unknown = await response.json()
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('RPC returned an invalid response.')
  const record = body as Record<string, unknown>
  if (record.jsonrpc !== '2.0' || record.id !== 1 || record.error ||
      record.result !== target.expected) {
    throw new Error(`This endpoint did not verify as ${target.label} Mainnet.`)
  }
  return endpoint
}
