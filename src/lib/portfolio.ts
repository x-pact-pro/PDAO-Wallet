import bs58 from 'bs58'
import { readContractPrices, tokenImageUrl } from './contractPrices'
import { createNativeRpc, solanaBalanceValue } from './nativeSend'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'

export type EvmPortfolioNetwork =
  | 'ethereum-mainnet' | 'base-mainnet' | 'arbitrum-mainnet' | 'robinhood-mainnet' | 'arc-mainnet'
export type PortfolioNetwork = 'solana-mainnet' | EvmPortfolioNetwork
export function portfolioNetworkLabel(network: PortfolioNetwork) {
  return network === 'solana-mainnet' ? 'Solana'
    : EVM_BY_NETWORK[network]?.label ?? 'EVM'
}
export type PortfolioBalance = {
  network: PortfolioNetwork
  symbol: 'SOL' | 'ETH' | 'USDC'
  amount: string | null
  addresses: number
  checked: number
  observedAt: string
  error?: string
}

export type SolanaTokenBalance = {
  mint: string
  amount: string | null
  decimals: number | null
  accounts: number
  owners: number
}

export type PortfolioToken = {
  network: PortfolioNetwork
  owner: string
  contract: string
  raw: string
  amount: string | null
  decimals: number | null
  accounts: number
  source: 'SPL Token' | 'Token-2022' | 'Alchemy DAS' | 'Streamflow' | 'Alchemy' | 'Blockscout' | 'Ethereum RPC'
  observedAt: number
  name?: string
  symbol?: string
  image?: string
  fallbackImage?: string
  marketPrice?: {
    network: PortfolioNetwork; address: string; priceUsd: number; observedAt: number
    provider: 'alchemy' | 'lifi' | 'Jupiter'
  }
  scaledUnits?: boolean
  streamflow?: boolean
  streamIds?: string[]
}

export type MarketQuote = { id: string; price: number; observedAt?: number; image?: string }
export type TokenSnapshot = {
  tokens: PortfolioToken[]; notes: string[]; observedAt: number; complete: boolean
  loadMore?: () => Promise<TokenSnapshot>
  loadMoreLabel?: 'Load more Solana tokens' | 'Load more EVM tokens' | 'Load more Ethereum tokens' | 'Load more token details'
}
type PortfolioGetToken = (options: BillingTokenOptions) => Promise<string | undefined>
class WalletMarketAuthorizationUnavailable extends Error {}
type EvmNetworkConfig = { chainId: number; network: EvmPortfolioNetwork; symbol: 'ETH' | 'USDC'; label: string }
const EVM_NETWORKS: readonly EvmNetworkConfig[] = [
  { chainId: 1, network: 'ethereum-mainnet', symbol: 'ETH', label: 'Ethereum' },
  { chainId: 8453, network: 'base-mainnet', symbol: 'ETH', label: 'Base' },
  { chainId: 42161, network: 'arbitrum-mainnet', symbol: 'ETH', label: 'Arbitrum One' },
  { chainId: 4663, network: 'robinhood-mainnet', symbol: 'ETH', label: 'Robinhood Chain' },
  { chainId: 5042, network: 'arc-mainnet', symbol: 'USDC', label: 'Arc' },
]
const EVM_BY_NETWORK = Object.fromEntries(EVM_NETWORKS.map(item => [item.network, item])) as Record<EvmPortfolioNetwork, EvmNetworkConfig>
const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const ARC_USDC = '0x3600000000000000000000000000000000000000'
const ETH_ADDRESS = /^0x[0-9a-f]{40}$/i
const BLOCKSCOUT = 'https://eth.blockscout.com/api/v2'
const STREAMFLOW_API = 'https://api-public.streamflow.finance/v2/api/contracts/tabularium/'
const STREAMFLOW_PROGRAM = 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m'
const MAX_STREAMFLOW_CONTRACTS = 500
const MAX_STREAMFLOW_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_INDEX_PAGES = 4
const MAX_PAGE_SIZE = 50
const MAX_SOLANA_ASSET_PAGE = 100
const PRICE_TOKEN_LIMIT = 20

export function freshPortfolioObservation(at: number | undefined, now = Date.now()) {
  return at !== undefined && Number.isFinite(at) && now - at >= -60_000 && now - at <= 300_000
}

export function portfolioAssetUsd(amount: string | null, quote: MarketQuote | undefined, now = Date.now()) {
  if (amount === null || !quote || !freshPortfolioObservation(quote.observedAt, now) || !Number.isFinite(quote.price) || quote.price <= 0) return null
  const value = Number(amount) * quote.price
  return Number.isFinite(value) ? value : null
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function solanaKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false
  try { return bs58.decode(value).length === 32 } catch { return false }
}

function decimalPlaces(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{1,3}$/.test(value)) value = Number(value)
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined
}

function rawAmount(value: unknown, bits: number) {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) return undefined
  const raw = BigInt(value)
  return raw < (1n << BigInt(bits)) ? raw : undefined
}

function displayText(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim().slice(0, 80) || undefined : undefined
}

export { tokenImageUrl as portfolioLogoUrl } from './contractPrices'

async function publicJson(url: URL | string, signal = AbortSignal.timeout(8_000)): Promise<unknown> {
  const response = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', signal })
  if (!response.ok) throw new Error('Portfolio data source unavailable.')
  const servedAt = response.headers.get('date')
  const cacheAge = response.headers.get('age')
  if ((servedAt && !freshPortfolioObservation(Date.parse(servedAt))) || (cacheAge && (!/^\d+$/.test(cacheAge) || Number(cacheAge) > 300))) throw new Error('Stale portfolio response.')
  return response.json()
}

const SOLANA_TOKEN_PROGRAMS = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
] as const

const RPCS: Record<EvmPortfolioNetwork, string[]> = {
  'ethereum-mainnet': [window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://ethereum-rpc.publicnode.com'],
  'base-mainnet': ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
  'arbitrum-mainnet': ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
  'robinhood-mainnet': [window.PDAO_CONFIG.publicRpc.robinhoodRpc, 'https://rpc.mainnet.chain.robinhood.com'],
  'arc-mainnet': [window.PDAO_CONFIG.publicRpc.arcRpc],
}
const SOLANA_RPCS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']
try {
  window.sessionStorage?.removeItem('pdao.read-rpc-endpoints.session.v1')
} catch {
  // Ignore unavailable session storage.
}

const networkRpc = createNativeRpc({
  solana: SOLANA_RPCS,
  evm: RPCS['ethereum-mainnet'],
  evmByNetwork: {
    ethereum: RPCS['ethereum-mainnet'], base: RPCS['base-mainnet'], arbitrum: RPCS['arbitrum-mainnet'],
    robinhood: RPCS['robinhood-mainnet'], arc: RPCS['arc-mainnet'],
  },
}, (url, options) => fetch(url, {
  ...options,
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  redirect: 'error',
}))

function units(raw: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals)
  const whole = raw / scale
  const fraction = (raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

async function readOwnerGroups<T, R>(owners: T[], read: (owner: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < owners.length; i += 3) {
    const batch = await Promise.all(owners.slice(i, i + 3).map(read))
    results.push(...batch)
  }
  return results
}

async function postWalletMarket(path: string, body: Record<string, unknown>, getToken: PortfolioGetToken, signal?: AbortSignal) {
  const origin = window.PDAO_CONFIG?.walletApi?.origin
  if (origin !== BILLING_API_ORIGIN) throw new Error('Unknown Wallet Market API.')
  const timeout = AbortSignal.timeout(16_000)
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
  bounded.throwIfAborted()
  let token: string | undefined
  try {
    token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), bounded)
  } catch {
    bounded.throwIfAborted()
    throw new WalletMarketAuthorizationUnavailable('Wallet Market API authorization is unavailable.')
  }
  if (typeof token !== 'string' || !token || /\s/.test(token))
    throw new WalletMarketAuthorizationUnavailable('Wallet Market API authorization is unavailable.')
  const response = await fetch(`${BILLING_API_ORIGIN}${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: bounded,
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403)
      throw new WalletMarketAuthorizationUnavailable('Wallet Market API authorization is unavailable.')
    throw new Error('Wallet Market API returned an error.')
  }
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json') ||
      Number(response.headers.get('content-length') || 0) > 4 * 1024 * 1024 || !response.body)
    throw new Error('Invalid Wallet Market API response.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), bounded)
      bounded.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > 4 * 1024 * 1024) throw new Error('Wallet Market API response exceeded the size limit.')
      chunks.push(value)
    }
  } finally { void reader.cancel().catch(() => {}) }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

async function readMarketAssets(body: Record<string, unknown>, getToken: PortfolioGetToken, signal?: AbortSignal) {
  return postWalletMarket('/v1/market/assets', body, getToken, signal)
}

async function readMarketPrices(
  network: EvmPortfolioNetwork, addresses: string[], getToken: PortfolioGetToken, signal?: AbortSignal,
) {
  const chainId = EVM_BY_NETWORK[network].chainId
  const value = await postWalletMarket('/v1/market/prices', { chainId, tokens: addresses }, getToken, signal)
  const responseProvider = value.provider
  if (value.chainId !== chainId ||
      (responseProvider !== 'alchemy' && responseProvider !== 'lifi' && responseProvider !== 'mixed') ||
      !Array.isArray(value.prices) ||
      typeof value.capturedAt !== 'string' || !freshPortfolioObservation(Date.parse(value.capturedAt)))
    throw new Error(`Invalid ${EVM_BY_NETWORK[network].label} market price response.`)
  const requested = new Set(addresses.map(address => address.toLowerCase()))
  const prices = new Map<string, PortfolioToken['marketPrice']>()
  for (const item of value.prices) {
    const row = object(item)
    const address = typeof row.address === 'string' && ETH_ADDRESS.test(row.address) ? row.address.toLowerCase() : ''
    const numeric = typeof row.priceUsd === 'number' || typeof row.priceUsd === 'string' ? Number(row.priceUsd) : NaN
    const observedAt = typeof row.observedAt === 'string' ? Date.parse(row.observedAt) : NaN
    const provider = row.provider === 'alchemy' || row.provider === 'lifi' ? row.provider
      : responseProvider === 'mixed' ? undefined : responseProvider
    if (!address || !requested.has(address) || prices.has(address) ||
        !Number.isFinite(numeric) || numeric <= 0 || numeric > 1_000_000_000_000 ||
        (provider !== 'alchemy' && provider !== 'lifi') || !freshPortfolioObservation(observedAt))
      throw new Error(`Invalid ${EVM_BY_NETWORK[network].label} token price.`)
    prices.set(address, { network, address, priceUsd: numeric, observedAt, provider })
  }
  return prices
}

async function readNetwork(network: PortfolioNetwork, addressesInput: string[], getToken?: PortfolioGetToken, signal?: AbortSignal): Promise<PortfolioBalance | null> {
  const isSolana = network === 'solana-mainnet'
  const evmNetwork = isSolana ? undefined : network
  const evmConfig = evmNetwork ? EVM_BY_NETWORK[evmNetwork] : undefined
  const addresses = [...new Set(addressesInput.filter(Boolean).map(address => isSolana ? address : address.toLowerCase()))]
  if (!addresses.length) return null
  const results = await Promise.allSettled(addresses.map(async address => {
    if (isSolana) {
      if (getToken) {
        try {
          const value = await readMarketAssets({ network: 'solana-native', address }, getToken, signal)
          const native = object(value.native)
          const raw = rawAmount(native.balanceRaw, 64)
          if (value.network !== 'solana-mainnet' || value.address !== address || value.provider !== 'alchemy' ||
              native.symbol !== 'SOL' || raw === undefined || native.balance !== units(raw, 9) ||
              typeof value.capturedAt !== 'string' || !freshPortfolioObservation(Date.parse(value.capturedAt)))
            throw new Error('Invalid Solana Mainnet balance.')
          return raw
        } catch {
          signal?.throwIfAborted()
        }
      }
      return networkRpc.read('solana', 'getBalance', [address, { commitment: 'confirmed' }], solanaBalanceValue, false, true)
    }
    if (getToken) {
      try {
        const value = await readMarketAssets({ chainId: evmConfig!.chainId, address }, getToken, signal)
        const native = object(value.native)
        const arcUsdc = object(value.arcUsdc)
        const raw = evmConfig!.chainId === 5042
          ? rawAmount(arcUsdc.balanceRaw, 256)
          : rawAmount(native.balanceRaw, 256)
        if (value.chainId !== evmConfig!.chainId || typeof value.address !== 'string' || value.address.toLowerCase() !== address ||
            value.provider !== 'alchemy' || raw === undefined ||
            (evmConfig!.chainId === 5042
              ? arcUsdc.address !== ARC_USDC || arcUsdc.symbol !== 'USDC' || arcUsdc.decimals !== 6 || arcUsdc.balance !== units(raw, 6)
              : native.symbol !== evmConfig!.symbol || native.balance !== units(raw, 18)) ||
            typeof value.capturedAt !== 'string' ||
            !freshPortfolioObservation(Date.parse(value.capturedAt)))
          throw new Error(`Invalid ${evmConfig!.label} Mainnet balance.`)
        return raw
      } catch {
        signal?.throwIfAborted()
      }
    }
    const rpcNetwork = evmNetwork === 'ethereum-mainnet' ? 'ethereum' : evmNetwork!.replace('-mainnet', '') as 'base' | 'arbitrum' | 'robinhood' | 'arc'
    if (rpcNetwork === 'arc') {
      return networkRpc.read('evm', 'eth_call', [{
        to: ARC_USDC, data: `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}`,
      }, 'latest'], result => {
        if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error('Invalid Arc USDC balance.')
        return BigInt(result)
      }, false, false, rpcNetwork)
    }
    return networkRpc.read('evm', 'eth_getBalance', [address, 'latest'], result => {
      if (typeof result !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(result)) throw new Error('Invalid wei balance.')
      return BigInt(result)
    }, false, false, rpcNetwork)
  }))
  const successful = results.filter((result): result is PromiseFulfilledResult<bigint> => result.status === 'fulfilled')
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  const rawTotal = successful.reduce((sum, result) => sum + result.value, 0n)
  const message = failures[0]?.reason instanceof Error ? failures[0].reason.message : 'A network request failed.'
  return {
    network,
    symbol: isSolana ? 'SOL' : evmConfig!.symbol,
    amount: successful.length ? units(rawTotal, isSolana ? 9 : evmConfig!.chainId === 5042 ? 6 : 18) : null,
    addresses: addresses.length,
    checked: successful.length,
    observedAt: new Date().toISOString(),
    ...(failures.length ? { error: successful.length ? `${failures.length} of ${addresses.length} addresses could not be read.` : message } : {}),
  }
}

export async function readPortfolioBalances(input: { solana: string[]; ethereum: string[] }, getToken?: PortfolioGetToken, signal?: AbortSignal): Promise<PortfolioBalance[]> {
  const results = await Promise.all([
    readNetwork('solana-mainnet', input.solana, getToken, signal),
    ...EVM_NETWORKS.map(({ network }) => readNetwork(network, input.ethereum, getToken, signal)),
  ])
  return results.filter((result): result is PortfolioBalance => result !== null)
}

async function solanaOwnerTokens(owner: string) {
  const accounts = new Map<string, { mint: string; raw: bigint; decimals: number | null; program: string; scaled: boolean }>()
  let partial = false
  let successfulReads = 0
  const inventory = (programId: string, encoding: 'jsonParsed' | 'base64') => networkRpc.read(
    'solana', 'getTokenAccountsByOwner', [owner, { programId }, { commitment: 'confirmed', encoding,
      ...(encoding === 'base64' && { dataSlice: { offset: 0, length: 72 } }) }], result => {
      const rows = object(result).value
      if (!Array.isArray(rows)) throw new Error('Invalid SPL token accounts.')
      return rows
    }, false, true,
  )
  // Prefer one parsed inventory per program. If it is incomplete, use a coherent
  // binary inventory to recover rows the RPC could not parse. Comparing two
  // otherwise complete live snapshots could discard a legitimate recent balance.
  for (const [index, program] of SOLANA_TOKEN_PROGRAMS.entries()) {
    const parsedAccounts = new Map<string, { mint: string; raw: bigint; decimals: number | null; program: string; scaled: boolean }>()
    let parsedComplete = true
    try {
      const rows = await inventory(program, 'jsonParsed')
      successfulReads++
      for (const row of rows) {
        const { pubkey, account } = object(row)
        const parsed = object(object(object(account).data).parsed)
        const info = object(parsed.info)
        const raw = rawAmount(object(info.tokenAmount).amount, 64)
        const decimals = decimalPlaces(object(info.tokenAmount).decimals) ?? null
        if (!solanaKey(pubkey) || object(account).owner !== program || parsed.type !== 'account' ||
            info.owner !== owner || !solanaKey(info.mint) || raw === undefined) {
          parsedComplete = false
          continue
        }
        const uiAmount = object(info.tokenAmount).uiAmountString
        const scaled = index === 1 && (decimals === null || typeof uiAmount !== 'string' ||
          !/^\d+(?:\.\d+)?$/.test(uiAmount) ||
          uiAmount.replace(/(\.\d*?[1-9])0+$|\.0+$/u, '$1') !== units(raw, decimals))
        const previous = parsedAccounts.get(pubkey)
        if (previous && (previous.mint !== info.mint || previous.raw !== raw ||
            previous.decimals !== decimals || previous.scaled !== scaled)) {
          parsedComplete = false
          continue
        }
        parsedAccounts.set(pubkey, { mint: info.mint, raw, decimals, program, scaled })
      }
    } catch { parsedComplete = false }

    if (parsedComplete) {
      for (const [key, account] of parsedAccounts) accounts.set(key, account)
      continue
    }

    try {
      const rows = await inventory(program, 'base64')
      successfulReads++
      const rawAccounts = new Map<string, { mint: string; raw: bigint; decimals: number | null; program: string; scaled: boolean }>()
      let rawComplete = true
      for (const row of rows) {
        const { pubkey, account } = object(row)
        const data = object(account).data
        if (!solanaKey(pubkey) || object(account).owner !== program || !Array.isArray(data) ||
            data.length !== 2 || data[1] !== 'base64' || typeof data[0] !== 'string' ||
            !/^[A-Za-z0-9+/]{96}$/.test(data[0])) {
          rawComplete = false
          continue
        }
        const bytes = Uint8Array.from(atob(data[0]), ch => ch.charCodeAt(0))
        const mint = bs58.encode(bytes.subarray(0, 32))
        if (bs58.encode(bytes.subarray(32, 64)) !== owner || !solanaKey(mint)) {
          rawComplete = false
          continue
        }
        const raw = new DataView(bytes.buffer).getBigUint64(64, true)
        const parsed = parsedAccounts.get(pubkey)
        const exactParsed = parsed?.mint === mint && parsed.raw === raw
        rawAccounts.set(pubkey, { mint, raw, decimals: exactParsed ? parsed.decimals : null, program,
          scaled: exactParsed ? parsed.scaled : index === 1 })
      }
      // The binary response is one coherent inventory. Preserve parsed decimals
      // only where that row has the same mint and raw amount.
      if (rawComplete) {
        for (const [key, account] of accounts) if (account.program === program) accounts.delete(key)
        for (const [key, account] of rawAccounts) accounts.set(key, account)
      } else {
        // A malformed binary response is not a complete snapshot. Keep the
        // validated parsed rows instead of replacing them with an empty subset.
        partial = true
        for (const [key, account] of parsedAccounts) accounts.set(key, account)
      }
    } catch {
      partial = true
      for (const [key, account] of parsedAccounts) accounts.set(key, account)
    }
  }
  const totals = new Map<string, { raw: bigint; decimals: number | null; count: number; program: string; scaled: boolean }>()
  const invalidMints = new Set<string>()
  for (const account of accounts.values()) {
    if (account.raw === 0n) continue
    const total = totals.get(account.mint) ?? { raw: 0n, decimals: account.decimals, count: 0, program: account.program, scaled: false }
    if ((total.decimals !== null && account.decimals !== null && total.decimals !== account.decimals) || total.program !== account.program) { partial = true; invalidMints.add(account.mint); continue }
    total.decimals ??= account.decimals
    total.raw += account.raw
    total.count++
    total.scaled ||= account.scaled
    totals.set(account.mint, total)
  }
  const holdings: PortfolioToken[] = []
  for (const [contract, total] of totals) {
    if (!invalidMints.has(contract)) holdings.push({ network: 'solana-mainnet', owner, contract, raw: String(total.raw), amount: total.decimals === null ? null : units(total.raw, total.decimals), decimals: total.decimals,
      accounts: total.count, scaledUnits: total.scaled, source: total.program === SOLANA_TOKEN_PROGRAMS[0] ? 'SPL Token' : 'Token-2022', observedAt: Date.now() })
  }
  return { holdings, partial, successfulReads }
}

type SolanaTokenBatch = {
  holdings: PortfolioToken[]
  tokens: SolanaTokenBalance[]
  addresses: number
  checked: number
  failed: number
  fallbackReads: number
  successfulReads: number
  authorizationRequired?: boolean
  nextPages?: Map<string, number>
  partialOwners?: Set<string>
}

export async function readSolanaTokenBalances(
  addressesInput: string[], getToken?: PortfolioGetToken, signal?: AbortSignal, requestedPages?: Map<string, number>,
  previousPartialOwners?: Set<string>,
) {
  return getToken
    ? readSolanaDASBalances(addressesInput, getToken, signal, requestedPages, previousPartialOwners)
    : readSolanaRpcTokenBalances(addressesInput)
}

async function readSolanaDASOwnerPage(
  owner: string, page: number, getToken: PortfolioGetToken, signal?: AbortSignal,
): Promise<{ holdings: PortfolioToken[]; partial: boolean; nextPage?: number }> {
  const value = await readMarketAssets({ network: 'solana', address: owner, page }, getToken, signal)
  if (value.network !== 'solana-mainnet' || value.address !== owner || value.provider !== 'alchemy-das' ||
      value.page !== page || !Number.isSafeInteger(value.total) || !Array.isArray(value.assets) ||
      typeof value.capturedAt !== 'string' || !freshPortfolioObservation(Date.parse(value.capturedAt)))
    throw new Error('Invalid Alchemy Solana asset response.')
  const holdings: PortfolioToken[] = []
  let partial = value.partial === true
  for (const item of value.assets) {
    const row = object(item)
    const raw = rawAmount(row.balanceRaw, 64)
    const decimals = decimalPlaces(row.decimals)
    if (!solanaKey(row.mint) || row.owner !== owner || raw === undefined ||
        !['SPL Token', 'Token-2022'].includes(String(row.source))) {
      partial = true
      continue
    }
    if (raw === 0n) continue
    holdings.push({
      network: 'solana-mainnet', owner, contract: row.mint, raw: String(raw),
      amount: decimals === undefined ? null : units(raw, decimals),
      decimals: decimals ?? null, accounts: 1, source: 'Alchemy DAS', observedAt: Date.parse(value.capturedAt),
      ...(displayText(row.name) ? { name: displayText(row.name) } : {}),
      ...(displayText(row.symbol) ? { symbol: displayText(row.symbol) } : {}),
      ...(tokenImageUrl(row.imageUrl) ? { image: tokenImageUrl(row.imageUrl) } : {}),
    })
  }
  const missingDecimals = holdings.filter(token => token.decimals === null)
  if (missingDecimals.length) {
    const mintMetadata = await readSolanaMintDecimals(missingDecimals.map(token => token.contract))
    for (const token of missingDecimals) {
      const decimals = mintMetadata.decimals.get(token.contract)
      if (decimals !== undefined) {
        token.decimals = decimals
        token.amount = units(BigInt(token.raw), decimals)
      }
    }
    if (missingDecimals.some(token => token.decimals === null)) partial = true
  }
  const nextPage = value.nextPage
  let nextPageNumber: number | undefined
  if (nextPage !== undefined) {
    if (typeof nextPage !== 'number' || !Number.isSafeInteger(nextPage) ||
        nextPage !== page + 1 || nextPage > MAX_SOLANA_ASSET_PAGE) partial = true
    else nextPageNumber = nextPage
  }
  // A malformed token row marks the inventory partial, but does not invalidate
  // a separately validated page cursor. Continue reading later pages.
  return { holdings, partial, nextPage: nextPageNumber }
}

async function readSolanaDASBalances(
  addressesInput: string[], getToken: PortfolioGetToken, signal?: AbortSignal, requestedPages?: Map<string, number>,
  previousPartialOwners = new Set<string>(),
) {
  const addresses = [...new Set(addressesInput.filter(Boolean))]
  const pending = addresses.filter(owner => !requestedPages || requestedPages.has(owner))
  const results = await readOwnerGroups<string, {
    owner: string; holdings: PortfolioToken[]; partial: boolean; nextPage?: number; authorizationRequired?: boolean
  }>(pending, async owner => {
    try {
      const page = await readSolanaDASOwnerPage(owner, requestedPages?.get(owner) ?? 1, getToken, signal)
      return { owner, ...page }
    }
    catch (error) {
      signal?.throwIfAborted()
      return {
        owner,
        holdings: [] as PortfolioToken[],
        partial: true,
        nextPage: undefined,
        authorizationRequired: error instanceof WalletMarketAuthorizationUnavailable,
      }
    }
  })
  const holdings = results.flatMap(result => result.holdings)
  const nextPages = new Map<string, number>()
  for (const result of results) if (result.nextPage !== undefined) nextPages.set(result.owner, result.nextPage)
  const partialOwners = new Set(previousPartialOwners)
  for (const result of results) {
    if (result.partial) partialOwners.add(result.owner)
    else partialOwners.delete(result.owner)
  }
  const totals = new Map<string, { raw: bigint; decimals: number | null; accounts: number; owners: number }>()
  const invalid = new Set<string>()
  for (const token of holdings) {
    const total = totals.get(token.contract) ?? { raw: 0n, decimals: token.decimals, accounts: 0, owners: 0 }
    if (total.decimals !== null && token.decimals !== null && total.decimals !== token.decimals) { invalid.add(token.contract); continue }
    total.decimals ??= token.decimals
    total.raw += BigInt(token.raw)
    total.accounts += token.accounts
    total.owners++
    totals.set(token.contract, total)
  }
  for (const result of results) {
    if (result.holdings.some(token => invalid.has(token.contract))) partialOwners.add(result.owner)
  }
  const tokens: SolanaTokenBalance[] = Array.from(totals, ([mint, total]) => ({
    mint, amount: total.decimals === null ? null : units(total.raw, total.decimals),
    decimals: total.decimals, accounts: total.accounts, owners: total.owners,
  })).filter(token => !invalid.has(token.mint))
  const failed = partialOwners.size
  return {
    holdings: holdings.filter(token => !invalid.has(token.contract)),
    tokens: tokens.sort((a, b) => a.mint.localeCompare(b.mint)),
    addresses: pending.length,
    checked: Math.max(0, pending.length - failed),
    failed,
    fallbackReads: 0,
    successfulReads: results.length - results.filter(result => result.partial).length,
    authorizationRequired: results.some(result => result.authorizationRequired),
    nextPages,
    partialOwners,
  }
}

async function readSolanaRpcTokenBalances(addressesInput: string[]) {
  const addresses = [...new Set(addressesInput.filter(Boolean))]
  const results = await readOwnerGroups(addresses, solanaOwnerTokens)
  const holdings = results.flatMap(result => result.holdings)
  const totals = new Map<string, { raw: bigint; decimals: number | null; accounts: number; owners: number }>()
  const invalid = new Set<string>()
  for (const token of holdings) {
    const total = totals.get(token.contract) ?? { raw: 0n, decimals: token.decimals, accounts: 0, owners: 0 }
    if (total.decimals !== null && token.decimals !== null && total.decimals !== token.decimals) { invalid.add(token.contract); continue }
    total.decimals ??= token.decimals
    total.raw += BigInt(token.raw)
    total.accounts += token.accounts; total.owners++
    totals.set(token.contract, total)
  }
  const tokens: SolanaTokenBalance[] = Array.from(totals, ([mint, t]) => ({ mint, amount: t.decimals === null ? null : units(t.raw, t.decimals), decimals: t.decimals, accounts: t.accounts, owners: t.owners })).filter(t => !invalid.has(t.mint))
  const failed = results.filter(result => result.partial || result.holdings.some(token => invalid.has(token.contract))).length
  return { holdings: holdings.filter(token => !invalid.has(token.contract)), tokens: tokens.sort((a, b) => a.mint.localeCompare(b.mint)), addresses: addresses.length, checked: addresses.length - failed,
    failed, fallbackReads: 0, successfulReads: results.reduce((n, result) => n + result.successfulReads, 0) }
}

async function streamflowContracts(owner: string, signal?: AbortSignal) {
  const url = new URL(STREAMFLOW_API)
  url.searchParams.set('recipient', owner)
  const timeout = AbortSignal.timeout(8_000)
  const boundedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, {
    headers: { accept: 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store', signal: boundedSignal,
  })
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    throw new Error('Streamflow data source unavailable.')
  }
  const servedAt = response.headers.get('date')
  const cacheAge = response.headers.get('age')
  const contentLength = response.headers.get('content-length')
  if ((servedAt && !freshPortfolioObservation(Date.parse(servedAt))) ||
      (cacheAge && (!/^\d+$/.test(cacheAge) || Number(cacheAge) > 300)) ||
      (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_STREAMFLOW_RESPONSE_BYTES))) {
    await response.body?.cancel()
    throw new Error('Stale or oversized Streamflow response.')
  }
  if (!response.body) throw new Error('Streamflow returned an empty response.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_STREAMFLOW_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('Streamflow response exceeded the size limit.')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  const rows: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!Array.isArray(rows)) throw new Error('Invalid Streamflow response.')
  return { rows, partial: rows.length > MAX_STREAMFLOW_CONTRACTS }
}

async function streamflowOwnerTokens(owner: string, signal?: AbortSignal) {
  const inventory = await streamflowContracts(owner, signal)
  const totals = new Map<string, { raw: bigint; ids: string[] }>()
  let partial = inventory.partial
  for (const item of inventory.rows.slice(0, MAX_STREAMFLOW_CONTRACTS)) {
    const row = object(item)
    const amount = rawAmount(row.amount, 64)
    const claimed = rawAmount(row.claimedAmount, 64)
    if (row.chain !== 'SOLANA' || row.programId !== STREAMFLOW_PROGRAM || row.recipient !== owner ||
        !solanaKey(row.address) || !solanaKey(row.mint) || typeof row.isClosed !== 'boolean' ||
        typeof row.isFucked !== 'boolean' || (row.canceledDt !== null && typeof row.canceledDt !== 'string') ||
        amount === undefined || claimed === undefined || claimed > amount) {
      partial = true
      continue
    }
    if (row.isClosed || row.isFucked || row.canceledDt !== null) continue
    const remaining = amount - claimed
    if (remaining === 0n) continue
    const current = totals.get(row.mint) ?? { raw: 0n, ids: [] }
    current.raw += remaining
    current.ids.push(row.address)
    totals.set(row.mint, current)
  }
  const holdings: PortfolioToken[] = [...totals].map(([contract, total]) => ({
    network: 'solana-mainnet', owner, contract, raw: String(total.raw), amount: null, decimals: null,
    accounts: total.ids.length, source: 'Streamflow', observedAt: Date.now(), streamflow: true, streamIds: total.ids,
  }))
  return { holdings, partial }
}

async function readStreamflowBalances(addressesInput: string[], signal?: AbortSignal) {
  const addresses = [...new Set(addressesInput.filter(Boolean))]
  const results = await readOwnerGroups(addresses, async owner => {
    try { return await streamflowOwnerTokens(owner, signal) }
    catch {
      signal?.throwIfAborted()
      return { holdings: [] as PortfolioToken[], partial: true }
    }
  })
  return {
    holdings: results.flatMap(result => result.holdings),
    failed: results.filter(result => result.partial).length,
  }
}

async function readSolanaMintDecimals(mintsInput: string[]) {
  const mints = [...new Set(mintsInput.filter(solanaKey))]
  const decimals = new Map<string, number>()
  let failed = 0
  for (let i = 0; i < mints.length; i += 100) {
    const batch = mints.slice(i, i + 100)
    try {
      const rows = await networkRpc.read('solana', 'getMultipleAccounts', [batch, {
        commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 82 },
      }], result => {
        const values = object(result).value
        if (!Array.isArray(values) || values.length !== batch.length) throw new Error('Invalid Solana mint response.')
        return values
      }, false, true)
      for (const [index, value] of rows.entries()) {
        const account = object(value)
        const data = account.data
        if (value === null) { failed++; continue }
        if (!SOLANA_TOKEN_PROGRAMS.includes(account.owner as typeof SOLANA_TOKEN_PROGRAMS[number]) ||
            !Array.isArray(data) || data.length !== 2 || data[1] !== 'base64' || typeof data[0] !== 'string') {
          failed++
          continue
        }
        try {
          const bytes = Uint8Array.from(atob(data[0]), ch => ch.charCodeAt(0))
          const places = bytes.length === 82 && bytes[45] === 1 ? bytes[44] : undefined
          if (places === undefined) { failed++; continue }
          decimals.set(batch[index], places)
        } catch { failed++ }
      }
    } catch { failed += batch.length }
  }
  return { decimals, failed }
}

function nextIndexPage(cursor: unknown) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(object(cursor))) {
    if (!['id', 'value', 'fiat_value', 'items_count'].includes(key)) throw new Error('Unknown index cursor.')
    if (value === null) continue
    const numeric = key === 'id' || key === 'items_count' ? /^\d+$/ : /^\d+(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i
    if (!(typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))) || String(value).length > 128 || !numeric.test(String(value))) throw new Error('Invalid index cursor.')
    params.set(key, String(value))
  }
  if (!params.has('id')) throw new Error('Incomplete index cursor.')
  params.sort()
  return params.toString()
}

async function indexedHead(signal: AbortSignal) {
  const { items } = object(await publicJson(`${BLOCKSCOUT}/blocks?type=block`, signal))
  const latest = object(Array.isArray(items) && items[0])
  const at = Date.parse(String(latest.timestamp))
  if (latest.is_pending_update === true || typeof latest.height !== 'number' || !Number.isSafeInteger(latest.height) || latest.height <= 0 || !freshPortfolioObservation(at)) throw new Error('Ethereum index head is unavailable or stale.')
  return at
}

type EthereumOwnerIndex = {
  owner: string
  cursor: string | null
  seen: Set<string>
  rows: Map<string, PortfolioToken>
  conflicts: Set<string>
  partial: boolean
  fallback?: PortfolioToken
}

async function advanceEthereumIndex(index: EthereumOwnerIndex, head: number | null, signal: AbortSignal) {
  const { owner, rows, conflicts } = index
  if (index.cursor === null) return
  for (let page = 0; page < MAX_INDEX_PAGES && head !== null; page++) {
    const endpoint = `${BLOCKSCOUT}/addresses/${owner}/tokens?type=ERC-20${index.cursor ? `&${index.cursor}` : ''}`
    let body: Record<string, unknown>
    try { body = object(await publicJson(endpoint, signal)) }
    catch { break } // Retry exactly this page on the next explicit load.
    if (!Array.isArray(body.items) || body.items.length > MAX_PAGE_SIZE) { index.partial = true; index.cursor = null; break }
    for (const item of body.items) {
      const row = object(item), token = object(row.token)
      const contract = typeof token.address_hash === 'string' ? token.address_hash.toLowerCase() : ''
      const raw = rawAmount(row.value, 256), decimals = decimalPlaces(token.decimals) ?? null
      if (token.type !== 'ERC-20' || !ETH_ADDRESS.test(contract) || raw === undefined || (contract === ETH_USDC && decimals !== null && decimals !== 6)) { index.partial = true; continue }
      if (conflicts.has(contract)) continue
      const previous = rows.get(contract)
      if (previous) {
        if (previous.raw !== String(raw) || (previous.decimals !== null && decimals !== null && previous.decimals !== decimals)) {
          conflicts.add(contract); rows.delete(contract); index.partial = true
        } else if (previous.decimals === null && decimals !== null) {
          rows.set(contract, { ...previous, decimals, amount: units(raw, decimals) })
        }
        continue
      }
      rows.set(contract, { network: 'ethereum-mainnet', owner, contract, raw: String(raw), amount: decimals === null ? null : units(raw, decimals),
        decimals, accounts: 1, source: 'Blockscout', observedAt: head, name: displayText(token.name), symbol: displayText(token.symbol),
        scaledUnits: token.ui_multiplier != null && Number(token.ui_multiplier) !== 1 })
    }
    if (body.next_page_params === null) { index.cursor = null; break }
    try {
      const next = nextIndexPage(body.next_page_params)
      if (index.seen.has(next)) throw new Error('Repeated index cursor.')
      index.seen.add(next)
      index.cursor = next
    } catch { index.partial = true; index.cursor = null; break }
  }
  if ((index.cursor !== null || index.partial) && !index.fallback) {
    try {
      const raw = await networkRpc.read('evm', 'eth_call', [{ to: ETH_USDC, data: `0x70a08231${owner.slice(2).padStart(64, '0')}` }, 'latest'], result => {
        if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error('Invalid USDC balance.')
        return BigInt(result)
      })
      index.fallback = { network: 'ethereum-mainnet', owner, contract: ETH_USDC, raw: String(raw), decimals: 6, amount: units(raw, 6), accounts: 1, source: 'Ethereum RPC', observedAt: Date.now() }
    } catch { /* The owner still has incomplete token coverage. */ }
  }
  if (index.cursor === null && index.fallback && (rows.get(ETH_USDC)?.raw ?? '0') !== index.fallback.raw) {
    index.partial = true
  }
}

type EthereumTokenBatch = {
  holdings: PortfolioToken[]; failed: number; fallbackReads: number; indexHead: number | null
  partialOwners?: Set<string>
  loadMore?: () => Promise<EthereumTokenBatch>
}
export async function readEthereumTokenBalances(addresses: string[]) {
  const owners = [...new Set(addresses.filter(Boolean).map(address => address.toLowerCase()))]
  const indexes: EthereumOwnerIndex[] = owners.map(owner => ({
    owner, rows: new Map(), conflicts: new Set(), seen: new Set(),
    cursor: ETH_ADDRESS.test(owner) ? '' : null, partial: !ETH_ADDRESS.test(owner),
  }))
  async function batch(): Promise<EthereumTokenBatch> {
    const pending = indexes.filter(index => index.cursor !== null)
    const head = pending.length ? await indexedHead(AbortSignal.timeout(8_000)).catch(() => null) : null
    await readOwnerGroups(pending, index => advanceEthereumIndex(index, head, AbortSignal.timeout(16_000)))
    const incomplete = indexes.filter(index => index.cursor !== null || index.partial)
    const holdings = indexes.flatMap(index => {
      const rows = new Map(index.rows)
      if (index.fallback && (index.cursor !== null || index.partial)) rows.set(ETH_USDC, index.fallback)
      return [...rows.values()].filter(token => token.raw !== '0')
    })
    let next: Promise<EthereumTokenBatch> | undefined
    return { holdings, failed: incomplete.length, fallbackReads: incomplete.filter(index => index.fallback).length, indexHead: head,
      ...(indexes.some(index => index.cursor !== null) && { loadMore: () => next ??= batch() }) }
  }
  return batch()
}

type EvmAssetCursor = { network: EvmPortfolioNetwork; owner: string; pageKey: string }
async function readAlchemyEvmOwnerPage(
  network: EvmPortfolioNetwork, owner: string, getToken: PortfolioGetToken, signal?: AbortSignal, pageKey?: string,
): Promise<{ holdings: PortfolioToken[]; next?: EvmAssetCursor; partial: boolean }> {
  const config = EVM_BY_NETWORK[network]
  const value = await readMarketAssets({
    chainId: config.chainId, address: owner, ...(pageKey ? { pageKey } : {}),
  }, getToken, signal)
  if (value.chainId !== config.chainId || typeof value.address !== 'string' || value.address.toLowerCase() !== owner || value.provider !== 'alchemy' ||
      typeof value.blockNumber !== 'string' || !/^0x[0-9a-fA-F]{1,16}$/.test(value.blockNumber) ||
      !Array.isArray(value.tokens) || value.tokens.length > 30 || typeof value.capturedAt !== 'string' ||
      !freshPortfolioObservation(Date.parse(value.capturedAt)))
    throw new Error(`Invalid ${config.label} token inventory.`)
  const holdings: PortfolioToken[] = []
  let partial = false
  const seen = new Set<string>()
  for (const entry of value.tokens) {
    const row = object(entry)
    const address = typeof row.address === 'string' && ETH_ADDRESS.test(row.address) ? row.address.toLowerCase() : ''
    const raw = rawAmount(row.balanceRaw, 256)
    const metadata = object(row.metadata)
    const decimals = row.metadataAvailable === false ? undefined : decimalPlaces(metadata.decimals)
    if (config.chainId === 5042 && address === ARC_USDC && raw !== undefined && !seen.has(address)) {
      seen.add(address)
      continue
    }
    if (!address || raw === undefined || seen.has(address) ||
        (row.metadataAvailable !== false && (metadata.chainId !== config.chainId ||
          typeof metadata.address !== 'string' || metadata.address.toLowerCase() !== address ||
          decimals === undefined))) {
      partial = true
      continue
    }
    seen.add(address)
    if (raw === 0n) continue
    const name = displayText(metadata.name)
    const symbol = displayText(metadata.symbol)
    const image = tokenImageUrl(metadata.logo)
    holdings.push({
      network, owner, contract: address, raw: String(raw), amount: decimals === undefined ? null : units(raw, decimals),
      decimals: decimals ?? null, accounts: 1, source: 'Alchemy', observedAt: Date.parse(value.capturedAt),
      ...(name ? { name } : {}), ...(symbol ? { symbol } : {}), ...(image ? { image } : {}),
    })
    if (row.metadataAvailable === false) partial = true
  }
  if (value.nextPageKey !== undefined &&
      (typeof value.nextPageKey !== 'string' || !value.nextPageKey || value.nextPageKey.length > 4096 ||
        /[^\x21-\x7e]/.test(value.nextPageKey))) partial = true
  // Keep a structurally valid Alchemy cursor even when this page contains a
  // token with missing metadata. That token remains marked partial, while the
  // rest of the owner's pages can still contribute their balances.
  const next = typeof value.nextPageKey === 'string' && value.nextPageKey.length > 0
    ? { network, owner, pageKey: value.nextPageKey } : undefined
  return { holdings, next, partial }
}

async function readAlchemyEvmTokenBalances(
  addressesInput: string[], getToken: PortfolioGetToken, signal?: AbortSignal,
  requested?: Map<string, EvmAssetCursor>, previous: PortfolioToken[] = [], previousPartialOwners = new Set<string>(),
): Promise<EthereumTokenBatch> {
  const owners = [...new Set(addressesInput.filter(address => ETH_ADDRESS.test(address)).map(address => address.toLowerCase()))]
  const tasks = requested
    ? [...requested.values()]
    : EVM_NETWORKS.flatMap(({ network }) => owners.map(owner => ({ network, owner, pageKey: '' })))
  const results = await readOwnerGroups(tasks, async task => {
    try {
      const page = await readAlchemyEvmOwnerPage(task.network, task.owner, getToken, signal, task.pageKey || undefined)
      return { task, ...page }
    } catch {
      signal?.throwIfAborted()
      return { task, holdings: [] as PortfolioToken[], partial: true, next: undefined }
    }
  })
  const holdingsByKey = new Map<string, PortfolioToken>()
  for (const token of [...previous, ...results.flatMap(result => result.holdings)])
    holdingsByKey.set(`${token.network}:${token.owner}:${token.contract}`, token)
  const holdings = [...holdingsByKey.values()]
  const nextPages = new Map<string, EvmAssetCursor>()
  for (const result of results) if (result.next) nextPages.set(`${result.next.network}:${result.next.owner}`, result.next)
  const partialOwners = new Set(previousPartialOwners)
  for (const result of results) {
    if (result.partial) partialOwners.add(`${result.task.network}:${result.task.owner}`)
  }
  let next: Promise<EthereumTokenBatch> | undefined
  return {
    holdings,
    failed: partialOwners.size,
    fallbackReads: 0,
    indexHead: null,
    partialOwners,
    ...(nextPages.size ? { loadMore: () => next ??= readAlchemyEvmTokenBalances(owners, getToken, signal, nextPages, holdings, partialOwners) } : {}),
  }
}

export function valuePortfolioToken(token: PortfolioToken, now = Date.now()) {
  const fresh = freshPortfolioObservation(token.observedAt, now)
  const market = token.marketPrice
  const marketPrice = market && market.network === token.network &&
    market.address === token.contract && freshPortfolioObservation(market.observedAt, now) ? market.priceUsd : undefined
  const priceUsd = marketPrice
  const value = fresh && !token.scaledUnits && token.decimals !== null && token.amount !== null && priceUsd != null
    ? Number(token.amount) * priceUsd : null
  const usd = value !== null && Number.isFinite(value) && (value > 0 || token.raw === '0') ? value : null
  return { ...token, fresh, usd }
}

async function enrichSolanaMarketPrices(
  tokens: PortfolioToken[], getToken: PortfolioGetToken | undefined, attempted: WeakSet<PortfolioToken>, signal?: AbortSignal,
) {
  if (!getToken) return 0
  const rowsByMint = new Map<string, PortfolioToken[]>()
  for (const token of tokens) {
    if (token.network !== 'solana-mainnet' || token.decimals === null || attempted.has(token)) continue
    const rows = rowsByMint.get(token.contract) ?? []
    rows.push(token)
    rowsByMint.set(token.contract, rows)
  }
  const entries = [...rowsByMint]
  let unavailable = 0
  for (let offset = 0; offset < entries.length; offset += PRICE_TOKEN_LIMIT) {
    signal?.throwIfAborted()
    const batch = entries.slice(offset, offset + PRICE_TOKEN_LIMIT)
    try {
      const prices = await readContractPrices(
        batch.map(([address, rows]) => ({ network: 'solana' as const, address, decimals: rows[0]?.decimals })),
        signal, getToken,
      )
      for (const [address, rows] of batch) {
        const price = prices.find(item => item.address === address)
        for (const row of rows) {
          attempted.add(row)
          if (!price) continue
          if (!row.name && price.metadata?.name) row.name = price.metadata.name
          if (!row.symbol && price.metadata?.symbol) row.symbol = price.metadata.symbol
          if (!row.image && price.metadata?.imageUrl) row.image = tokenImageUrl(price.metadata.imageUrl)
          if (price.status !== 'single-source' || price.priceUsd === null || price.observedAt === null) continue
          row.marketPrice = {
            network: 'solana-mainnet', address, priceUsd: price.priceUsd,
            observedAt: price.observedAt, provider: 'Jupiter',
          }
        }
        if (price?.status !== 'single-source') unavailable += rows.length
      }
    } catch {
      signal?.throwIfAborted()
      unavailable += batch.reduce((count, [, rows]) => count + rows.length, 0)
      for (const [, rows] of batch) for (const row of rows) attempted.add(row)
    }
  }
  return unavailable
}

async function enrichEvmMarketPrices(
  tokens: PortfolioToken[], getToken: PortfolioGetToken | undefined, attempted: WeakSet<PortfolioToken>, signal?: AbortSignal,
) {
  if (!getToken) return 0
  const groups = new Map<EvmPortfolioNetwork, PortfolioToken[]>()
  for (const token of tokens) {
    if (token.network === 'solana-mainnet' || token.decimals === null || attempted.has(token)) continue
    const rows = groups.get(token.network) ?? []
    rows.push(token)
    groups.set(token.network, rows)
  }
  let failed = 0
  await Promise.all([...groups].map(async ([network, rows]) => {
    const unique = new Map(rows.map(token => [token.contract, token]))
    const entries = [...unique.entries()]
    for (let offset = 0; offset < entries.length; offset += PRICE_TOKEN_LIMIT) {
      const batch = entries.slice(offset, offset + PRICE_TOKEN_LIMIT)
      try {
        const prices = await readMarketPrices(network, batch.map(([address]) => address), getToken, signal)
        for (const [address] of batch) {
          const price = prices.get(address)
          for (const row of rows) {
            if (row.contract !== address) continue
            attempted.add(row)
            if (price) row.marketPrice = price
          }
        }
      } catch {
        signal?.throwIfAborted()
        failed++
        for (const [address] of batch) {
          for (const row of rows) if (row.contract === address) attempted.add(row)
        }
      }
    }
  }))
  return failed
}

export async function readPortfolioTokens(
  solana: string[], ethereum: string[], signal?: AbortSignal, getToken?: PortfolioGetToken,
): Promise<TokenSnapshot> {
  signal?.throwIfAborted()
  const startedAt = Date.now()
  const [spl, streamflow, erc] = await Promise.all([
    readSolanaTokenBalances(solana, getToken, signal), readStreamflowBalances(solana, signal),
    getToken ? readAlchemyEvmTokenBalances(ethereum, getToken, signal) : readEthereumTokenBalances(ethereum),
  ])
  let solanaInventory: SolanaTokenBatch = spl
  const decimalsByOwnerMint = new Map<string, number>()
  for (const token of spl.holdings) {
    if (token.decimals !== null) decimalsByOwnerMint.set(`${token.owner}:${token.contract}`, token.decimals)
  }
  const streamMints = new Set<string>()
  for (const token of streamflow.holdings) {
    const known = decimalsByOwnerMint.get(`${token.owner}:${token.contract}`)
    if (known !== undefined) {
      token.decimals = known
      token.amount = units(BigInt(token.raw), known)
    } else streamMints.add(token.contract)
  }
  let streamMintMetadataFailed = 0
  if (streamMints.size) {
    const mintMetadata = await readSolanaMintDecimals([...streamMints])
    streamMintMetadataFailed = mintMetadata.failed
    for (const token of streamflow.holdings) {
      if (token.decimals !== null) continue
      const places = mintMetadata.decimals.get(token.contract)
      if (places === undefined) continue
      token.decimals = places
      token.amount = units(BigInt(token.raw), places)
    }
  }
  const solanaHoldings = [...spl.holdings, ...streamflow.holdings]
  const attempted = new WeakSet<PortfolioToken>()
  async function snapshot(evm: EthereumTokenBatch): Promise<TokenSnapshot> {
    // Token balances and identity come from Alchemy DAS / RPC. Do not make
    // portfolio completeness depend on DEX, oracle, or NFT marketplace APIs.
    // Jupiter and LI.FI prices are optional valuation data; balances remain visible if pricing is unavailable.
    const [solanaPricingUnavailable, evmPricingFailures] = await Promise.all([
      enrichSolanaMarketPrices(solanaHoldings, getToken, attempted, signal),
      enrichEvmMarketPrices(evm.holdings, getToken, attempted, signal),
    ])
    const notes: string[] = []
    if (solanaInventory.authorizationRequired) notes.push('Sign in to load complete Solana token balances and metadata.')
    else if (solanaInventory.failed) notes.push(`Solana token reads were incomplete for ${solanaInventory.failed} ${solanaInventory.failed === 1 ? 'address' : 'addresses'}.`)
    if (streamflow.failed) notes.push(`Streamflow balances were incomplete for ${streamflow.failed} ${streamflow.failed === 1 ? 'address' : 'addresses'}.`)
    if (streamMintMetadataFailed) notes.push('Some Streamflow token decimals could not be verified on Solana Mainnet.')
    if (solanaPricingUnavailable) notes.push(`Jupiter did not return current prices for ${solanaPricingUnavailable} Solana token${solanaPricingUnavailable === 1 ? '' : 's'}; their balances remain visible.`)
    if (evmPricingFailures) notes.push(`LI.FI prices were unavailable for ${evmPricingFailures} EVM token batch${evmPricingFailures === 1 ? '' : 'es'}.`)
    if (evm.failed) {
      if (getToken) {
        notes.push(`Some EVM token reads or token metadata were incomplete across ${evm.failed} network/account checks.`)
      } else {
        const fallback = evm.fallbackReads
          ? `Circle USDC was checked on-chain for ${evm.fallbackReads} of ${evm.failed}.`
          : 'The USDC fallback was unavailable.'
        notes.push(`Ethereum token indexing was incomplete for ${evm.failed} ${evm.failed === 1 ? 'address' : 'addresses'}. ${fallback}`)
      }
    }
    const label = solanaInventory.nextPages?.size
      ? 'Load more Solana tokens'
      : evm.loadMore ? getToken ? 'Load more EVM tokens' : 'Load more Ethereum tokens'
        : undefined
    let next: Promise<TokenSnapshot> | undefined
    const loadMore = () => {
      signal?.throwIfAborted()
      if (!next) {
        next = Promise.all([
          solanaInventory.nextPages?.size
            ? readSolanaTokenBalances(
              solana, getToken, signal, solanaInventory.nextPages,
              solanaInventory.partialOwners,
            )
            : Promise.resolve(null),
          evm.loadMore ? evm.loadMore() : Promise.resolve(evm),
        ]).then(([solanaPage, nextEvm]) => {
          if (solanaPage) {
            solanaInventory = solanaPage
            const seen = new Set(solanaHoldings.map(token => `${token.owner}:${token.contract}`))
            for (const token of solanaPage.holdings) {
              const key = `${token.owner}:${token.contract}`
              if (!seen.has(key)) { seen.add(key); solanaHoldings.push(token) }
            }
          }
          return snapshot(nextEvm)
        })
      }
      return next
    }
    return {
      tokens: [...solanaHoldings, ...evm.holdings].map(token => ({ ...token })),
      notes,
      observedAt: Math.min(startedAt, erc.indexHead ?? startedAt),
      complete: !solanaInventory.failed && !solanaInventory.nextPages?.size &&
        !streamflow.failed && !streamMintMetadataFailed && !evm.failed && !evm.loadMore,
      ...(label && { loadMoreLabel: label, loadMore }),
    }
  }
  return snapshot(erc)
}
