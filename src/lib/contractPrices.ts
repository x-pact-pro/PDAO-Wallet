import bs58 from 'bs58'

export type ContractPriceAsset = { network: 'solana' | 'ethereum'; address: string; decimals?: number | null }
export type ContractPriceSource = {
  provider: 'GeckoTerminal' | 'DEX Screener'
  status: 'current' | 'stale' | 'unavailable'
  priceUsd: number | null
  observedAt: number | null
  timeBasis: 'retrieved' | 'provider'
  liquidityUsd: number | null
  venue?: string
  poolAddress?: string
}
export type ContractPrice = {
  network: ContractPriceAsset['network']; address: string; decimals: number | null; currency: 'USD'
  status: 'verified' | 'single-source' | 'divergent' | 'stale' | 'unavailable'
  priceUsd: number | null; observedAt: number | null; sources: ContractPriceSource[]
  metadata?: { name?: string; symbol?: string; imageUrl?: string; fallbackImageUrl?: string }
}

type Network = ContractPriceAsset['network']
type Provider = ContractPriceSource['provider']
type Reading = { source: ContractPriceSource; decimals?: number; metadata?: ContractPrice['metadata'] }
const providers: Provider[] = ['GeckoTerminal', 'DEX Screener']
const MAX_AGE = 300_000
const MIN_POOL_USD = 25_000
const MAX_RATIO = 1.10
const BATCH_SIZE = 30

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function addressOf(network: Network, value: unknown): string | undefined {
  if (typeof value !== 'string') return
  if (network === 'ethereum') return /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : undefined
  if (network !== 'solana' || value.length < 32 || value.length > 44) return
  try { if (bs58.decode(value).length === 32) return value } catch { /* Invalid base58. */ }
}
function poolId(network: Network, value: unknown) {
  // Some Ethereum venues identify a pool by a bytes32 ID inside a shared contract.
  if (network === 'ethereum' && typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value)) return value.toLowerCase()
  return addressOf(network, value)
}
function decimalsOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined
}
function positive(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.length <= 100 && /^\d+(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i.test(value))) return null
  const n = Number(value)
  return n > 0 && Number.isFinite(n) ? n : null
}
function displayText(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim().slice(0, 80) || undefined : undefined
}
const geckoImageOrigins = new Set(['https://coin-images.coingecko.com', 'https://assets.coingecko.com', 'https://assets.geckoterminal.com'])
export function tokenImageUrl(value: unknown, provider?: Provider): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('https://')) return
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return
    if (provider !== 'DEX Screener' && geckoImageOrigins.has(url.origin)) return url.href
    // Helius DAS supplies image thumbnails through its own CDN, wrapping the
    // original asset URI as /cdn-cgi/image//https://<asset-host>/<path>.
    if (url.origin === 'https://cdn.helius-rpc.com' && !url.search &&
        /^\/cdn-cgi\/image\/\/https:\/\/[A-Za-z0-9.-]+\/[^?#]*$/.test(url.pathname)) return url.href
    // Accept the publisher's content-addressed images, excluding its arbitrary URL proxy.
    if (provider !== 'GeckoTerminal' && url.origin === 'https://cdn.dexscreener.com' &&
        /^\/cms\/images\/[a-f0-9]{64}$/i.test(url.pathname) &&
        [...url.searchParams].every(([key, val]) => /^(width|height|quality)$/.test(key) ? /^\d{1,4}$/.test(val) :
          key === 'format' && /^(?:auto|avif|webp|png|jpeg|jpg)$/.test(val))) return url.href
    if (url.origin === 'https://static.alchemyapi.io' &&
        /^\/images\/assets\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9]+)?$/.test(url.pathname) &&
        !url.search) return url.href
  } catch { /* Treat an invalid publisher URL as missing artwork. */ }
}
function unavailable(provider: Provider): ContractPriceSource {
  return { provider, status: 'unavailable', priceUsd: null, observedAt: null, timeBasis: 'retrieved', liquidityUsd: null }
}
function poolQuote(provider: Provider, address: string | undefined, venue: unknown, price: unknown, liquidity: unknown, txns: unknown, at: number): ContractPriceSource | undefined {
  const priceUsd = positive(price), liquidityUsd = positive(liquidity)
  const { buys, sells } = object(object(txns).m5)
  if (!address || typeof venue !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(venue) || priceUsd === null || liquidityUsd === null || liquidityUsd < MIN_POOL_USD) return
  if (typeof buys !== 'number' || typeof sells !== 'number' || !Number.isSafeInteger(buys) || !Number.isSafeInteger(sells) || buys < 0 || sells < 0 || buys + sells === 0) return
  return { provider, status: 'current', priceUsd, observedAt: at, timeBasis: 'retrieved', liquidityUsd, poolAddress: address, venue }
}
function mostLiquid(current: ContractPriceSource | undefined, next: ContractPriceSource | undefined) {
  if (!next || (current?.liquidityUsd ?? 0) > next.liquidityUsd!) return current
  if (current?.liquidityUsd === next.liquidityUsd && current.poolAddress! <= next.poolAddress!) return current
  return next
}
function dexReadings(body: unknown, network: Network, requested: Set<string>, at: number) {
  if (!Array.isArray(body)) throw new Error('Invalid DEX Screener response.')
  const readings = new Map<string, Reading>()
  for (const row of body) {
    const pair = object(row), base = addressOf(network, object(pair.baseToken).address), quote = addressOf(network, object(pair.quoteToken).address)
    if (pair.chainId !== network || !base || !requested.has(base) || !quote || base === quote) continue
    // DEX Screener priceUsd prices one whole BASE token, including when the URL queried the quote side.
    const pool = poolId(network, pair.pairAddress)
    if (!pool) continue
    const candidate = poolQuote('DEX Screener', pool, pair.dexId, pair.priceUsd, object(pair.liquidity).usd, pair.txns, at)
    const previous = readings.get(base)
    const source = mostLiquid(previous?.source.status === 'current' ? previous.source : undefined, candidate)
    // A thin or inactive base-token pool may still publish the token's artwork.
    const image = tokenImageUrl(object(pair.info).imageUrl, 'DEX Screener')
    const imageUrl = (source && source === candidate && image) || previous?.metadata?.imageUrl || image
    if (source || imageUrl) readings.set(base, { source: source ?? unavailable('DEX Screener'), ...(imageUrl && { metadata: { imageUrl } }) })
  }
  return readings
}
function uniqueResources(rows: unknown, type: string) {
  const entries = new Map<string, Record<string, unknown> | null>()
  if (Array.isArray(rows)) for (const item of rows) {
    const row = object(item)
    if (row.type === type && typeof row.id === 'string') entries.set(row.id, entries.has(row.id) ? null : row)
  }
  return entries
}
function relationship(row: Record<string, unknown>, key: string, type: string) {
  const link = object(object(object(row.relationships)[key]).data)
  return link.type === type && typeof link.id === 'string' ? link.id : undefined
}
// Bulk top-pool inclusions and the explicit token-pools page use the same JSON:API pool schema.
function geckoPool(pool: Record<string, unknown>, network: Network, address: string, at: number) {
  const prefix = network === 'ethereum' ? 'eth_' : 'solana_', id = prefix + address
  const info = object(pool.attributes), poolAddress = poolId(network, info.address)
  const base = relationship(pool, 'base_token', 'token'), quote = relationship(pool, 'quote_token', 'token')
  if (!poolAddress || pool.id !== prefix + poolAddress || !base?.startsWith(prefix) || !quote?.startsWith(prefix) || base === quote ||
      !addressOf(network, base.slice(prefix.length)) || !addressOf(network, quote.slice(prefix.length))) return
  const price = base === id ? info.base_token_price_usd : quote === id ? info.quote_token_price_usd : null
  return poolQuote('GeckoTerminal', poolAddress, relationship(pool, 'dex', 'dex'), price, info.reserve_in_usd, info.transactions, at)
}
function geckoReadings(body: unknown, network: Network, requested: Set<string>, at: number) {
  const { data, included } = object(body)
  if (!Array.isArray(data)) throw new Error('Invalid GeckoTerminal response.')
  const tokens = uniqueResources(data, 'token'), pools = uniqueResources(included, 'pool')
  const prefix = network === 'ethereum' ? 'eth_' : 'solana_'
  const readings = new Map<string, Reading>()
  for (const address of requested) {
    const id = prefix + address, token = tokens.get(id)
    if (!token) continue
    const attrs = object(token.attributes), decimals = decimalsOf(attrs.decimals)
    if (addressOf(network, attrs.address) !== address || decimals === undefined) continue
    const links = object(object(token.relationships).top_pools).data
    let best: ContractPriceSource | undefined
    if (Array.isArray(links)) for (const link of links) {
      const rel = object(link)
      if (rel.type !== 'pool' || typeof rel.id !== 'string') continue
      const pool = pools.get(rel.id)
      if (pool) best = mostLiquid(best, geckoPool(pool, network, address, at))
    }
    readings.set(address, { source: best ?? unavailable('GeckoTerminal'), decimals, metadata: {
      name: displayText(attrs.name), symbol: displayText(attrs.symbol), imageUrl: tokenImageUrl(attrs.image_url, 'GeckoTerminal'),
    } })
  }
  return readings
}

/** Re-evaluate original observation times when a screen stays open. Both reporters can observe the same pool. */
export function effectiveContractPrice(result: ContractPrice, now = Date.now()): ContractPrice {
  const sources = result.sources.map(s => s.status === 'current' && (s.observedAt === null || s.observedAt > now || now - s.observedAt > MAX_AGE)
    ? { ...s, status: 'stale' as const } : s)
  const current = sources.filter(s => s.status === 'current' && s.priceUsd !== null && s.observedAt !== null)
  const observedAt = current.length ? Math.min(...current.map(s => s.observedAt!)) : null
  let status: ContractPrice['status'] = sources.some(s => s.status === 'stale') ? 'stale' : 'unavailable'
  let priceUsd: number | null = null
  if (current.length === 1) { status = 'single-source'; priceUsd = current[0].priceUsd }
  if (current.length === 2) {
    const low = Math.min(current[0].priceUsd!, current[1].priceUsd!), high = Math.max(current[0].priceUsd!, current[1].priceUsd!)
    status = high / low <= MAX_RATIO ? 'verified' : 'divergent'
    if (status === 'verified') priceUsd = low + (high - low) / 2
  }
  return { ...result, sources, status, priceUsd, observedAt }
}

function responseTime(headers: Headers, received: number) {
  const date = headers.get('date'), age = headers.get('age')
  const served = date === null ? received : Date.parse(date)
  if (!Number.isFinite(served) || served > received + 60_000 || (age !== null && !/^\d{1,9}$/.test(age))) throw new Error('Invalid price response time.')
  return Math.min(received, served, received - Number(age ?? 0) * 1000)
}

/** Each provider request contains up to 30 token addresses on one Mainnet. No owner address is part of this API. */
export function createContractPriceReader({ fetchImpl = (url, init) => fetch(url, init), now = Date.now }: {
  fetchImpl?: typeof fetch; now?: () => number
} = {}) {
  type Cached = { reading: Reading; retryAt: number; sequence: number }
  const cache = new Map<string, Cached>()
  let sequence = 0
  const cacheKey = (p: Provider, n: Network, address: string) => `${p}:${n}:${address}`
  async function getJson(url: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(6000)
    const response = await fetchImpl(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error('Price provider unavailable.')
    return { at: responseTime(response.headers, now()), data: await response.json() as unknown }
  }
  function store(key: string, reading: Reading, request: number) {
    if ((cache.get(key)?.sequence ?? 0) > request) return
    const ttl = reading.source.status === 'current' ? 30_000 : 10_000
    cache.delete(key); cache.set(key, { reading, retryAt: now() + ttl, sequence: request })
    if (cache.size > 2048) cache.delete(cache.keys().next().value!)
  }
  function lastRead(previous: Cached | undefined, provider: Provider): Reading {
    if (previous?.reading.source.observedAt != null && now() - previous.reading.source.observedAt <= 3_600_000) {
      return { ...previous.reading, source: { ...previous.reading.source, status: 'stale' } }
    }
    return { source: unavailable(provider) }
  }
  async function readPoolPage(network: Network, address: string, request: number, signal?: AbortSignal) {
    const key = `pools:${network}:${address}`, previous = cache.get(key)
    if (previous && previous.retryAt > now()) return previous.reading.source
    let source = unavailable('GeckoTerminal')
    try {
      const { at, data } = await getJson(`https://api.geckoterminal.com/api/v2/networks/${network === 'ethereum' ? 'eth' : network}/tokens/${address}/pools?page=1`, signal)
      const rows = object(data).data
      if (!Array.isArray(rows) || rows.length > 20) throw new Error('Invalid token pools page.')
      let best: ContractPriceSource | undefined
      for (const pool of uniqueResources(rows, 'pool').values()) if (pool) best = mostLiquid(best, geckoPool(pool, network, address, at))
      source = best ?? source
    } catch { signal?.throwIfAborted(); source = lastRead(previous, 'GeckoTerminal').source }
    signal?.throwIfAborted()
    store(key, { source }, request)
    return source
  }
  async function readProvider(provider: Provider, network: Network, addresses: string[], signal: AbortSignal | undefined, request: number) {
    const results = new Map<string, Reading>(), missing: string[] = []
    for (const address of addresses) {
      const entry = cache.get(cacheKey(provider, network, address))
      if (entry && entry.retryAt > now()) results.set(address, entry.reading)
      else missing.push(address)
    }
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      signal?.throwIfAborted()
      const batch = missing.slice(i, i + BATCH_SIZE), segment = batch.join(',')
      const gecko = provider === 'GeckoTerminal'
      const url = gecko ? `https://api.geckoterminal.com/api/v2/networks/${network === 'solana' ? 'solana' : 'eth'}/tokens/multi/${segment}?include=top_pools`
        : `https://api.dexscreener.com/tokens/v1/${network}/${segment}`
      let readings: Map<string, Reading> | undefined
      try {
        const { at, data } = await getJson(url, signal)
        readings = (gecko ? geckoReadings : dexReadings)(data, network, new Set(batch), at)
      } catch { signal?.throwIfAborted() }
      signal?.throwIfAborted()
      for (const address of batch) {
        const key = cacheKey(provider, network, address), previous = cache.get(key)
        const reading = readings ? readings.get(address) ?? { source: unavailable(provider) } : lastRead(previous, provider)
        results.set(address, reading)
        store(key, reading, request)
      }
    }
    return results
  }
  return async (assets: readonly ContractPriceAsset[], signal?: AbortSignal): Promise<ContractPrice[]> => {
    signal?.throwIfAborted()
    if (assets.length > 180) throw new RangeError('Request up to 180 token prices at a time.')
    const request = ++sequence
    const normalized = assets.map(asset => ({ ...asset, address: addressOf(asset.network, asset.address) }))
    const readings = new Map<string, Reading>()
    await Promise.all((['ethereum', 'solana'] as const).flatMap(network => {
      const addresses = [...new Set(normalized.flatMap(a => a.network === network && a.address && (a.decimals == null || decimalsOf(a.decimals) !== undefined) ? [a.address] : []))]
      return providers.map(async provider => {
        for (const [address, reading] of await readProvider(provider, network, addresses, signal, request)) readings.set(cacheKey(provider, network, address), reading)
      })
    }))
    // Small reads only. Never fan out a portfolio batch into one pool request per holding.
    if (normalized.length <= 2) {
      const candidates = new Map<string, { network: Network; address: string; reading: Reading }>()
      for (const asset of normalized) {
        if (!asset.address) continue
        const key = cacheKey('GeckoTerminal', asset.network, asset.address), reading = readings.get(key)
        if (reading?.decimals !== undefined && reading.source.status === 'unavailable' && (asset.decimals == null || asset.decimals === reading.decimals)) {
          candidates.set(key, { network: asset.network, address: asset.address, reading })
        }
      }
      await Promise.all([...candidates].map(async ([key, { network, address, reading }]) => {
        const source = await readPoolPage(network, address, request, signal)
        readings.set(key, { ...reading, source })
      }))
    }
    signal?.throwIfAborted()
    return assets.map((asset, i) => {
      const { network } = asset, address = normalized[i].address ?? asset.address
      const gecko = readings.get(cacheKey('GeckoTerminal', network, address))
      const mismatch = asset.decimals != null && (decimalsOf(asset.decimals) === undefined || (gecko?.decimals !== undefined && gecko.decimals !== asset.decimals))
      const sources = providers.map(provider => mismatch ? unavailable(provider) : { ...(readings.get(cacheKey(provider, network, address))?.source ?? unavailable(provider)) })
      const dexImage = readings.get(cacheKey('DEX Screener', network, address))?.metadata?.imageUrl
      const metadata = dexImage ? { ...gecko?.metadata, imageUrl: dexImage, fallbackImageUrl: gecko?.metadata?.imageUrl } : gecko?.metadata
      return effectiveContractPrice({ network, address, decimals: decimalsOf(asset.decimals) ?? gecko?.decimals ?? null, currency: 'USD',
        sources, status: 'unavailable', priceUsd: null, observedAt: null, ...(!mismatch && metadata && { metadata: { ...metadata } }) }, now())
    })
  }
}
export const readContractPrices = createContractPriceReader()
