import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CURATED_TRADE_TOKENS, ETH_USDC_ADDRESS, NATIVE_ETH_ADDRESS, NATIVE_SOL_ADDRESS, SOL_USDC_ADDRESS,
  getCatalogTradeToken, parseFavoriteTokens, pastedTradeToken, pickerTokens, scopedTradeToken, searchTradeTokens,
  tokenNameQuery, tradeTokenKey, type TradeToken, type TradeTokenScope,
} from './tradeTokens'

const both: TradeTokenScope = { chains: ['solana', 'ethereum'] }
const eth = getCatalogTradeToken('ethereum', NATIVE_ETH_ADDRESS)!
const usdc = getCatalogTradeToken('ethereum', ETH_USDC_ADDRESS)!
const weth = CURATED_TRADE_TOKENS.find(token => token.symbol === 'WETH')!
const pumpMint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'
const pump: TradeToken = { chain: 'solana', address: pumpMint, symbol: 'MATCH', name: 'Match token' }
const mixed: TradeTokenScope = { ...both, restrictByChain: { ethereum: [NATIVE_ETH_ADDRESS, ETH_USDC_ADDRESS.toLowerCase()] } }
const image = `https://cdn.dexscreener.com/cms/images/${'1'.repeat(64)}?width=96`
const signal = new AbortController().signal
afterEach(() => vi.unstubAllGlobals())

describe('picker address policy', () => {
  it('indexes all catalog entries by canonical chain and address, including both USDC logos', () => {
    for (const token of CURATED_TRADE_TOKENS) {
      expect(getCatalogTradeToken(token.chain, token.address)).toEqual(token)
      expect(scopedTradeToken(token, both)).toEqual(token)
      if (token.image) expect(token.image).toMatch(/^https:\/\/coin-images\.coingecko\.com\//)
    }
    expect(getCatalogTradeToken('ethereum', ETH_USDC_ADDRESS.toLowerCase())).toEqual(usdc)
    expect(getCatalogTradeToken('solana', SOL_USDC_ADDRESS)?.image).toBe(usdc.image)
    expect(getCatalogTradeToken('ethereum', SOL_USDC_ADDRESS)).toBeUndefined()
    expect(pickerTokens({ chains: ['solana'] }, '', [], []).map(token => token.symbol)).toEqual(['SOL', 'USDC', 'USDT', 'JUP', 'BONK', 'PDAO'])
  })
  it('applies chains, caller whitelist and per-chain limits together on every path', () => {
    const fixed = { ...mixed, tokens: [eth, usdc, weth] }
    expect(pickerTokens(fixed, '', [weth, pump], [weth, pump])).toEqual([eth, usdc])
    expect(pickerTokens(fixed, ETH_USDC_ADDRESS.toLowerCase(), [], [])).toEqual([usdc])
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
    expect(scopedTradeToken(poisoned, both)).toEqual(usdc)
    expect(scopedTradeToken(poisoned, { ...both, tokens: [{ ...usdc, name: 'Circle USDC', image: undefined }] }))
      .toEqual({ ...usdc, name: 'Circle USDC' })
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

describe('public token name search', () => {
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
  it('filters DEX results by allowed network, chain/address, base identity and validated publisher image', async () => {
    const pair = { chainId: 'solana', baseToken: pump, quoteToken: { address: NATIVE_SOL_ADDRESS }, info: { imageUrl: image } }
    const other = { ...pump, address: '11111111111111111111111111111111', image: undefined }
    const pairs = [null, pair, pair, { ...pair, baseToken: other, info: { imageUrl: 'https://unsafe.test/file' } },
      { ...pair, chainId: 'base' }, { ...pair, baseToken: { ...pump, symbol: 'OTHER', name: 'Other token' }, quoteToken: pump },
      { ...pair, chainId: 'ethereum', baseToken: { ...pump, address: weth.address }, quoteToken: usdc }]
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ pairs }) })
    vi.stubGlobal('fetch', fetcher)
    expect(await searchTradeTokens('Match', mixed, signal)).toEqual([{ ...pump, image }, { ...other, image: undefined }])
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledWith('https://api.dexscreener.com/latest/dex/search?q=Match',
      { method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal })
  })
  it('surfaces upstream failure and keeps local exact identity available', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(searchTradeTokens('Match', both, signal)).rejects.toThrow('unavailable')
    expect(pickerTokens(both, pumpMint, [], [])).toEqual([pastedTradeToken(pumpMint)])
  })
})
