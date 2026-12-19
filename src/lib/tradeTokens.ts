import { getAddress } from 'ethers/address'
import { tokenImageUrl } from './contractPrices'
import { createJupiterApi } from './jupiterApi'
import { parseLaunchTokenInput } from './launchTokenInput'
import { getOfficialAsset } from './officialAssets'

export type TradeToken = {
  chain: 'ethereum' | 'solana'
  address: string
  symbol: string
  name: string
  image?: string
  officialAuthority?: string
  verified?: boolean
  recent?: boolean
  organicScoreLabel?: 'high' | 'medium' | 'low' | 'unknown'
  riskFlag?: boolean
}
export type TradeChain = TradeToken['chain']
export type TradeTokenScope = {
  chains: readonly TradeChain[]
  tokens?: readonly TradeToken[]
  restrictByChain?: Partial<Record<TradeChain, readonly string[]>>
}

export const NATIVE_ETH_ADDRESS = '0x0000000000000000000000000000000000000000'
export const NATIVE_SOL_ADDRESS = 'So11111111111111111111111111111111111111112'
export const ETH_USDC_ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
export const SOL_USDC_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const SOL_PDAO_ADDRESS = '9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump'

const imageBase = 'https://coin-images.coingecko.com/coins/images'
const usdcImage = `${imageBase}/6319/small/usdc.png`
export const CURATED_TRADE_TOKENS: readonly TradeToken[] = [
  { chain: 'solana', address: NATIVE_SOL_ADDRESS, symbol: 'SOL', name: 'Solana', image: `${imageBase}/4128/small/solana.png` },
  { chain: 'ethereum', address: NATIVE_ETH_ADDRESS, symbol: 'ETH', name: 'Ethereum', image: `${imageBase}/279/small/ethereum.png` },
  { chain: 'solana', address: SOL_USDC_ADDRESS, symbol: 'USDC', name: 'USD Coin', image: usdcImage },
  { chain: 'ethereum', address: ETH_USDC_ADDRESS, symbol: 'USDC', name: 'USD Coin', image: usdcImage },
  { chain: 'ethereum', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH', name: 'Wrapped Ether', image: `${imageBase}/2518/small/weth.png` },
  { chain: 'ethereum', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', name: 'Tether USD', image: `${imageBase}/325/small/Tether.png` },
  { chain: 'ethereum', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', symbol: 'WBTC', name: 'Wrapped Bitcoin', image: `${imageBase}/7598/small/wrapped_bitcoin_wbtc.png` },
  { chain: 'solana', address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', symbol: 'USDT', name: 'Tether USD', image: `${imageBase}/325/small/Tether.png` },
  { chain: 'solana', address: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', name: 'Jupiter', image: `${imageBase}/34188/small/jup.png` },
  { chain: 'solana', address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK', name: 'Bonk', image: `${imageBase}/28600/small/bonk.jpg` },
  { chain: 'solana', address: SOL_PDAO_ADDRESS, symbol: 'PDAO', name: 'PDAO' },
]

function canonicalAddress(chain: TradeChain, input: unknown): string | undefined {
  if (typeof input !== 'string') return
  if (chain === 'ethereum' && /^0x[0-9a-fA-F]{40}$/.test(input)) {
    try { return getAddress(input) } catch { return }
  }
  if (chain === 'solana') {
    const parsed = parseLaunchTokenInput(input)
    if (parsed?.source === 'mint' && parsed.mint === input) return parsed.mint
  }
}

export function getCatalogTradeToken(chain: TradeChain, address: string): TradeToken | undefined {
  const normalized = canonicalAddress(chain, address)
  return CURATED_TRADE_TOKENS.find(token => token.chain === chain && token.address === normalized)
}

export function tradeTokenKey(token: Pick<TradeToken, 'chain' | 'address'>) {
  return `${token.chain}:${token.chain === 'ethereum' ? token.address.toLowerCase() : token.address}`
}

function cleanText(value: unknown, max: number) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : ''
}

function normalizeToken(value: unknown): TradeToken | undefined {
  if (!value || typeof value !== 'object') return
  const data = value as Partial<TradeToken>
  if (data.chain !== 'ethereum' && data.chain !== 'solana') return
  const address = canonicalAddress(data.chain, data.address)
  const symbol = cleanText(data.symbol, 32), name = cleanText(data.name, 80)
  if (!address || !symbol || !name) return
  const image = tokenImageUrl(data.image)
  return { chain: data.chain, address, symbol, name,
    ...(image && { image }),
    ...(typeof data.verified === 'boolean' ? { verified: data.verified } : {}),
    ...(data.recent === true ? { recent: true } : {}),
    ...(['high', 'medium', 'low', 'unknown'].includes(String(data.organicScoreLabel))
      ? { organicScoreLabel: data.organicScoreLabel as TradeToken['organicScoreLabel'] } : {}),
    ...(data.riskFlag === true ? { riskFlag: true } : {}),
  }
}

/** Applies both address policies and uses the caller's or catalog's identity metadata first. */
export function scopedTradeToken(value: unknown, scope: TradeTokenScope): TradeToken | undefined {
  const token = normalizeToken(value)
  if (!token || !scope.chains.includes(token.chain)) return
  const allowed = scope.restrictByChain?.[token.chain]
  if (allowed !== undefined && !allowed.some(address => canonicalAddress(token.chain, address) === token.address)) return
  const known = getCatalogTradeToken(token.chain, token.address)
  const official = getOfficialAsset(token.chain === 'solana' ? 'solana-mainnet' : 'ethereum-mainnet', token.address)
  const addOfficialAuthority = (asset: TradeToken) => official ? { ...asset, officialAuthority: official.authority } : asset
  if (scope.tokens !== undefined) {
    const declared = scope.tokens.find(entry => entry.chain === token.chain && canonicalAddress(entry.chain, entry.address) === token.address)
    const metadata = normalizeToken(declared)
    if (!metadata) return
    return addOfficialAuthority(known?.image && !metadata.image ? { ...metadata, image: known.image } : metadata)
  }
  return addOfficialAuthority(known ?? token)
}

export function pastedTradeToken(input: string): TradeToken | undefined {
  const text = input.trim()
  const ethereum = canonicalAddress('ethereum', text)
  if (ethereum) return getCatalogTradeToken('ethereum', ethereum) ??
    { chain: 'ethereum', address: ethereum, symbol: 'ERC-20', name: 'Pasted contract address' }
  const solana = parseLaunchTokenInput(text)?.mint
  if (solana) return getCatalogTradeToken('solana', solana) ??
    { chain: 'solana', address: solana, symbol: 'SPL', name: 'Pasted mint address' }
}

export function tokenNameQuery(input: string) {
  const q = input.trim()
  // Only token-name searches leave the wallet. Addresses, URLs and long opaque values stay local.
  if (q.length < 2 || q.length > 48 || /^0x/i.test(q) || q.split(/\s+/).length > 4 ||
      /[A-Za-z0-9]{24,}|\b(error|exception|failed|timeout|undefined|denied)\b/i.test(q) ||
      !/^[\p{L}\p{N}$][\p{L}\p{M}\p{N} _$-]*$/u.test(q)) return
  return q
}

function matchesName(token: TradeToken, query: string) {
  return `${token.symbol} ${token.name}`.toLowerCase().includes(query.toLowerCase())
}

export function pickerTokens(scope: TradeTokenScope, input: string, favorites: readonly TradeToken[],
  results: readonly TradeToken[], favoritesOnly = false): TradeToken[] {
  const query = input.trim()
  const exact = pastedTradeToken(query)
  const favoriteKeys = new Set(favorites.map(tradeTokenKey))
  const entries = scope.tokens ?? [...CURATED_TRADE_TOKENS, ...favorites, ...results, ...(exact ? [exact] : [])]
  const byIdentity = new Map<string, TradeToken>()
  for (const entry of entries) {
    const token = scopedTradeToken(entry, scope)
    if (!token) continue
    const key = tradeTokenKey(token)
    if (byIdentity.has(key) || (favoritesOnly && !favoriteKeys.has(key))) continue
    if (exact ? key !== tradeTokenKey(exact) : !matchesName(token, query)) continue
    byIdentity.set(key, token)
  }
  return [...byIdentity.values()]
}

export async function searchTradeTokens(
  input: string, scope: TradeTokenScope, signal: AbortSignal,
  getToken?: Parameters<typeof createJupiterApi>[0],
  allowAnonymous = false,
): Promise<TradeToken[]> {
  const query = tokenNameQuery(input)
  if (!query || scope.tokens !== undefined || pastedTradeToken(input) ||
      !scope.chains.includes('solana') || scope.restrictByChain?.solana !== undefined) return []
  const response = await createJupiterApi(getToken, undefined, allowAnonymous).searchTokens(query, signal)
  if (!response.ok) throw new Error('Token search unavailable.')
  const body = await response.json()
  if (!Array.isArray(body?.tokens)) throw new Error('Invalid token search response.')
  const found = new Map<string, TradeToken>()
  for (const row of body.tokens.slice(0, 50)) {
    const candidate = normalizeToken({
      chain: 'solana', address: row?.address, symbol: row?.symbol, name: row?.name, image: row?.image,
      verified: row?.verified, organicScoreLabel: row?.organicScoreLabel,
      riskFlag: row?.audit?.isSus === true || row?.audit?.mintAuthorityDisabled === false ||
        row?.audit?.freezeAuthorityDisabled === false,
    })
    const token = candidate && scopedTradeToken(candidate, scope)
    if (token && matchesName(token, query) && !found.has(tradeTokenKey(token))) found.set(tradeTokenKey(token), token)
  }
  return [...found.values()]
}

export async function recentTradeTokens(
  scope: TradeTokenScope, signal: AbortSignal,
  getToken?: Parameters<typeof createJupiterApi>[0],
  allowAnonymous = false,
): Promise<TradeToken[]> {
  if (!scope.chains.includes('solana') || scope.tokens !== undefined || scope.restrictByChain?.solana !== undefined) return []
  const response = await createJupiterApi(getToken, undefined, allowAnonymous).recentTokens(signal)
  if (!response.ok) throw new Error('Recent Solana launches are unavailable.')
  const body = await response.json()
  if (!Array.isArray(body?.tokens)) throw new Error('Invalid recent-token response.')
  const found = new Map<string, TradeToken>()
  for (const row of body.tokens.slice(0, 50)) {
    const candidate = normalizeToken({
      chain: 'solana', address: row?.address, symbol: row?.symbol, name: row?.name,
      image: row?.image, verified: row?.verified, recent: true,
      organicScoreLabel: row?.organicScoreLabel,
      riskFlag: row?.audit?.isSus === true || row?.audit?.mintAuthorityDisabled === false ||
        row?.audit?.freezeAuthorityDisabled === false,
    })
    const token = candidate && scopedTradeToken(candidate, scope)
    if (token && !found.has(tradeTokenKey(token))) found.set(tradeTokenKey(token), token)
  }
  return [...found.values()]
}

export const FAVORITES_STORAGE_KEY = 'pdao.trade.favorite-tokens.v1'
export function parseFavoriteTokens(stored: string | null): TradeToken[] {
  if (!stored || stored.length > 80_000) return []
  try {
    const rows = JSON.parse(stored)
    if (!Array.isArray(rows)) return []
    const checked = new Map<string, TradeToken>()
    for (const row of rows.slice(0, 50)) {
      const token = normalizeToken(row)
      if (token) checked.set(tradeTokenKey(token), getCatalogTradeToken(token.chain, token.address) ?? token)
    }
    return [...checked.values()]
  } catch { return [] }
}
