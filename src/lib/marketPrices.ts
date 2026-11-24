/** USD observations from fixed public market products. No owner/account is part of a request. */
export type MarketProvider = 'CoinGecko' | 'Coinbase Exchange' | 'Kraken'
export type MarketSource = {
  provider: MarketProvider; product: string; priceUsd: number | null; observedAt: number | null; available: boolean
}
export type MarketStatus = 'verified' | 'single-source' | 'divergent' | 'stale' | 'unavailable'
export type Market = {
  id: string; name: string; symbol: string; image: string
  sources: MarketSource[]; priceUsd: number | null; status: MarketStatus; observedAt: number | null
  statsAt: number | null; change: number | null; volume: number | null; marketCap: number | null; sparkline?: number[]
}

type Product = { id: string; symbol: string; name: string; provider: 'Coinbase Exchange' | 'Kraken'; product: string }
const products: Product[] = [
  { id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', provider: 'Coinbase Exchange', product: 'BTC-USD' },
  { id: 'ethereum', symbol: 'ETH', name: 'Ethereum', provider: 'Coinbase Exchange', product: 'ETH-USD' },
  { id: 'tether', symbol: 'USDT', name: 'Tether', provider: 'Kraken', product: 'USDTZUSD' },
  { id: 'ripple', symbol: 'XRP', name: 'XRP', provider: 'Coinbase Exchange', product: 'XRP-USD' },
  { id: 'solana', symbol: 'SOL', name: 'Solana', provider: 'Coinbase Exchange', product: 'SOL-USD' },
  { id: 'usd-coin', symbol: 'USDC', name: 'USDC', provider: 'Kraken', product: 'USDCUSD' },
  { id: 'dogecoin', symbol: 'DOGE', name: 'Dogecoin', provider: 'Coinbase Exchange', product: 'DOGE-USD' },
]
const coinGeckoUrl = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h'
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
      sources: [{ provider: 'CoinGecko', product: id, observedAt, priceUsd, available: true }],
      priceUsd: null, status: 'unavailable', observedAt: null,
      statsAt: observedAt, change: finite(row.price_change_percentage_24h), volume: unsigned(row.total_volume), marketCap: unsigned(row.market_cap),
      sparkline: Array.isArray(history) && history.length >= 2 && history.length <= 200 && history.every(v => typeof v === 'number' && positiveDecimal(v) !== null) ? history : undefined,
    })
  }
  return rows
}
function lastTrade(product: Product, body: unknown): MarketSource {
  const row = object(body)
  let priceUsd: number | null = null, observedAt: number | null = null
  if (product.provider === 'Coinbase Exchange' && Number.isSafeInteger(row.trade_id) && Number(row.trade_id) > 0 &&
      (row.product_id === undefined || row.product_id === product.product)) {
    // Exchange's ticker identifies the market by its exact request path. Redirects are refused.
    priceUsd = positiveDecimal(row.price); observedAt = timestamp(row.time)
  } else if (product.provider === 'Kraken' && Array.isArray(row.error) && row.error.length === 0) {
    const list = object(row.result)[product.product]
    const trade = Array.isArray(list) && list.length === 1 ? list[0] : undefined
    if (Array.isArray(trade) && typeof trade[2] === 'number' && Number.isFinite(trade[2]) && trade[2] > 0) {
      priceUsd = positiveDecimal(trade[0]); observedAt = finite(new Date(Math.floor(trade[2] * 1000)).getTime())
    }
  }
  return { provider: product.provider, product: product.product, priceUsd, observedAt, available: priceUsd !== null && observedAt !== null }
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

export async function readMarketPrices(previous: Market[] = [], signal?: AbortSignal): Promise<Market[]> {
  const timeout = AbortSignal.timeout(9_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const get = async (url: string) => {
    try {
      const response = await fetch(url, { signal: requestSignal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } })
      if (response.ok) return await response.json() as unknown
    } catch { /* The remaining markets and their own evidence are still usable. */ }
    return null
  }
  const [catalog, trades] = await Promise.all([get(coinGeckoUrl), Promise.all(products.map(async p => {
    const url = p.provider === 'Kraken' ? `https://api.kraken.com/0/public/Trades?pair=${p.product}&count=1` : `https://api.exchange.coinbase.com/products/${p.product}/ticker`
    return lastTrade(p, await get(url))
  }))])
  signal?.throwIfAborted()
  const now = Date.now(), rows = readGeckoMarkets(catalog)
  const old = new Map(previous.map(row => [row.id, row]))
  const ids = new Set([...rows.keys(), ...(!rows.size ? old.keys() : []), ...products.map(p => p.id)])
  return Array.from(ids, id => {
    const productIndex = products.findIndex(p => p.id === id), product = products[productIndex]
    const row = rows.get(id), prior = old.get(id)
    const meta = row ?? prior ?? { ...emptyStats(), id, name: product.name, symbol: product.symbol }
    const gecko = row?.sources[0] ?? { provider: 'CoinGecko' as const, product: id, observedAt: null, priceUsd: null, available: false }
    const sources = (product ? [gecko, trades[productIndex]] : [gecko]).map(source => {
      const last = prior?.sources.find(s => s.provider === source.provider)
      return !source.available && last ? { ...last, available: false } : source
    })
    return effectiveMarket({ ...meta, sources, status: 'unavailable', priceUsd: null, observedAt: null }, now)
  })
}
