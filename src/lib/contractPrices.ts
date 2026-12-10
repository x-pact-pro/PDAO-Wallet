import bs58 from 'bs58'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'
import { createJupiterApi } from './jupiterApi'

export type ContractPriceAsset = { network: 'solana' | 'ethereum'; address: string; decimals?: number | null }
export type ContractPriceSource = {
  provider: 'Alchemy' | 'Jupiter' | 'LI.FI'
  status: 'current' | 'stale' | 'unavailable'
  priceUsd: number | null
  observedAt: number | null
  timeBasis: 'retrieved'
}
export type ContractPrice = {
  network: ContractPriceAsset['network']; address: string; decimals: number | null; currency: 'USD'
  status: 'single-source' | 'stale' | 'unavailable'
  priceUsd: number | null; observedAt: number | null; sources: ContractPriceSource[]
  metadata?: { name?: string; symbol?: string; imageUrl?: string }
}
export type ContractPriceGetToken = (options: BillingTokenOptions) => Promise<string | undefined>

function normalizedAddress(network: ContractPriceAsset['network'], value: unknown): string | undefined {
  if (typeof value !== 'string') return
  if (network === 'ethereum') return /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : undefined
  if (value.length < 32 || value.length > 44) return
  try { if (bs58.decode(value).length === 32) return value } catch { /* Invalid base58 address. */ }
}

function boundedText(value: unknown, max: number) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) || undefined : undefined
}

export function tokenImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('https://')) return
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return
    const safePath = /^\/[A-Za-z0-9/_?&=.%+:-]+$/.test(url.pathname + url.search) && !url.pathname.includes('..')
    if (!safePath) return
    if ((url.origin === 'https://coin-images.coingecko.com' || url.origin === 'https://assets.coingecko.com') &&
        /^\/coins\/images\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9]+)?$/.test(url.pathname) && !url.search) return url.href
    if ((url.hostname === 'static.jup.ag' || url.hostname === 'img.jup.ag' ||
        url.hostname === 'static.datapi.jup.ag') && !url.port) return url.href
    if (url.origin === 'https://raw.githubusercontent.com' && !url.search &&
        /^\/trustwallet\/assets\/master\/blockchains\/[a-z0-9_-]+\/assets\/0x[0-9a-fA-F]{40}\/logo\.png$/.test(url.pathname)) return url.href
    if (url.origin === 'https://static.alchemyapi.io' &&
        /^\/images\/assets\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9]+)?$/.test(url.pathname) && !url.search) return url.href
  } catch { /* Invalid artwork is omitted; token identity remains usable. */ }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function usd(value: unknown) {
  const amount = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(amount) && amount > 0 && amount <= 1e12 ? amount : undefined
}

async function responseJson(response: Response) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json') ||
      Number(response.headers.get('content-length') || 0) > 512 * 1024 || !response.body) {
    await response.body?.cancel()
    throw new Error('Market data is unavailable.')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 512 * 1024) throw new Error('Market response exceeded its size limit.')
      chunks.push(value)
    }
  } finally { void reader.cancel().catch(() => {}) }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

async function getAccessToken(getToken: ContractPriceGetToken | undefined, signal: AbortSignal) {
  if (!getToken) throw new Error('Sign in to view token prices.')
  let token: string | undefined
  try {
    token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), signal)
  } catch {
    signal.throwIfAborted()
    throw new Error('Sign in to view token prices.')
  }
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error('Sign in to view token prices.')
  return token
}

function unavailable(
  asset: ContractPriceAsset, address: string, metadata?: ContractPrice['metadata'], decimals = asset.decimals ?? null,
): ContractPrice {
  const source: ContractPriceSource = { provider: 'Alchemy', status: 'unavailable', priceUsd: null, observedAt: null, timeBasis: 'retrieved' }
  return { network: asset.network, address, decimals, currency: 'USD',
    status: 'unavailable', priceUsd: null, observedAt: null, sources: [source], ...(metadata && { metadata }) }
}

export function effectiveContractPrice(result: ContractPrice, now = Date.now()): ContractPrice {
  const source = result.sources[0]
  if (!source || source.observedAt === null || source.priceUsd === null ||
      source.observedAt > now + 60_000 || now - source.observedAt > 300_000) {
    const stale = source?.status === 'current' && source.observedAt !== null && now - source.observedAt > 300_000
    const next = source ? { ...source, status: stale ? 'stale' as const : 'unavailable' as const,
      priceUsd: stale ? source.priceUsd : null } : undefined
    return { ...result, status: stale ? 'stale' : 'unavailable', priceUsd: stale ? source.priceUsd : null,
      observedAt: stale ? source.observedAt : null, sources: next ? [next] : [] }
  }
  return { ...result, status: 'single-source' }
}

/** Prefer the authenticated Alchemy Prices API; retain Jupiter and LI.FI display-price fallbacks. */
export function createContractPriceReader({
  fetchImpl = fetch, now = Date.now, config = globalThis.window?.PDAO_CONFIG?.walletApi,
}: {
  fetchImpl?: typeof fetch; now?: () => number; config?: Window['PDAO_CONFIG']['walletApi']
} = {}) {
  return async (
    assets: readonly ContractPriceAsset[], signal?: AbortSignal, getToken?: ContractPriceGetToken,
  ): Promise<ContractPrice[]> => {
    signal?.throwIfAborted()
    if (assets.length > 20) throw new RangeError('Request up to 20 token prices at a time.')
    const checked = assets.map(asset => normalizedAddress(asset.network, asset.address))
    const valid = assets.map((asset, i) => checked[i] ? { ...asset, address: checked[i]! } : undefined)
    const results = await Promise.all(assets.map(async (asset, index) => {
      const address = checked[index]
      const item = valid[index]
      if (!address || !item) return unavailable(asset, asset.address)
      const timeout = AbortSignal.timeout(12_000)
      const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        let body: Record<string, unknown>
        let provider: ContractPriceSource['provider']
        let metadata: ContractPrice['metadata'] | undefined
        let priceUsd: number | undefined
        let observedAt: number
        let decimals = asset.decimals ?? null
        if (asset.network === 'solana') {
          if (!getToken) throw new Error('Sign in to view token prices.')
          const api = createJupiterApi(getToken, config)
          const bearer = await getAccessToken(getToken, bounded)
          const [jupiterResult, alchemyResult] = await Promise.allSettled([
            api.searchTokens(address, bounded).then(responseJson),
            abortable(fetchImpl(`${BILLING_API_ORIGIN}/v1/market/prices`, {
              method: 'POST', body: JSON.stringify({ network: 'solana-mainnet', tokens: [address] }),
              headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${bearer}` },
              cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: bounded,
            }), bounded).then(responseJson),
          ])
          const jupiterBody = jupiterResult.status === 'fulfilled' ? jupiterResult.value : undefined
          const tokenRows = Array.isArray(jupiterBody?.tokens) ? jupiterBody.tokens : []
          const token = tokenRows.map(object).find(row => row.address === address)
          if (token && (!Number.isInteger(token.decimals) ||
              (asset.decimals !== undefined && asset.decimals !== null && token.decimals !== asset.decimals)))
            return unavailable(asset, address)
          if (token) {
            decimals = token.decimals as number
            metadata = {
              name: boundedText(token.name, 80), symbol: boundedText(token.symbol, 32),
              imageUrl: tokenImageUrl(token.image),
            }
          }
          const alchemyBody = alchemyResult.status === 'fulfilled' ? alchemyResult.value : undefined
          const alchemyRow = alchemyBody?.network === 'solana-mainnet' && Array.isArray(alchemyBody.prices)
            ? alchemyBody.prices.map(object).find(row => row.address === address && row.provider === 'alchemy')
            : undefined
          priceUsd = usd(alchemyRow?.priceUsd)
          provider = priceUsd === undefined ? 'Jupiter' : 'Alchemy'
          observedAt = Date.parse(typeof alchemyRow?.observedAt === 'string'
            ? alchemyRow.observedAt : typeof jupiterBody?.capturedAt === 'string' ? jupiterBody.capturedAt : '')
          if (priceUsd === undefined) priceUsd = usd(token?.priceUsd)
        } else {
          const bearer = await getAccessToken(getToken, bounded)
          const reply = await abortable(fetchImpl(`${BILLING_API_ORIGIN}/v1/market/prices`, {
            method: 'POST', body: JSON.stringify({ chainId: 1, tokens: [address] }),
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${bearer}` },
            cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: bounded,
          }), bounded)
          body = await responseJson(reply)
          if (body.chainId !== 1 || body.network !== 'eth-mainnet' ||
              !['alchemy', 'lifi', 'mixed'].includes(String(body.provider)) ||
              !Array.isArray(body.prices) || typeof body.capturedAt !== 'string') throw new Error()
          const row = body.prices.map(object).find(value => typeof value.address === 'string' && value.address.toLowerCase() === address)
          if (!row) return unavailable(asset, address)
          priceUsd = usd(row.priceUsd)
          provider = row.provider === 'alchemy' ? 'Alchemy' : 'LI.FI'
          observedAt = Date.parse(typeof row.observedAt === 'string' ? row.observedAt : body.capturedAt)
          decimals = asset.decimals ?? null
        }
        bounded.throwIfAborted()
        if (priceUsd === undefined || !Number.isFinite(observedAt) || observedAt <= 0 ||
            observedAt > now() + 60_000 || now() - observedAt > 300_000)
          return unavailable(asset, address, metadata, decimals)
        const source: ContractPriceSource = { provider, status: 'current', priceUsd, observedAt, timeBasis: 'retrieved' }
        return effectiveContractPrice({
          network: asset.network, address, decimals, currency: 'USD', status: 'single-source',
          priceUsd, observedAt, sources: [source], ...(metadata && { metadata }),
        }, now())
      } catch {
        signal?.throwIfAborted()
        return unavailable(asset, address)
      }
    }))
    signal?.throwIfAborted()
    return results
  }
}

export const readContractPrices = createContractPriceReader()
