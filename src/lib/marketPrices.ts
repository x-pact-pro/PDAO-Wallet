import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'

/** USD observations from the public CoinGecko catalog and first-party Alchemy price route. */
export type MarketProvider = 'CoinGecko' | 'Alchemy'
export type MarketSource = {
  provider: MarketProvider; product: string; priceUsd: number | null; observedAt: number | null; available: boolean
}
export type MarketStatus = 'verified' | 'single-source' | 'divergent' | 'stale' | 'unavailable'
export type Market = {
  id: string; name: string; symbol: string; image: string
  sources: MarketSource[]; priceUsd: number | null; status: MarketStatus; observedAt: number | null
  statsAt: number | null; change: number | null; volume: number | null; marketCap: number | null; sparkline?: number[]
}

type Product = { id: string; symbol: string; name: string }
const products: Product[] = [
  { id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin' },
  { id: 'ethereum', symbol: 'ETH', name: 'Ethereum' },
  { id: 'tether', symbol: 'USDT', name: 'Tether' },
  { id: 'ripple', symbol: 'XRP', name: 'XRP' },
  { id: 'solana', symbol: 'SOL', name: 'Solana' },
  { id: 'usd-coin', symbol: 'USDC', name: 'USDC' },
  { id: 'dogecoin', symbol: 'DOGE', name: 'Dogecoin' },
]
const coinGeckoUrl = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h'
const marketPricesUrl = `${BILLING_API_ORIGIN}/v1/market/top-prices`
const maxAge = 5 * 60_000
const maxPriceRatio = 1.05

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function finite(value: unknown) { return typeof value === 'number' && Number.isFinite(value) ? value : null }
function positiveDecimal(value: unknown) {
  const number = typeof value === 'string' && /^\d{1,40}(?:\.\d{1,40})?$/.test(value) ? Number(value) : finite(value)
  return number !== null && number > 0 ? number : null
}
function unsigned(value: unknown) { const number = finite(value); return number !== null && number >= 0 ? number : null }
function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null
  return finite(Date.parse(value))
}
export function freshMarketTime(at: number | null, now = Date.now()) {
  return at !== null && at <= now + 30_000 && at >= now - maxAge
}
function emptyStats() { return { image: '', statsAt: null, change: null, volume: null, marketCap: null } }
function readGeckoMarkets(body: unknown) {
  const rows = new Map<string, Market>()
  const seen = new Set<string>()
  if (!Array.isArray(body)) return rows
  for (const value of body.slice(0, 50)) {
    const row = object(value), id = row.id
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(id)) continue
    if (seen.has(id)) { rows.delete(id); continue }
    seen.add(id)
    if (typeof row.symbol !== 'string' || !/^[a-zA-Z0-9.$_-]{1,20}$/.test(row.symbol) || typeof row.name !== 'string' || !row.name.trim()) continue
    const symbol = row.symbol.toUpperCase(), known = products.find(product => product.id === id)
    if (known && known.symbol !== symbol) continue
    const observedAt = timestamp(row.last_updated), history = object(row.sparkline_in_7d).price
    const priceUsd = positiveDecimal(row.current_price)
    rows.set(id, { id, symbol, name: known?.name ?? row.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim().slice(0, 100),
      image: typeof row.image === 'string' && /^https:\/\/(?:coin-images|assets)\.coingecko\.com\//.test(row.image) ? row.image : '',
      sources: [{ provider: 'CoinGecko', product: id, observedAt, priceUsd, available: priceUsd !== null && observedAt !== null }],
      priceUsd: null, status: 'unavailable', observedAt: null,
      statsAt: observedAt, change: finite(row.price_change_percentage_24h), volume: unsigned(row.total_volume), marketCap: unsigned(row.market_cap),
      sparkline: Array.isArray(history) && history.length >= 2 && history.length <= 200 && history.every(v => typeof v === 'number' && positiveDecimal(v) !== null) ? history : undefined,
    })
  }
  return rows
}
function readAlchemyPrices(body: unknown): Map<string, MarketSource> {
  const values = object(body).prices
  const rows = new Map<string, MarketSource>()
  if (!Array.isArray(values) || values.length > products.length) return rows
  for (const value of values) {
    const row = object(value), symbol = row.symbol
    const product = products.find(item => item.symbol === symbol)
    const priceUsd = positiveDecimal(row.priceUsd)
    const observedAt = typeof row.observedAt === 'string' ? timestamp(row.observedAt) : null
    if (!product || rows.has(product.symbol) || priceUsd === null || observedAt === null) continue
    rows.set(product.symbol, { provider: 'Alchemy', product: product.symbol, priceUsd, observedAt,
      available: true })
  }
  return rows
}

export function effectiveMarket(market: Market, now = Date.now()): Market {
  const current = market.sources.filter(s => s.available && s.priceUsd !== null && freshMarketTime(s.observedAt, now))
  let status: MarketStatus, priceUsd: number | null = null, observedAt: number | null = null
  if (!current.length) {
    status = market.sources.some(s => s.priceUsd !== null && s.observedAt !== null && s.observedAt < now - maxAge) ? 'stale' : 'unavailable'
  } else {
    const first = current[0], second = current[1]
    if (second && Math.max(first.priceUsd!, second.priceUsd!) / Math.min(first.priceUsd!, second.priceUsd!) > maxPriceRatio) status = 'divergent'
    else {
      status = second ? 'verified' : 'single-source'
      // Prefer the venue's actual last trade when the two observations agree.
      const preferred = current.find(s => s.provider !== 'CoinGecko') ?? first
      priceUsd = preferred.priceUsd; observedAt = preferred.observedAt
    }
  }
  return { ...market, priceUsd, observedAt, status }
}
export function marketStatusLabel(status: MarketStatus) {
  return { verified: 'Cross-checked', 'single-source': 'One source', divergent: 'Prices disagree', stale: 'Stale price', unavailable: 'Price unavailable' }[status]
}
export function marketHoldingUsd(amount: string | null, market: Market | undefined, now = Date.now()) {
  if (amount === null || !/^\d+(?:\.\d+)?$/.test(amount) || !market) return null
  const price = effectiveMarket(market, now).priceUsd
  if (price === null) return null
  const value = Number(amount) * price
  return Number.isFinite(value) ? value : null
}
export function marketChangeHints(prices: Market[], now = Date.now()) {
  return prices.filter(asset => freshMarketTime(asset.statsAt, now) && asset.change !== null && /^[A-Z0-9]{1,12}$/.test(asset.symbol))
    .slice(0, 4).map(asset => `${asset.symbol} (${asset.id}) ${asset.change!.toFixed(2)}% at ${new Date(asset.statsAt!).toISOString()}`).join(', ')
}

type MarketTokenOptions = { authorizationParams: { audience: string } }
type MarketGetToken = (options: MarketTokenOptions) => Promise<string | undefined>
export async function readMarketPrices(previous: Market[] = [], signal?: AbortSignal, getToken?: MarketGetToken): Promise<Market[]> {
  const timeout = AbortSignal.timeout(9_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const get = async (url: string, init: RequestInit = {}) => {
    try {
      const response = await fetch(url, { ...init, signal: requestSignal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { accept: 'application/json', ...init.headers } })
      if (response.ok) return await response.json() as unknown
    } catch { /* The remaining markets and their own evidence are still usable. */ }
    return null
  }
  const [catalog, alchemyBody] = await Promise.all([
    get(coinGeckoUrl),
    (async () => {
      if (!getToken) return null
      try {
        const token = await getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
        if (!token || token.length > 8192) return null
        return await get(marketPricesUrl, { method: 'POST', headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json',
        }, body: JSON.stringify({ symbols: products.map(product => product.symbol) }) })
      } catch { return null }
    })(),
  ])
  signal?.throwIfAborted()
  const now = Date.now(), rows = readGeckoMarkets(catalog), alchemy = readAlchemyPrices(alchemyBody)
  const old = new Map(previous.map(row => [row.id, row]))
  const ids = new Set([...rows.keys(), ...(!rows.size ? old.keys() : []), ...products.map(p => p.id)])
  return Array.from(ids, id => {
    const product = products.find(item => item.id === id)
    const row = rows.get(id), prior = old.get(id)
    const meta = row ?? prior ?? { ...emptyStats(), id,
      name: product?.name ?? id, symbol: product?.symbol ?? id.toUpperCase() }
    const priorGecko = prior?.sources.find(source => source.provider === 'CoinGecko')
    const gecko = row?.sources[0] ?? (priorGecko ? { ...priorGecko, available: false }
      : { provider: 'CoinGecko' as const, product: id, observedAt: null, priceUsd: null, available: false })
    const alchemySource = product ? alchemy.get(product.symbol) ?? prior?.sources.find(source => source.provider === 'Alchemy') : undefined
    const sources = [gecko, ...(product ? [alchemySource ?? { provider: 'Alchemy' as const,
      product: product.symbol, observedAt: null, priceUsd: null, available: false }] : [])]
    return effectiveMarket({ ...meta, sources, status: 'unavailable', priceUsd: null, observedAt: null }, now)
  })
}
