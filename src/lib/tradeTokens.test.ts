import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CURATED_TRADE_TOKENS, ETH_USDC_ADDRESS, NATIVE_ETH_ADDRESS, NATIVE_SOL_ADDRESS, SOL_USDC_ADDRESS,
  getCatalogTradeToken, parseFavoriteTokens, pastedTradeToken, pickerTokens, recentTradeTokens, scopedTradeToken, searchTradeTokens,
  tokenNameQuery, tradeTokenKey, type TradeToken, type TradeTokenScope,
} from './tradeTokens'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'

const both: TradeTokenScope = { chains: ['solana', 'ethereum'] }
const eth = getCatalogTradeToken('ethereum', NATIVE_ETH_ADDRESS)!
const usdc = getCatalogTradeToken('ethereum', ETH_USDC_ADDRESS)!
const weth = CURATED_TRADE_TOKENS.find(token => token.symbol === 'WETH')!
const pumpMint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'
const pump: TradeToken = { chain: 'solana', address: pumpMint, symbol: 'MATCH', name: 'Match token' }
const mixed: TradeTokenScope = { ...both, restrictByChain: { ethereum: [NATIVE_ETH_ADDRESS, ETH_USDC_ADDRESS.toLowerCase()] } }
const image = 'https://static.jup.ag/token.png'
const signal = new AbortController().signal
afterEach(() => vi.unstubAllGlobals())
beforeEach(() => vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
  origin: BILLING_API_ORIGIN, jupiterApi: true, jupiterApiPublic: true,
} } }))

describe('picker address policy', () => {
  it('indexes all catalog entries by canonical chain and address, including both USDC logos', () => {
    for (const token of CURATED_TRADE_TOKENS) {
      expect(getCatalogTradeToken(token.chain, token.address)).toEqual(token)
      expect(scopedTradeToken(token, both)).toMatchObject(token)
      if (token.image) expect(token.image).toMatch(/^https:\/\/coin-images\.coingecko\.com\//)
    }
    expect(getCatalogTradeToken('ethereum', ETH_USDC_ADDRESS.toLowerCase())).toEqual(usdc)
    expect(getCatalogTradeToken('solana', SOL_USDC_ADDRESS)?.image).toBe(usdc.image)
    expect(getCatalogTradeToken('ethereum', SOL_USDC_ADDRESS)).toBeUndefined()
    expect(pickerTokens({ chains: ['solana'] }, '', [], []).map(token => token.symbol)).toEqual(['SOL', 'USDC', 'USDT', 'JUP', 'BONK', 'PDAO'])
  })
  it('marks only exact official mainnet contracts and distinguishes official identity from listing verification', () => {
    const officialSolUsdc = scopedTradeToken(getCatalogTradeToken('solana', SOL_USDC_ADDRESS), both)
    expect(officialSolUsdc?.officialAuthority).toBe('Circle')
    expect(officialSolUsdc?.verified).toBeUndefined()

    const officialEthUsdc = scopedTradeToken(usdc, both)
    expect(officialEthUsdc?.officialAuthority).toBe('Circle')
    const lookalike = scopedTradeToken({ ...usdc, address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb49' }, both)
    expect(lookalike?.officialAuthority).toBeUndefined()

    const bitcoin = pickerTokens({ chains: ['ethereum'] }, 'WBTC', [], [])[0]
    expect(bitcoin).toMatchObject({ symbol: 'WBTC', officialAuthority: 'WBTC Network' })
  })
  it('applies chains, caller whitelist and per-chain limits together on every path', () => {
    const fixed = { ...mixed, tokens: [eth, usdc, weth] }
    expect(pickerTokens(fixed, '', [weth, pump], [weth, pump])).toMatchObject([eth, { ...usdc, officialAuthority: 'Circle' }])
    expect(pickerTokens(fixed, ETH_USDC_ADDRESS.toLowerCase(), [], [])).toMatchObject([{ ...usdc, officialAuthority: 'Circle' }])
    for (const q of ['', 'WETH', weth.address, pumpMint, `https://pump.fun/coin/${pumpMint}`]) {
      expect(pickerTokens(fixed, q, [weth, pump], [pump], true)).toEqual([])
    }
    expect(scopedTradeToken(weth, fixed)).toBeUndefined()
    expect(scopedTradeToken(pump, fixed)).toBeUndefined()
    expect(pickerTokens({ ...both, tokens: [] }, ETH_USDC_ADDRESS, [usdc], [usdc])).toEqual([])
    expect(pickerTokens({ ...fixed, chains: ['solana'] }, '', [eth], [eth])).toEqual([])
  })
  it('keeps Solana discovery and verified share-link paste open when only Ethereum is restricted', () => {
    expect(pickerTokens(mixed, `https://pump.fun/coin/${pumpMint}?ref=ignore`, [], [pump])).toEqual([pump])
    expect(pickerTokens(mixed, pumpMint, [], [])).toEqual([pastedTradeToken(pumpMint)])
    expect(pickerTokens(mixed, weth.address, [weth], [weth])).toEqual([])
    expect(pickerTokens({ ...both, restrictByChain: { solana: [] } }, pumpMint, [], [pump])).toEqual([])
    expect(pickerTokens(both, 'USDC', [], []).map(token => token.chain)).toEqual(['solana', 'ethereum'])
  })
  it('preserves declared metadata and prevents stored or discovered rows from impersonating native USDC', () => {
    const poisoned = { ...usdc, name: 'Impersonator', symbol: 'BAD', image }
    expect(scopedTradeToken(poisoned, both)).toMatchObject({ ...usdc, officialAuthority: 'Circle' })
    expect(scopedTradeToken(poisoned, { ...both, tokens: [{ ...usdc, name: 'Circle USDC', image: undefined }] }))
      .toMatchObject({ ...usdc, name: 'Circle USDC', officialAuthority: 'Circle' })
    expect(parseFavoriteTokens(JSON.stringify([poisoned, usdc]))).toEqual([usdc])
  })
  it('rejects mixed-checksum Ethereum typos, wrong networks and untrusted share URLs', () => {
    expect(pastedTradeToken(ETH_USDC_ADDRESS.replace('A0', 'a0'))).toBeUndefined()
    expect(pastedTradeToken(`https://pump.fun.other.test/coin/${pumpMint}`)).toBeUndefined()
    expect(pastedTradeToken(`https://gmgn.ai/sol/token/abc_${pumpMint}`)?.address).toBe(pumpMint)
    expect(scopedTradeToken({ ...pump, chain: 'ethereum' }, both)).toBeUndefined()
    expect(tradeTokenKey({ ...usdc, address: ETH_USDC_ADDRESS.toLowerCase() })).toBe(tradeTokenKey(usdc))
  })
  it('retains independent favorite identities and removes unsafe labels and artwork from storage', () => {
    const stored = JSON.stringify([null, {}, { ...pump, symbol: 'MAT\u202eCH', image: 'https://unsafe.test/token.png' },
      { ...pump, address: NATIVE_SOL_ADDRESS }, { ...usdc, chain: 'solana' }])
    expect(parseFavoriteTokens(stored)).toEqual([pump, getCatalogTradeToken('solana', NATIVE_SOL_ADDRESS)])
    expect(parseFavoriteTokens('broken')).toEqual([])
    expect(pickerTokens(both, '', [pump], [], true)).toEqual([pump])
  })
})

describe('authenticated Jupiter token name search', () => {
  it('never forwards fixed-list queries, addresses, links, opaque strings or restricted-only scopes', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    for (const query of [pumpMint, weth.address, `https://pump.fun/coin/${pumpMint}`, '0xInvalid', 'X'.repeat(48), 'a', 'two@words']) {
      expect(await searchTradeTokens(query, both, signal)).toEqual([])
    }
    expect(tokenNameQuery('  USD Coin  ')).toBe('USD Coin')
    expect(await searchTradeTokens('Match', { ...both, tokens: [] }, signal)).toEqual([])
    expect(await searchTradeTokens('Match', { ...mixed, chains: ['ethereum'] }, signal)).toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('routes authenticated search through the Wallet API and validates returned token identities', async () => {
    const other = '11111111111111111111111111111111'
    const fetcher = vi.fn().mockResolvedValue(Response.json({ provider: 'jupiter', capturedAt: new Date().toISOString(), tokens: [
      { address: pumpMint, name: pump.name, symbol: pump.symbol, image, decimals: 6, verified: true },
      { address: other, name: pump.name, symbol: pump.symbol, image: 'https://unsafe.test/file', decimals: 6, verified: false },
      { address: weth.address, name: 'Wrong network', symbol: 'MATCH', decimals: 18 },
      { address: NATIVE_SOL_ADDRESS, name: 'Solana', symbol: 'SOL', decimals: 9 },
    ] }))
    vi.stubGlobal('fetch', fetcher)
    const getToken = vi.fn(async (options: unknown) => {
      expect(options).toEqual({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
      return 'wallet-jwt'
    })
    expect(await searchTradeTokens('Match', mixed, signal, getToken)).toEqual([
      { ...pump, image, verified: true }, { chain: 'solana', address: other, name: pump.name, symbol: pump.symbol, verified: false },
    ])
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0][0]).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ action: 'token-search', query: 'Match' })
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer wallet-jwt')
    expect(getToken).toHaveBeenCalledOnce()
  })
  it('allows guest token search through the public Wallet route', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ provider: 'jupiter', tokens: [
      { address: pumpMint, name: pump.name, symbol: pump.symbol, decimals: 6 },
    ] }))
    vi.stubGlobal('fetch', fetcher)
    await expect(searchTradeTokens('Match', mixed, signal, undefined, true)).resolves.toEqual([pump])
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0][0]).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter/public`)
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('Authorization')).toBe(false)
  })
  it('loads recent Solana launches and preserves Jupiter verification and risk labels', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({
      tokens: [{
        address: pumpMint, name: 'Fresh Pump', symbol: 'FRESH', image,
        verified: true, recent: true, organicScoreLabel: 'medium',
        audit: { isSus: false, mintAuthorityDisabled: false },
      }],
    }))
    vi.stubGlobal('fetch', fetcher)
    const getToken = vi.fn(async () => 'wallet-jwt')
    await expect(recentTradeTokens({ chains: ['solana'] }, signal, getToken)).resolves.toMatchObject([
      { address: pumpMint, name: 'Fresh Pump', symbol: 'FRESH', verified: true, recent: true,
        organicScoreLabel: 'medium', riskFlag: true },
    ])
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ action: 'token-recent' })
  })
  it('surfaces upstream failure and keeps local exact identity available', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(searchTradeTokens('Match', both, signal, async () => 'wallet-jwt')).rejects.toThrow('unavailable')
    expect(pickerTokens(both, pumpMint, [], [])).toEqual([pastedTradeToken(pumpMint)])
  })
})
