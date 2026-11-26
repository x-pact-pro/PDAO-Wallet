import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectiveMarket, marketChangeHints, marketHoldingUsd, readMarketPrices } from './marketPrices'

const now = Date.parse('2026-11-22T20:00:00Z')
function gecko(id = 'solana', symbol = 'sol', price: number | null = 100, at = now) {
  return { id, symbol, name: symbol, current_price: price, last_updated: new Date(at).toISOString(),
    price_change_percentage_24h: -2.45, total_volume: 25, market_cap: 3_000, sparkline_in_7d: { price: [98, 99, 100] } }
}
const ticker = (price = '101', at = now) => ({ trade_id: 23, price, time: new Date(at).toISOString() })
const trades = (pair: string, price: string) => ({ error: [], result: { [pair]: [[price, '1', now / 1000, 'b', 'l', '', 1]], last: '1' } })
function feeds(rows: unknown, tick: unknown = ticker(), usdc: unknown = null) {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  return vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    expect(options.credentials).toBe('omit'); expect(options.redirect).toBe('error')
    const u = new URL(url)
    const value = u.hostname === 'api.coingecko.com' ? rows : u.pathname === '/products/SOL-USD/ticker' ? tick : u.searchParams.get('pair') === 'USDCUSD' ? usdc : null
    return value === null ? new Response(null, { status: 429 }) : Response.json(value)
  }))
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('USD market observations', () => {
  it('joins the exact venue product to its coin ID, keeps independent CoinGecko stats and a timestamped change', async () => {
    feeds([gecko(), gecko('lookalike-sol', 'sol', 0.41)])
    const rows = await readMarketPrices(), sol = rows.find(r => r.id === 'solana')!, lookalike = rows.find(r => r.id === 'lookalike-sol')!
    expect(sol).toMatchObject({ status: 'verified', priceUsd: 101, marketCap: 3000, volume: 25, sparkline: [98,99,100] })
    expect(sol.sources.map(s => s.product)).toEqual(['solana','SOL-USD'])
    expect(lookalike).toMatchObject({ status: 'single-source', priceUsd: 0.41 })
    expect(marketChangeHints([sol], now)).toBe('SOL (solana) -2.45% at 2026-11-22T20:00:00.000Z')
    expect(marketChangeHints([sol], now + 300_001)).toBe('')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(8)
  })
  it('returns a nullable native valuation through divergence, expiry, previous read failure and overflow', async () => {
    feeds([gecko()], ticker('106'))
    const [divergent] = await readMarketPrices()
    expect(divergent.status).toBe('divergent'); expect(marketHoldingUsd('0', divergent, now)).toBeNull()
    feeds([gecko()], ticker('102')); const [good] = await readMarketPrices()
    expect(marketHoldingUsd('0', good, now)).toBe(0); expect(marketHoldingUsd('0.000000001', good, now)).toBeCloseTo(0.000000102, 12)
    expect(marketHoldingUsd('9'.repeat(400), good, now)).toBeNull()
    expect(effectiveMarket(good, now + 300_001).status).toBe('stale'); expect(marketHoldingUsd('10', good, now + 300_001)).toBeNull()
    feeds(null, null); const [offline] = await readMarketPrices([good]); expect(offline).toMatchObject({ id: 'solana', status: 'unavailable', priceUsd: null, marketCap: 3000 })
    expect(offline.sources.every(s => !s.available)).toBe(true)
  })
  it('prices USDC at the exact observed USD exchange rate, rejects crossed product keys and never assumes a peg', async () => {
    feeds([gecko('usd-coin','usdc',0.95)], null, trades('USDCUSD', '0.94'))
    const [usdc] = await readMarketPrices(); expect(usdc).toMatchObject({ priceUsd: 0.94, status: 'verified' })
    feeds(null, null, trades('USDTZUSD', '1.01')); const blank = (await readMarketPrices()).find(r => r.id === 'usd-coin')!
    expect(blank).toMatchObject({ priceUsd: null, status: 'unavailable', volume: null, marketCap: null, change: null })
    expect(blank.sparkline).toBeUndefined()
  })
  it('retains previous catalog on outage while using a fresh venue-only last trade', async () => {
    feeds([gecko(), gecko('another-coin','ac',3)])
    const rows = await readMarketPrices(); feeds(null, ticker('90', now - 1000)); const result = await readMarketPrices(rows)
    expect(result.find(r => r.id === 'solana')).toMatchObject({ status: 'single-source', priceUsd: 90, observedAt: now - 1000 })
    expect(result.find(r => r.id === 'another-coin')).toMatchObject({ priceUsd: null, status: 'unavailable' })
  })
  it('rejects wrong native identity, duplicate coin IDs, wrong product, missing/future time and zero price', async () => {
    feeds([gecko('solana','fake'),gecko('ethereum','eth'),gecko('ethereum','eth',105)], { ...ticker(), product_id: 'BTC-USD' })
    const rows = await readMarketPrices(); expect(rows.filter(r => ['solana','ethereum'].includes(r.id)).every(r => r.status === 'unavailable')).toBe(true)
    feeds([gecko('solana','sol',0)], ticker('101', now+60_000)); expect((await readMarketPrices())[0].priceUsd).toBeNull()
    feeds([{...gecko(), last_updated:'', total_volume:null, market_cap:null, price_change_percentage_24h:null, sparkline_in_7d:{ price:[1,null] }}], null)
    expect((await readMarketPrices())[0]).toMatchObject({priceUsd:null,change:null,marketCap:null,volume:null,sparkline:undefined})
  })
  it('keeps one usable price when the other trade is old and respects explicit cancellation', async () => {
    feeds([gecko()], ticker('250', now - 300_001)); expect((await readMarketPrices())[0]).toMatchObject({ status:'single-source',priceUsd:100 })
    const ctl = new AbortController(); ctl.abort(); await expect(readMarketPrices([],ctl.signal)).rejects.toThrow()
  })
})
