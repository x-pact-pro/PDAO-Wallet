import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { effectiveMarket, marketChangeHints, marketHoldingUsd, marketStatusLabel, readMarketPrices } from './marketPrices'

const now = Date.parse('2026-11-22T20:00:00Z')
function gecko(id = 'solana', symbol = 'sol', price: number | null = 100, at = now) {
  return { id, symbol, name: symbol, current_price: price, last_updated: new Date(at).toISOString(),
    price_change_percentage_24h: -2.45, total_volume: 25, market_cap: 3_000, sparkline_in_7d: { price: [98, 99, 100] } }
}
function alchemy(symbol: string, value = '101', at = now) {
  return { symbol, priceUsd: value, provider: 'alchemy', observedAt: new Date(at).toISOString() }
}
const getToken = vi.fn(async (options: { authorizationParams: { audience: string } }) => {
  expect(options.authorizationParams.audience).toBe(BILLING_API_AUDIENCE)
  return 'fixture-wallet-access-token'
})
function feeds(rows: unknown, prices: unknown = null) {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  return vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    expect(options.credentials).toBe('omit'); expect(options.redirect).toBe('error')
    const u = new URL(url)
    if (u.hostname === 'api.coingecko.com') return rows === null
      ? new Response(null, { status: 429 }) : Response.json(rows)
    if (url === `${BILLING_API_ORIGIN}/v1/market/top-prices`) {
      expect(options.method).toBe('POST')
      expect(new Headers(options.headers).get('authorization')).toBe('Bearer fixture-wallet-access-token')
      expect(JSON.parse(String(options.body))).toEqual({ symbols: ['BTC', 'ETH', 'USDT', 'XRP', 'SOL', 'USDC', 'DOGE'] })
      return prices === null ? new Response(null, { status: 503 }) : Response.json({ provider: 'alchemy', prices })
    }
    throw Error(`Unexpected market-data host: ${u.hostname}`)
  }))
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); getToken.mockClear() })

describe('USD market observations', () => {
  it('uses customer-friendly price states without exposing source-count implementation details', () => {
    expect(['verified', 'single-source'].map(status => marketStatusLabel(status as 'verified' | 'single-source')))
      .toEqual(['Current', 'Current'])
    expect(marketStatusLabel('divergent')).toBe('Prices differ')
    expect(marketStatusLabel('stale')).toBe('Out of date')
    expect(marketStatusLabel('unavailable')).toBe('Unavailable')
  })

  it('cross-checks fixed top assets through Alchemy and retains CoinGecko market stats', async () => {
    feeds([gecko(), gecko('lookalike-sol', 'sol', 0.41)], [alchemy('SOL')])
    const rows = await readMarketPrices([], undefined, getToken)
    const sol = rows.find(row => row.id === 'solana')!, lookalike = rows.find(row => row.id === 'lookalike-sol')!
    expect(sol).toMatchObject({ status: 'verified', priceUsd: 101, marketCap: 3000, volume: 25, sparkline: [98, 99, 100] })
    expect(sol.sources.map(source => source.product)).toEqual(['solana', 'SOL'])
    expect(lookalike).toMatchObject({ status: 'single-source', priceUsd: 0.41 })
    expect(marketChangeHints([sol], now)).toBe('SOL (solana) -2.45% at 2026-11-22T20:00:00.000Z')
    expect(marketChangeHints([sol], now + 300_001)).toBe('')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).hostname))
      .not.toContain('api.exchange.coinbase.com')
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).hostname))
      .not.toContain('api.kraken.com')
  })

  it('rejects divergent and stale Alchemy observations and never invents a peg', async () => {
    feeds([gecko()], [alchemy('SOL', '106')])
    const [divergent] = await readMarketPrices([], undefined, getToken)
    expect(divergent.status).toBe('divergent'); expect(marketHoldingUsd('1', divergent, now)).toBeNull()
    feeds([gecko()], [alchemy('SOL', '102')])
    const [good] = await readMarketPrices([], undefined, getToken)
    expect(marketHoldingUsd('0', good, now)).toBe(0)
    expect(marketHoldingUsd('0.000000001', good, now)).toBeCloseTo(0.000000102, 12)
    expect(marketHoldingUsd('9'.repeat(400), good, now)).toBeNull()
    expect(effectiveMarket(good, now + 300_001).status).toBe('stale')
    feeds([gecko('usd-coin', 'usdc', 0.95)], [alchemy('USDC', '0.94')])
    expect((await readMarketPrices([], undefined, getToken)).find(row => row.id === 'usd-coin'))
      .toMatchObject({ priceUsd: 0.94, status: 'verified' })
  })

  it('keeps public market access working without requesting an Auth0 token', async () => {
    feeds([gecko()])
    const [sol] = await readMarketPrices()
    expect(sol).toMatchObject({ status: 'single-source', priceUsd: 100 })
    expect(getToken).not.toHaveBeenCalled()
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce()
  })

  it('retains prior catalog on provider outages while preserving source timestamps', async () => {
    feeds([gecko(), gecko('another-coin', 'ac', 3)], [alchemy('SOL')])
    const rows = await readMarketPrices([], undefined, getToken)
    feeds(null, [alchemy('SOL', '90', now - 1000)])
    const result = await readMarketPrices(rows, undefined, getToken)
    expect(result.find(row => row.id === 'solana'))
      .toMatchObject({ status: 'single-source', priceUsd: 90, observedAt: now - 1000, marketCap: 3000 })
    expect(result.find(row => row.id === 'another-coin')).toMatchObject({ priceUsd: null, status: 'unavailable' })
  })

  it('rejects duplicate catalog IDs and wrong, missing, stale, future, zero or malformed Alchemy prices', async () => {
    feeds([gecko('solana', 'fake'), gecko('ethereum', 'eth'), gecko('ethereum', 'eth', 105)], [
      alchemy('BTC', '0'), alchemy('NOPE'), alchemy('ETH', '1', now + 60_000),
    ])
    const rows = await readMarketPrices([], undefined, getToken)
    expect(rows.filter(row => ['solana', 'ethereum'].includes(row.id)).every(row => row.priceUsd === null)).toBe(true)
    feeds([gecko('solana', 'sol', 0)], [{ ...alchemy('SOL'), priceUsd: 'Infinity' }])
    expect((await readMarketPrices([], undefined, getToken).then(rows => rows.find(row => row.id === 'solana')))
      ?.priceUsd).toBeNull()
    feeds([{ ...gecko(), last_updated: '', total_volume: null, market_cap: null,
      price_change_percentage_24h: null, sparkline_in_7d: { price: [1, null] } }])
    expect((await readMarketPrices())[0]).toMatchObject({ priceUsd: null, change: null, marketCap: null, volume: null })
  })

  it('keeps a valid public price when the first-party Alchemy route is unavailable and respects cancellation', async () => {
    feeds([gecko()], null)
    expect((await readMarketPrices([], undefined, getToken))[0]).toMatchObject({ status: 'single-source', priceUsd: 100 })
    const controller = new AbortController(); controller.abort()
    await expect(readMarketPrices([], controller.signal, getToken)).rejects.toThrow()
  })
})
