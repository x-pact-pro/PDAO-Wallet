import bs58 from 'bs58'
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
  amount: string
  decimals: number
  accounts: number
  owners: number
}

export type PortfolioToken = {
  network: PortfolioNetwork
  owner: string
  contract: string
  raw: string
  amount: string
  decimals: number
  accounts: number
  source: 'SPL Token' | 'Token-2022' | 'Blockscout' | 'Ethereum RPC'
  observedAt: number
  name?: string
  symbol?: string
  image?: string
  marketId?: string
  scaledUnits?: boolean
}

export type MarketQuote = { id: string; price: number; observedAt?: number; image?: string }
export type TokenSnapshot = { tokens: PortfolioToken[]; notes: string[]; quotes: MarketQuote[]; observedAt: number }
const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const ETH_ADDRESS = /^0x[0-9a-f]{40}$/i
const BLOCKSCOUT = 'https://eth.blockscout.com/api/v2'
const MARKET_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/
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

async function readNetwork(network: PortfolioNetwork, addressesInput: string[]): Promise<PortfolioBalance | null> {
  const addresses = [...new Set(addressesInput.filter(Boolean).map(address => network === 'ethereum-mainnet' ? address.toLowerCase() : address))]
  if (!addresses.length) return null
  const results = await Promise.allSettled(addresses.map(async address => {
    if (network === 'solana-mainnet') {
      return networkRpc.read('solana', 'getBalance', [address, { commitment: 'confirmed' }], solanaBalanceValue)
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
  const accounts = new Map<string, { mint: string; raw: bigint; decimals: number; program: string; scaled: boolean }>()
  const conflicts = new Set<string>()
  let partial = false
  let successfulReads = 0
  const results = await Promise.allSettled(SOLANA_TOKEN_PROGRAMS.map(programId => networkRpc.read(
    'solana', 'getTokenAccountsByOwner', [owner, { programId }, { commitment: 'confirmed', encoding: 'jsonParsed' }], result => {
      const rows = object(result).value
      if (!Array.isArray(rows)) throw new Error('Invalid SPL token accounts.')
      return rows
    },
  )))
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') { partial = true; continue }
    successfulReads++
    const program = SOLANA_TOKEN_PROGRAMS[index]
    for (const row of result.value) {
      const { pubkey, account } = object(row)
      const parsed = object(object(object(account).data).parsed)
      const info = object(parsed.info)
      const raw = rawAmount(object(info.tokenAmount).amount, 64)
      const decimals = decimalPlaces(object(info.tokenAmount).decimals)
      if (!solanaKey(pubkey) || object(account).owner !== program || parsed.type !== 'account' || info.owner !== owner || !solanaKey(info.mint) || raw === undefined || decimals === undefined) {
        partial = true; continue
      }
      const uiAmount = object(info.tokenAmount).uiAmountString
      const scaled = index === 1 && (typeof uiAmount !== 'string' || !/^\d+(?:\.\d+)?$/.test(uiAmount) || uiAmount.replace(/(\.\d*?[1-9])0+$|\.0+$/u, '$1') !== units(raw, decimals))
      const previous = accounts.get(pubkey)
      if (previous && (previous.mint !== info.mint || previous.raw !== raw || previous.decimals !== decimals || previous.program !== program || previous.scaled !== scaled)) {
        partial = true; conflicts.add(pubkey); continue
      }
      accounts.set(pubkey, { mint: info.mint, raw, decimals, program, scaled })
    }
  }
  const totals = new Map<string, { raw: bigint; decimals: number; count: number; program: string; scaled: boolean }>()
  const invalidMints = new Set<string>()
  for (const [key, account] of accounts) {
    if (conflicts.has(key) || account.raw === 0n) continue
    const total = totals.get(account.mint) ?? { raw: 0n, decimals: account.decimals, count: 0, program: account.program, scaled: false }
    if (total.decimals !== account.decimals || total.program !== account.program) { partial = true; invalidMints.add(account.mint); continue }
    total.raw += account.raw
    total.count++
    total.scaled ||= account.scaled
    totals.set(account.mint, total)
  }
  const holdings: PortfolioToken[] = []
  for (const [contract, total] of totals) {
    if (!invalidMints.has(contract)) holdings.push({ network: 'solana-mainnet', owner, contract, raw: String(total.raw), amount: units(total.raw, total.decimals), decimals: total.decimals,
      accounts: total.count, scaledUnits: total.scaled, source: total.program === SOLANA_TOKEN_PROGRAMS[0] ? 'SPL Token' : 'Token-2022', observedAt: Date.now() })
  }
  return { holdings, partial, successfulReads }
}

export async function readSolanaTokenBalances(addressesInput: string[]) {
  const addresses = [...new Set(addressesInput.filter(Boolean))]
  const results = await Promise.all(addresses.map(solanaOwnerTokens))
  const holdings = results.flatMap(result => result.holdings)
  const totals = new Map<string, { raw: bigint; decimals: number; accounts: number; owners: number }>()
  const invalid = new Set<string>()
  for (const token of holdings) {
    const total = totals.get(token.contract) ?? { raw: 0n, decimals: token.decimals, accounts: 0, owners: 0 }
    if (total.decimals !== token.decimals) { invalid.add(token.contract); continue }
    total.raw += BigInt(token.raw)
    total.accounts += token.accounts; total.owners++
    totals.set(token.contract, total)
  }
  const tokens: SolanaTokenBalance[] = Array.from(totals, ([mint, t]) => ({ mint, amount: units(t.raw, t.decimals), decimals: t.decimals, accounts: t.accounts, owners: t.owners })).filter(t => !invalid.has(t.mint))
  const failed = results.filter(result => result.partial || result.holdings.some(token => invalid.has(token.contract))).length
  return { holdings: holdings.filter(token => !invalid.has(token.contract)), tokens: tokens.sort((a, b) => a.mint.localeCompare(b.mint)), addresses: addresses.length, checked: addresses.length - failed,
    failed, successfulReads: results.reduce((n, result) => n + result.successfulReads, 0) }
}

function nextIndexPage(cursor: unknown) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(object(cursor))) {
    if (!['id', 'value', 'fiat_value', 'items_count'].includes(key)) throw new Error('Unknown index cursor.')
    if (value === null) continue
    if (!(typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))) || !/^\d+(?:\.\d+)?$/.test(String(value)) || String(value).length > 128) throw new Error('Invalid index cursor.')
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

async function ethereumOwnerTokens(owner: string, head: number | null, signal: AbortSignal) {
  const tokens = new Map<string, PortfolioToken>()
  const conflicts = new Set<string>()
  let complete = false
  if (!ETH_ADDRESS.test(owner)) return { tokens: [], complete, fallbackRead: false }
  if (head !== null) {
    const seen = new Set<string>()
    let cursor = ''
    let malformed = false
    try {
      for (let page = 0; page < MAX_INDEX_PAGES; page++) {
        const endpoint = `${BLOCKSCOUT}/addresses/${owner}/tokens?type=ERC-20${cursor ? `&${cursor}` : ''}`
        const body = object(await publicJson(endpoint, signal))
        if (!Array.isArray(body.items) || body.items.length > MAX_PAGE_SIZE) throw new Error('Invalid token page.')
        for (const item of body.items) {
          const row = object(item), token = object(row.token)
          const contract = typeof token.address_hash === 'string' ? token.address_hash.toLowerCase() : ''
          const raw = rawAmount(row.value, 256), decimals = decimalPlaces(token.decimals)
          if (token.type !== 'ERC-20' || !ETH_ADDRESS.test(contract) || raw === undefined || decimals === undefined || (contract === ETH_USDC && decimals !== 6)) { malformed = true; continue }
          const amount = units(raw, decimals)
          const previous = tokens.get(contract)
          if (previous && (previous.amount !== amount || previous.decimals !== decimals)) { conflicts.add(contract); malformed = true; continue }
          tokens.set(contract, { network: 'ethereum-mainnet', owner, contract, raw: String(raw), amount, decimals, accounts: 1, source: 'Blockscout', observedAt: head,
            name: displayText(token.name), symbol: displayText(token.symbol), scaledUnits: token.ui_multiplier != null && Number(token.ui_multiplier) !== 1 })
        }
        if (body.next_page_params === null) { complete = !malformed; break }
        cursor = nextIndexPage(body.next_page_params)
        if (seen.has(cursor)) break
        seen.add(cursor)
      }
    } catch { /* Retain the valid pages and try the on-chain USDC fallback. */ }
  }
  for (const contract of conflicts) tokens.delete(contract)
  let fallbackRead = false
  if (!complete) {
    try {
      const raw = await networkRpc.read('evm', 'eth_call', [{ to: ETH_USDC, data: `0x70a08231${owner.slice(2).padStart(64, '0')}` }, 'latest'], result => {
        if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error('Invalid USDC balance.')
        return BigInt(result)
      })
      fallbackRead = true
      tokens.set(ETH_USDC, { network: 'ethereum-mainnet', owner, contract: ETH_USDC, raw: String(raw), decimals: 6, amount: units(raw, 6), accounts: 1, source: 'Ethereum RPC', observedAt: Date.now() })
    } catch { /* The owner still has incomplete token coverage. */ }
  }
  return { tokens: [...tokens.values()].filter(token => token.amount !== '0'), complete, fallbackRead }
}

export async function readEthereumTokenBalances(addresses: string[]) {
  const owners = [...new Set(addresses.filter(Boolean).map(address => address.toLowerCase()))]
  if (!owners.length) return { holdings: [], failed: 0, fallbackReads: 0, indexHead: null }
  const signal = AbortSignal.timeout(16_000)
  const head = await indexedHead(signal).catch(() => null)
  const results = await Promise.all(owners.map(owner => ethereumOwnerTokens(owner, head, signal)))
  return { holdings: results.flatMap(result => result.tokens), failed: results.filter(result => !result.complete).length, fallbackReads: results.filter(result => result.fallbackRead).length, indexHead: head }
}

async function enrichTokens(tokens: PortfolioToken[], network: 'eth' | 'solana') {
  const byAddress = new Map<string, PortfolioToken[]>()
  for (const token of tokens) {
    const group = byAddress.get(token.contract) ?? []
    group.push(token)
    byAddress.set(token.contract, group)
    if ((token.contract === (network === 'eth' ? ETH_USDC : USDC_MINT)) && token.decimals === 6) {
      token.name = 'USD Coin'; token.symbol = 'USDC'; token.marketId = 'usd-coin'
    }
  }
  const addresses = [...byAddress.keys()].slice(0, METADATA_BATCH * MAX_METADATA_BATCHES)
  const tasks: Promise<void>[] = []
  for (let offset = 0; offset < addresses.length; offset += METADATA_BATCH) {
    const batch = addresses.slice(offset, offset + METADATA_BATCH)
    tasks.push(publicJson(`https://api.geckoterminal.com/api/v2/networks/${network}/tokens/multi/${batch.join(',')}`).then(body => {
      const { data } = object(body)
      if (!Array.isArray(data)) return
      const metadata = new Map<string, Record<string, unknown> | null>()
      for (const item of data) {
        const { type, id, attributes } = object(item)
        const info = object(attributes)
        if (type !== 'token' || typeof info.address !== 'string') continue
        const address = network === 'eth' ? info.address.toLowerCase() : info.address
        if (id !== `${network}_${address}` || !batch.includes(address)) continue
        metadata.set(address, metadata.has(address) ? null : info)
      }
      for (const [address, info] of metadata) {
        if (!info) continue
        for (const token of byAddress.get(address) ?? []) {
          if (decimalPlaces(info.decimals) !== token.decimals) continue
          const pinnedUsdc = token.marketId === 'usd-coin'
          if (!pinnedUsdc) {
            token.name = displayText(info.name) ?? token.name
            token.symbol = displayText(info.symbol) ?? token.symbol
            if (typeof info.coingecko_coin_id === 'string' && info.coingecko_coin_id !== 'usd-coin' && MARKET_ID.test(info.coingecko_coin_id)) token.marketId = info.coingecko_coin_id
          }
          token.image = portfolioLogoUrl(info.image_url)
        }
      }
    }))
  }
  await Promise.allSettled(tasks)
}

export async function readPortfolioTokens(solana: string[], ethereum: string[], currentPrices: readonly MarketQuote[] = []): Promise<TokenSnapshot> {
  const startedAt = Date.now()
  const [spl, erc] = await Promise.all([readSolanaTokenBalances(solana), readEthereumTokenBalances(ethereum)])
  await Promise.all([enrichTokens(spl.holdings, 'solana'), enrichTokens(erc.holdings, 'eth')])
  const notes: string[] = []
  if (spl.failed) notes.push(`Solana token reads were incomplete for ${spl.failed} ${spl.failed === 1 ? 'address' : 'addresses'}.`)
  if (erc.failed) {
    const fallback = erc.fallbackReads
      ? `Circle USDC was checked on-chain for ${erc.fallbackReads} of ${erc.failed}.`
      : 'The USDC fallback was unavailable.'
    notes.push(`Ethereum token indexing was incomplete for ${erc.failed} ${erc.failed === 1 ? 'address' : 'addresses'}. ${fallback}`)
  }
  const tokens = [...spl.holdings, ...erc.holdings]
  const ids = new Set(tokens.flatMap(token => token.marketId ? [token.marketId] : []))
  for (const market of currentPrices) if (portfolioAssetUsd('1', market) !== null) ids.delete(market.id)
  const missing = [...ids].slice(0, 100)
  const quotes: MarketQuote[] = []
  if (missing.length) {
    const endpoint = new URL('https://api.coingecko.com/api/v3/coins/markets')
    endpoint.search = new URLSearchParams({ vs_currency: 'usd', ids: missing.join(','), per_page: '100', sparkline: 'false' }).toString()
    try {
      const rows = await publicJson(endpoint)
      if (Array.isArray(rows)) for (const row of rows) {
        const { id, current_price: price, last_updated, image } = object(row)
        if (typeof id !== 'string' || !missing.includes(id) || typeof price !== 'number') continue
        const quote = { id, price, observedAt: Date.parse(String(last_updated)), image: portfolioLogoUrl(image) }
        if (portfolioAssetUsd('1', quote) !== null) quotes.push(quote)
      }
    } catch { /* An unpriced holding still has a measured quantity. */ }
  }
  return { tokens, notes, quotes, observedAt: Math.min(startedAt, erc.indexHead ?? startedAt) }
}
