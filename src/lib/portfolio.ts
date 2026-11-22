import bs58 from 'bs58'
import { effectiveContractPrice, readContractPrices, type ContractPrice, type ContractPriceAsset } from './contractPrices'
import { USDC_MINT } from './jupiterOrder'
import { createNativeRpc, solanaBalanceValue } from './nativeSend'

export type PortfolioNetwork = 'solana-mainnet' | 'ethereum-mainnet'
export type PortfolioBalance = {
  network: PortfolioNetwork
  symbol: 'SOL' | 'ETH'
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
  source: 'SPL Token' | 'Token-2022' | 'Blockscout' | 'Ethereum RPC'
  observedAt: number
  name?: string
  symbol?: string
  image?: string
  contractPrice?: ContractPrice
  scaledUnits?: boolean
}

export type MarketQuote = { id: string; price: number; observedAt?: number; image?: string }
export type TokenSnapshot = {
  tokens: PortfolioToken[]; notes: string[]; observedAt: number
  loadMore?: () => Promise<TokenSnapshot>
  loadMoreLabel?: 'Load more Ethereum tokens' | 'Load more token details'
}
const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const ETH_ADDRESS = /^0x[0-9a-f]{40}$/i
const BLOCKSCOUT = 'https://eth.blockscout.com/api/v2'
const MAX_INDEX_PAGES = 4
const MAX_PAGE_SIZE = 50
const METADATA_BATCH = 30
const MAX_METADATA_BATCHES = 3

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

export function portfolioLogoUrl(value: unknown) {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return ['https://coin-images.coingecko.com', 'https://assets.coingecko.com', 'https://assets.geckoterminal.com'].includes(url.origin) && !url.username && !url.password ? url.href : undefined
  } catch { return undefined }
}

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

const alchemySolanaRpc = window.PDAO_CONFIG.alchemy.ethereumRpc.replace(
  'eth-mainnet.g.alchemy.com',
  'solana-mainnet.g.alchemy.com',
)

const RPCS: Record<PortfolioNetwork, readonly string[]> = {
  'solana-mainnet': [alchemySolanaRpc, 'https://api.mainnet.solana.com', 'https://solana-rpc.publicnode.com'],
  'ethereum-mainnet': [window.PDAO_CONFIG.alchemy.ethereumRpc, 'https://cloudflare-eth.com', 'https://ethereum-rpc.publicnode.com'],
}

const networkRpc = createNativeRpc({ solana: RPCS['solana-mainnet'], evm: RPCS['ethereum-mainnet'] }, (url, options) => fetch(url, options))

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

async function readNetwork(network: PortfolioNetwork, addressesInput: string[]): Promise<PortfolioBalance | null> {
  const addresses = [...new Set(addressesInput.filter(Boolean).map(address => network === 'ethereum-mainnet' ? address.toLowerCase() : address))]
  if (!addresses.length) return null
  const results = await Promise.allSettled(addresses.map(async address => {
    if (network === 'solana-mainnet') {
      return networkRpc.read('solana', 'getBalance', [address, { commitment: 'confirmed' }], solanaBalanceValue, false, true)
    }
    return networkRpc.read('evm', 'eth_getBalance', [address, 'latest'], result => {
      if (typeof result !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(result)) throw new Error('Invalid wei balance.')
      return BigInt(result)
    })
  }))
  const successful = results.filter((result): result is PromiseFulfilledResult<bigint> => result.status === 'fulfilled')
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  const rawTotal = successful.reduce((sum, result) => sum + result.value, 0n)
  const message = failures[0]?.reason instanceof Error ? failures[0].reason.message : 'A network request failed.'
  return {
    network,
    symbol: network === 'solana-mainnet' ? 'SOL' : 'ETH',
    amount: successful.length ? units(rawTotal, network === 'solana-mainnet' ? 9 : 18) : null,
    addresses: addresses.length,
    checked: successful.length,
    observedAt: new Date().toISOString(),
    ...(failures.length ? { error: successful.length ? `${failures.length} of ${addresses.length} addresses could not be read.` : message } : {}),
  }
}

export async function readPortfolioBalances(input: { solana: string[]; ethereum: string[] }): Promise<PortfolioBalance[]> {
  const results = await Promise.all([
    readNetwork('solana-mainnet', input.solana),
    readNetwork('ethereum-mainnet', input.ethereum),
  ])
  return results.filter((result): result is PortfolioBalance => result !== null)
}

async function solanaOwnerTokens(owner: string) {
  const accounts = new Map<string, { mint: string; raw: bigint; decimals: number | null; program: string; scaled: boolean }>()
  const conflicts = new Set<string>()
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
  // jsonParsed can omit accounts whose mint cannot be decoded. Inventory both programs
  // independently using the shared 72-byte mint/owner/amount account prefix.
  const programs = await Promise.all(SOLANA_TOKEN_PROGRAMS.map(id => Promise.allSettled([inventory(id, 'jsonParsed'), inventory(id, 'base64')])))
  for (const [index, [result, rawResult]] of programs.entries()) {
    const program = SOLANA_TOKEN_PROGRAMS[index]
    if (result.status === 'fulfilled' || rawResult.status === 'fulfilled') successfulReads++
    if (result.status === 'rejected' || rawResult.status === 'rejected') partial = true
    for (const row of result.status === 'fulfilled' ? result.value : []) {
      const { pubkey, account } = object(row)
      const parsed = object(object(object(account).data).parsed)
      const info = object(parsed.info)
      const raw = rawAmount(object(info.tokenAmount).amount, 64)
      const decimals = decimalPlaces(object(info.tokenAmount).decimals) ?? null
      if (!solanaKey(pubkey) || object(account).owner !== program || parsed.type !== 'account' || info.owner !== owner || !solanaKey(info.mint) || raw === undefined) {
        partial = true; continue
      }
      const uiAmount = object(info.tokenAmount).uiAmountString
      const scaled = index === 1 && (decimals === null || typeof uiAmount !== 'string' || !/^\d+(?:\.\d+)?$/.test(uiAmount) || uiAmount.replace(/(\.\d*?[1-9])0+$|\.0+$/u, '$1') !== units(raw, decimals))
      const previous = accounts.get(pubkey)
      if (previous && (previous.mint !== info.mint || previous.raw !== raw || previous.decimals !== decimals || previous.program !== program || previous.scaled !== scaled)) {
        partial = true; conflicts.add(pubkey); continue
      }
      accounts.set(pubkey, { mint: info.mint, raw, decimals, program, scaled })
    }
    if (rawResult.status === 'fulfilled') {
      const found = new Set<string>()
      let inventoryValid = true
      for (const row of rawResult.value) {
        const { pubkey, account } = object(row)
        const data = object(account).data
        if (!solanaKey(pubkey) || object(account).owner !== program || !Array.isArray(data) || data.length !== 2 ||
            data[1] !== 'base64' || typeof data[0] !== 'string' || !/^[A-Za-z0-9+/]{96}$/.test(data[0])) { partial = true; inventoryValid = false; continue }
        const bytes = Uint8Array.from(atob(data[0]), ch => ch.charCodeAt(0))
        if (bs58.encode(bytes.subarray(32, 64)) !== owner) { partial = true; inventoryValid = false; continue }
        found.add(pubkey)
        const mint = bs58.encode(bytes.subarray(0, 32)), raw = new DataView(bytes.buffer).getBigUint64(64, true)
        const parsed = accounts.get(pubkey)
        if (parsed && (parsed.mint !== mint || parsed.raw !== raw || parsed.program !== program)) { partial = true; conflicts.add(pubkey); continue }
        if (!parsed) accounts.set(pubkey, { mint, raw, decimals: null, program, scaled: index === 1 })
      }
      // These two observations are separate RPC reads. Changed or disappeared rows
      // cannot be represented as a consistent holding until the next refresh.
      for (const [key, account] of accounts) {
        if (inventoryValid && account.program === program && !found.has(key)) { partial = true; conflicts.add(key) }
      }
    }
  }
  const totals = new Map<string, { raw: bigint; decimals: number | null; count: number; program: string; scaled: boolean }>()
  const invalidMints = new Set<string>()
  for (const [key, account] of accounts) {
    if (conflicts.has(key) || account.raw === 0n) continue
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

export async function readSolanaTokenBalances(addressesInput: string[]) {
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
    failed, successfulReads: results.reduce((n, result) => n + result.successfulReads, 0) }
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

export function valuePortfolioToken(token: PortfolioToken, now = Date.now()) {
  const fresh = freshPortfolioObservation(token.observedAt, now)
  const expectedNetwork = token.network === 'ethereum-mainnet' ? 'ethereum' : 'solana'
  const bound = token.contractPrice
  const quote = bound && bound.address === token.contract && bound.network === expectedNetwork &&
    (token.decimals === null || bound.decimals === token.decimals) ? effectiveContractPrice(bound, now) : undefined
  const value = fresh && !token.scaledUnits && token.decimals !== null && token.amount !== null && quote?.priceUsd != null
    ? Number(token.amount) * quote.priceUsd : null
  const usd = value !== null && Number.isFinite(value) && (value > 0 || token.raw === '0') ? value : null
  return { ...token, fresh, quote, usd }
}

async function enrichTokens(tokens: PortfolioToken[], network: ContractPriceAsset['network'], attempted: WeakSet<PortfolioToken>, signal?: AbortSignal) {
  const groups = new Map<string, PortfolioToken[]>()
  for (const token of tokens) {
    if (attempted.has(token)) continue
    const key = `${token.contract}:${token.decimals}`
    const rows = groups.get(key) ?? []
    rows.push(token)
    groups.set(key, rows)
  }
  const pending = [...groups.values()].slice(0, METADATA_BATCH * MAX_METADATA_BATCHES)
  const results = await readContractPrices(pending.map(([token]) => ({ network, address: token.contract, decimals: token.decimals })), signal)
  for (const [i, rows] of pending.entries()) {
    const quote = results[i]
    for (const token of rows) {
      attempted.add(token)
      token.contractPrice = quote
      if (token.decimals === null || quote.decimals !== token.decimals) continue
      if (token.contract === (network === 'ethereum' ? ETH_USDC : USDC_MINT) && token.decimals === 6) {
        token.name = 'USD Coin'; token.symbol = 'USDC'
      } else {
        token.name = quote.metadata?.name ?? token.name
        token.symbol = quote.metadata?.symbol ?? token.symbol
      }
      token.image = portfolioLogoUrl(quote.metadata?.imageUrl)
    }
  }
  return pending.length < groups.size
}

export async function readPortfolioTokens(solana: string[], ethereum: string[], signal?: AbortSignal): Promise<TokenSnapshot> {
  signal?.throwIfAborted()
  const startedAt = Date.now()
  const [spl, erc] = await Promise.all([readSolanaTokenBalances(solana), readEthereumTokenBalances(ethereum)])
  const attempted = new WeakSet<PortfolioToken>()
  async function snapshot(eth: EthereumTokenBatch): Promise<TokenSnapshot> {
    const details = await Promise.all([enrichTokens(spl.holdings, 'solana', attempted, signal), enrichTokens(eth.holdings, 'ethereum', attempted, signal)])
    const notes: string[] = []
    if (spl.failed) notes.push(`Solana token reads were incomplete for ${spl.failed} ${spl.failed === 1 ? 'address' : 'addresses'}.`)
    if (eth.failed) {
      const fallback = eth.fallbackReads
        ? `Circle USDC was checked on-chain for ${eth.fallbackReads} of ${eth.failed}.`
        : 'The USDC fallback was unavailable.'
      notes.push(`Ethereum token indexing was incomplete for ${eth.failed} ${eth.failed === 1 ? 'address' : 'addresses'}. ${fallback}`)
    }
    const label = eth.loadMore ? 'Load more Ethereum tokens' : details.includes(true) ? 'Load more token details' : undefined
    let next: Promise<TokenSnapshot> | undefined
    const loadMore = () => {
      signal?.throwIfAborted()
      if (!next) next = (eth.loadMore ? eth.loadMore() : Promise.resolve(eth)).then(snapshot)
      return next
    }
    return {
      tokens: [...spl.holdings, ...eth.holdings].map(token => ({ ...token })), notes, observedAt: Math.min(startedAt, erc.indexHead ?? startedAt),
      ...(label && { loadMoreLabel: label, loadMore }),
    }
  }
  return snapshot(erc)
}
