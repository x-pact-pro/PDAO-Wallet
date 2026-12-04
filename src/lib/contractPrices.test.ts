import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { createContractPriceReader, effectiveContractPrice, tokenImageUrl } from './contractPrices'

const now = 1_795_000_000_000
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const contract = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const token = (options: unknown) => { expect(options).toEqual({ authorizationParams: { audience: BILLING_API_AUDIENCE } }); return Promise.resolve('wallet-jwt') }
const authConfig = { origin: BILLING_API_ORIGIN, jupiterApi: true }
afterEach(() => vi.unstubAllGlobals())

describe('authenticated contract-price reader', () => {
  it('gets Solana metadata and prices through Jupiter behind the Wallet API', async () => {
    const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer wallet-jwt' })
      expect(JSON.parse(String(init?.body))).toEqual({ action: 'token-search', query: mint })
      return Response.json({
        provider: 'jupiter', capturedAt: new Date(now).toISOString(),
        tokens: [{ address: mint, name: 'USD Coin', symbol: 'USDC', decimals: 6, image: 'https://static.jup.ag/token.png', priceUsd: 1 }],
      })
    })
    vi.stubGlobal('fetch', fetch)
    const read = createContractPriceReader({ now: () => now, config: authConfig })
    const [result] = await read([{ network: 'solana', address: mint, decimals: 6 }], undefined, token)
    expect(result).toMatchObject({
      network: 'solana', address: mint, decimals: 6, status: 'single-source', priceUsd: 1,
      metadata: { name: 'USD Coin', symbol: 'USDC', imageUrl: 'https://static.jup.ag/token.png' },
      sources: [{ provider: 'Jupiter', status: 'current', priceUsd: 1, observedAt: now }],
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('gets EVM prices from the authenticated LI.FI market route and sends the exact chain and address', async () => {
    const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/market/prices`)
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer wallet-jwt' })
      expect(JSON.parse(String(init?.body))).toEqual({ chainId: 1, tokens: [contract] })
      return Response.json({
        chainId: 1, provider: 'lifi', capturedAt: new Date(now).toISOString(),
        prices: [{ address: contract, priceUsd: '1.0001', observedAt: new Date(now).toISOString() }],
      })
    })
    const read = createContractPriceReader({ fetchImpl: fetch, now: () => now })
    const [result] = await read([{ network: 'ethereum', address: contract, decimals: 6 }], undefined, token)
    expect(result).toMatchObject({
      network: 'ethereum', address: contract, decimals: 6, status: 'single-source', priceUsd: 1.0001,
      sources: [{ provider: 'LI.FI', status: 'current', observedAt: now }],
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps unavailable prices explicit and never falls back to DEX, oracle, or public price endpoints', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const read = createContractPriceReader({ fetchImpl: fetch, now: () => now, config: authConfig })
    const [solana, ethereum] = await read([
      { network: 'solana', address: mint, decimals: 6 },
      { network: 'ethereum', address: contract, decimals: 6 },
    ])
    expect(solana.status).toBe('unavailable')
    expect(ethereum.status).toBe('unavailable')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects invalid addresses, mismatched Solana decimals and old or future observations', async () => {
    const fetch = vi.fn(async () => Response.json({
      provider: 'jupiter', capturedAt: new Date(now).toISOString(),
      tokens: [{ address: mint, name: 'USD Coin', symbol: 'USDC', decimals: 6, priceUsd: 1 }],
    }))
    vi.stubGlobal('fetch', fetch)
    const read = createContractPriceReader({ now: () => now, config: authConfig })
    const [mismatch, invalid] = await read([
      { network: 'solana', address: mint, decimals: 9 },
      { network: 'solana', address: 'invalid-address' },
    ], undefined, token)
    expect(mismatch.status).toBe('unavailable')
    expect(invalid.status).toBe('unavailable')
    const current = {
      network: 'solana' as const, address: mint, decimals: 6, currency: 'USD' as const,
      status: 'single-source' as const, priceUsd: 1, observedAt: now,
      sources: [{ provider: 'Jupiter' as const, status: 'current' as const, priceUsd: 1, observedAt: now, timeBasis: 'retrieved' as const }],
    }
    expect(effectiveContractPrice(current, now + 301_000)).toMatchObject({ status: 'stale', priceUsd: 1 })
    expect(effectiveContractPrice(current, now - 61_000)).toMatchObject({ status: 'unavailable', priceUsd: null })
  })
})

it('allows artwork from wallet and token providers and rejects DEX or arbitrary image origins', () => {
  expect(tokenImageUrl('https://static.jup.ag/token.png')).toBe('https://static.jup.ag/token.png')
  expect(tokenImageUrl('https://static.datapi.jup.ag/token-icons/token.webp'))
    .toBe('https://static.datapi.jup.ag/token-icons/token.webp')
  expect(tokenImageUrl('https://cdn.helius-rpc.com/cdn-cgi/image//https://assets.example/token.png'))
    .toBe('https://cdn.helius-rpc.com/cdn-cgi/image//https://assets.example/token.png')
  expect(tokenImageUrl('https://cdn.dexscreener.com/cms/images/token.png')).toBeUndefined()
  expect(tokenImageUrl('https://api.geckoterminal.com/token.png')).toBeUndefined()
  expect(tokenImageUrl('https://example.org/token.png')).toBeUndefined()
})
