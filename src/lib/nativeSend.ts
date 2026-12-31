import { Connection, PACKET_DATA_SIZE, PublicKey, SystemProgram, Transaction, type Blockhash } from '@solana/web3.js'
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from '@solana/wallet-standard-features'
import { ed25519 } from '@noble/curves/ed25519'
import bs58 from 'bs58'
import { Transaction as EthereumTransaction, formatUnits, getAddress } from 'ethers'
import type { ConnectedExternalWallet } from './externalWallets'
import {
  evmFeeRpcFields, maxEvmFeePerGas, reviewEvmFees, type EvmFeeReview,
} from './evmFees'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { hasChromeAskAccess, isChromeAskPage } from '../platform/chromeAskPermission'
import { solanaMainnetRpcUrl } from './solanaMainnet'

export type EvmNetwork = 'ethereum' | 'base' | 'arbitrum' | 'robinhood' | 'arc'
export type NativeChain = 'solana' | 'evm'
export type NativeNetwork = 'solana' | EvmNetwork
export type NativeSendDraft = Readonly<{ network: NativeNetwork; to: string; amount: string }>
type Decoder<T> = (result: unknown) => T
export type NativeRpc = ReturnType<typeof createNativeRpc>
export type WalletRpcTokenGetter = (options: { authorizationParams: { audience: string } }) => Promise<string | undefined>
const maxU64 = (1n << 64n) - 1n
const maxWord = (1n << 256n) - 1n
const confirmed = { commitment: 'confirmed' }
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const evmChainIds: Record<EvmNetwork, string> = { ethereum: '0x1', base: '0x2105', arbitrum: '0xa4b1', robinhood: '0x1237', arc: '0x13b2' }
export const ARC_USDC_ADDRESS = '0x3600000000000000000000000000000000000000'
const ARC_USDC_SYSTEM_EMITTER = '0xfffffffffffffffffffffffffffffffffffffffe'
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const evmNetworkLabels: Record<EvmNetwork, string> = {
  ethereum: 'Ethereum Mainnet', base: 'Base Mainnet', arbitrum: 'Arbitrum One',
  robinhood: 'Robinhood Chain', arc: 'Arc Mainnet',
}

function evmNetwork(value: unknown): EvmNetwork {
  if (value === 'ethereum' || value === 'base' || value === 'arbitrum' || value === 'robinhood' || value === 'arc') return value
  throw new Error('Choose a supported EVM network.')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unexpected network response.')
  return value as Record<string, unknown>
}

// Preserve the original decimal token before JSON.parse rounds it to a Number.
function parseRpcResponse(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    if (!context?.source) return Number.isSafeInteger(value) ? value : Number.NaN
    if (!/^(?:0|-?[1-9]\d{0,19})$/.test(context.source)) return Number.NaN
    return Number.isSafeInteger(value) ? value : BigInt(context.source)
  })
}

function u64(value: unknown): bigint {
  const exact = typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value
  if (typeof exact !== 'bigint' || exact < 0n || exact > maxU64) throw new Error('Invalid or inexact Solana RPC integer.')
  return exact
}

export function solanaBalanceValue(result: unknown): bigint {
  return u64(contextValue(result))
}

function height(value: unknown): number {
  const exact = u64(value)
  if (exact > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Solana block height.')
  return Number(exact)
}

function contextValue(result: unknown): unknown {
  const envelope = object(result)
  height(object(envelope.context).slot)
  if (!Object.hasOwn(envelope, 'value')) throw new Error('Missing Solana RPC result value.')
  return envelope.value
}

function quantity(value: unknown, max = maxWord): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) || value.length > 66) throw new Error('Invalid Ethereum RPC quantity.')
  const exact = BigInt(value)
  if (exact > max) throw new Error('Ethereum RPC quantity is out of range.')
  return exact
}

function address(chain: NativeChain, value: string): string {
  if (chain === 'solana') {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) && new PublicKey(value).toBase58() === value) return value
    throw new Error('Enter a valid Solana address.')
  }
  if (!/^0x[\da-f]{40}$/i.test(value)) throw new Error('Enter a valid Ethereum address.')
  return getAddress(value)
}

function nativeReference(chain: NativeChain, value: unknown): string {
  const pattern = chain === 'solana' ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : /^0x[\da-f]{64}$/i
  if (typeof value !== 'string' || !pattern.test(value) || (chain === 'solana' && bs58.decode(value).length !== 64)) {
    throw new Error('The transaction reference is invalid.')
  }
  return chain === 'solana' ? value : value.toLowerCase()
}

function requireEvmNetwork(value: unknown, network: EvmNetwork): void {
  if (quantity(value) !== BigInt(evmChainIds[network])) {
    const symbol = network === 'arc' ? 'USDC' : 'ETH'
    throw new Error(`Switch the connected wallet to ${evmNetworkLabels[network]} before sending ${symbol}.`)
  }
}

export async function checkNativeWallet(wallet: ConnectedExternalWallet | undefined, expectedAddress: string, network: EvmNetwork = 'ethereum') {
  if (wallet?.chain === 'evm') {
    requireEvmNetwork(wallet.chainId, network)
    const [accounts, chain] = await Promise.all([
      wallet.provider.request({ method: 'eth_accounts' }), wallet.provider.request({ method: 'eth_chainId' }),
    ])
    requireEvmNetwork(chain, network)
    if (!Array.isArray(accounts) || typeof accounts[0] !== 'string' || accounts[0].toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new Error('The connected Ethereum account changed. Select the wallet and review again.')
    }
  }
  if (wallet?.chain === 'solana' && ((wallet.solanaChain ?? 'solana:mainnet') !== 'solana:mainnet' || !wallet.wallet.chains.includes('solana:mainnet')
    || wallet.account.address !== expectedAddress || !wallet.account.chains.includes('solana:mainnet')
    || !wallet.wallet.accounts.some(current => current.address === expectedAddress && current.chains.includes('solana:mainnet')))) {
    throw new Error('The connected wallet no longer authorizes this Solana account on Mainnet.')
  }
}

export function supportsNativeSend(wallet: ConnectedExternalWallet) {
  if (wallet.chain === 'evm') return true
  const feature = wallet.wallet.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction] | undefined
  return (wallet.solanaChain ?? 'solana:mainnet') === 'solana:mainnet' && wallet.wallet.chains.includes('solana:mainnet')
    && wallet.account.chains.includes('solana:mainnet') && wallet.account.features?.includes(SolanaSignTransaction)
    && typeof feature?.signTransaction === 'function' && feature.supportedTransactionVersions?.includes('legacy')
}

function decodeBlockhashValidity(result: unknown) {
  const value = contextValue(result)
  if (typeof value !== 'boolean') throw new Error('Invalid Solana blockhash status.')
  return value
}

class SolanaPreflightRejected extends Error {}

export function createNativeRpc(endpoints: Record<NativeChain, readonly string[]> & {
  evmByNetwork?: Partial<Record<EvmNetwork, readonly string[]>>
}, request: typeof fetch = fetch) {
  function endpointList(chain: NativeChain, network: EvmNetwork = 'ethereum') {
    if (chain === 'solana') return endpoints.solana
    return endpoints.evmByNetwork?.[network] ?? (network === 'ethereum' ? endpoints.evm : [])
  }

  async function call(endpoint: string, method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(12_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await request(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: requestSignal,
    })
    if (!response.ok) throw new Error(`Network RPC returned HTTP ${response.status}.`)
    const body = object(parseRpcResponse(await response.text()))
    if (body.jsonrpc !== '2.0' || body.id !== 1) throw new Error('Invalid network RPC response.')
    if (method === 'sendTransaction' && body.error && !Object.hasOwn(body, 'result')) {
      const error = object(body.error)
      if (error.code === -32002 && error.data) {
        const simulation = object(error.data)
        if (simulation.err && simulation.err !== 'AlreadyProcessed') {
          throw new SolanaPreflightRejected('Solana preflight rejected the transfer before broadcast. Review the transfer again.')
        }
      }
    }
    if (body.error || !Object.hasOwn(body, 'result')) {
      throw new Error(`Network RPC could not complete ${method}.`)
    }
    return body.result
  }

  async function requireSolanaMainnet(endpoint: string, signal?: AbortSignal) {
    if (await call(endpoint, 'getGenesisHash', [], signal) !== SOLANA_MAINNET_GENESIS_HASH) {
      throw new Error('The Solana RPC is not on Mainnet.')
    }
  }

  async function read<T>(chain: NativeChain, method: string, params: unknown[], decode: Decoder<T>, tryOtherNodesOnNull = false, checkSolana = false, network: EvmNetwork = 'ethereum', signal?: AbortSignal): Promise<T> {
    let failure: unknown = new Error('Network RPC unavailable.')
    let missing: { result: T } | undefined
    for (const endpoint of endpointList(chain, network)) {
      try {
        signal?.throwIfAborted()
        if (chain === 'evm') requireEvmNetwork(await call(endpoint, 'eth_chainId', [], signal), network)
        else if (checkSolana) await requireSolanaMainnet(endpoint, signal)
        const result = decode(await call(endpoint, method, params, signal))
        if (!tryOtherNodesOnNull || result !== null) return result
        missing = { result }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        failure = error
      }
    }
    if (missing) return missing.result
    throw failure
  }

  // Fail over when choosing an endpoint, before submitting anything.
  // The returned closure makes exactly one submission attempt.
  async function broadcaster(review: NativeReview) {
    const network: EvmNetwork = review.chain === 'evm' ? evmNetwork(intentNetwork(review.intent)) : 'ethereum'
    for (const endpoint of endpointList(review.chain, network)) {
      try {
        if (review.chain === 'evm') requireEvmNetwork(await call(endpoint, 'eth_chainId', []), network)
        else {
          await requireSolanaMainnet(endpoint)
          if (!decodeBlockhashValidity(await call(endpoint, 'isBlockhashValid', [review.blockhash, confirmed]))) continue
        }
      } catch { continue }
      return async (wire: string) => nativeReference(review.chain, review.chain === 'solana'
        ? await call(endpoint, 'sendTransaction', [wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 2 }])
        : await call(endpoint, 'eth_sendRawTransaction', [wire]))
    }
    throw new Error('No mainnet RPC is available for submission.')
  }

  /** Select one verified EVM Mainnet endpoint before sending; never fail over after submission. */
  async function broadcastEvmRawTransaction(network: EvmNetwork, wire: string): Promise<string> {
    const endpointsForNetwork = endpointList('evm', network)
    for (const endpoint of endpointsForNetwork) {
      try {
        if (quantity(await call(endpoint, 'eth_chainId', [])) !== BigInt(evmChainIds[network])) continue
      } catch { continue }
      const result = await call(endpoint, 'eth_sendRawTransaction', [wire])
      return nativeReference('evm', result)
    }
    throw new Error('No supported EVM Mainnet RPC is available for this request.')
  }

  function readSolanaTransfer<T>(method: string, params: unknown[], decode: Decoder<T>, tryOtherNodesOnNull = false) {
    return read('solana', method, params, decode, tryOtherNodesOnNull, true)
  }
  return { read, readSolanaTransfer, broadcaster, broadcastEvmRawTransaction }
}

/** Prefer the server-held Alchemy credential when a Wallet API session is available.
 *  The public nodes remain a read/send fallback for signed-out users; no provider key is sent to the browser.
 */
export function createAlchemyFirstNativeRpc(getToken: WalletRpcTokenGetter, request: typeof fetch = fetch): NativeRpc & { solanaConnection(): Connection } {
  const routedRequest: typeof fetch = async (input, init) => {
    const endpoint = String(input)
    if (!endpoint.startsWith('pdao-alchemy://')) return request(input, init)

    const route = new URL(endpoint)
    const isSolana = route.hostname === 'solana' && route.pathname === '/mainnet'
    const chainId = route.hostname === 'evm' ? Number(route.pathname.slice(1)) : 0
    if (!isSolana && ![1, 8453, 42161, 4663, 5042].includes(chainId)) throw new Error('Alchemy network route is invalid.')
    const config = globalThis.window?.PDAO_CONFIG?.walletApi
    if (config?.origin !== BILLING_API_ORIGIN ||
        (isSolana ? config.jupiterTradeRpc !== true : config.alchemyEvmTradeRpc !== true)) {
      throw new Error('The Alchemy Wallet API is not available in this release.')
    }

    const signal = init?.signal ?? AbortSignal.timeout(15_000)
    if (isChromeAskPage() && !await abortable(hasChromeAskAccess(), signal)) {
      throw new Error('Allow Wallet API access from the banner at the top of this extension, then try again.')
    }
    let token: string | undefined
    try { token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), signal) }
    catch { signal.throwIfAborted(); throw new Error('Sign in to use the protected Alchemy network route.') }
    if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error('Sign in to use the protected Alchemy network route.')

    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${token}`)
    headers.set('Accept', 'application/json')
    if (!isSolana) headers.set('x-pdao-chain-id', String(chainId))
    const path = isSolana ? '/v1/trade/solana-rpc' : '/v1/trade/evm-rpc'
    return request(`${BILLING_API_ORIGIN}${path}`, {
      ...init, headers, signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
  }

  const evmFallbacks = {
    ethereum: [globalThis.window?.PDAO_CONFIG?.publicRpc.ethereumRpc ?? 'https://ethereum-rpc.publicnode.com', 'https://ethereum-rpc.publicnode.com'],
    base: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
    arbitrum: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
    robinhood: [globalThis.window?.PDAO_CONFIG?.publicRpc.robinhoodRpc ?? 'https://rpc.mainnet.chain.robinhood.com', 'https://rpc.mainnet.chain.robinhood.com'],
    arc: [globalThis.window?.PDAO_CONFIG?.publicRpc.arcRpc ?? 'https://rpc.mainnet.arc.io'],
  } as const
  const nativeRpc = createNativeRpc({
    solana: ['pdao-alchemy://solana/mainnet', 'https://api.mainnet.solana.com', 'https://solana-rpc.publicnode.com'],
    evm: ['pdao-alchemy://evm/1', ...evmFallbacks.ethereum],
    evmByNetwork: {
      ethereum: ['pdao-alchemy://evm/1', ...evmFallbacks.ethereum],
      base: ['pdao-alchemy://evm/8453', ...evmFallbacks.base],
      arbitrum: ['pdao-alchemy://evm/42161', ...evmFallbacks.arbitrum],
      robinhood: ['pdao-alchemy://evm/4663', ...evmFallbacks.robinhood],
      arc: ['pdao-alchemy://evm/5042', ...evmFallbacks.arc],
    },
  }, routedRequest)
  return {
    ...nativeRpc,
    /** A Solana Connection that tries the authenticated Alchemy route first, then the configured public fallbacks. */
    solanaConnection(): Connection {
      return new Connection(solanaMainnetRpcUrl, {
        commitment: 'confirmed',
        disableRetryOnRateLimit: true,
        fetch: async (input, init) => {
          try {
            const response = await routedRequest('pdao-alchemy://solana/mainnet', init)
            if (!response.ok) throw new Error('The Alchemy route is unavailable.')
            const body: unknown = await response.clone().json()
            if (!body || typeof body !== 'object' || Array.isArray(body) || Object.hasOwn(body, 'error')) {
              throw new Error('The Alchemy route returned an RPC error.')
            }
            return response
          } catch {
            return request(input, init)
          }
        },
      })
    },
  }
}

export type NativeIntent = Readonly<{ accountId: string; chain: NativeChain; network?: NativeNetwork; from: string; to: string; units: bigint; data?: string }>
export type NativeReview =
  | Readonly<{ chain: 'solana'; intent: NativeIntent; feeUnits: bigint; blockhash: string; lastValidBlockHeight: number; preparedBase64: string }>
  | Readonly<{ chain: 'evm'; intent: NativeIntent; feeUnits: bigint; gas: bigint; fee: EvmFeeReview; nonce: number }>
export type ExternalEvmRead = (method: string, params: unknown[]) => Promise<unknown>

function intentNetwork(intent: NativeIntent): NativeNetwork {
  return intent.network ?? (intent.chain === 'solana' ? 'solana' : 'ethereum')
}

function nativeUnits(chain: NativeChain, input: string, allowZero = false): bigint {
  const decimals = chain === 'solana' ? 9 : 18
  const [whole, fraction = ''] = input.split('.')
  const max = chain === 'solana' ? maxU64 : maxWord
  if (whole.length > max.toString().length || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(input)) throw new Error('Enter a valid positive amount.')
  if (fraction.length > decimals) throw new Error(`Use no more than ${decimals} decimal places.`)
  const units = BigInt(whole + fraction.padEnd(decimals, '0'))
  if ((!allowZero && units === 0n) || units > max) throw new Error('Enter a positive amount within the network limit.')
  return units
}

export function parseNativeSendDraft(hash: string): NativeSendDraft | null {
  if (!hash.startsWith('#wallet?') || hash.length > 512) return null
  const query = hash.slice('#wallet?'.length)
  if (query.split('&').length !== 3) return null
  const fields = new URLSearchParams(query)
  const network = fields.get('network')
  const recipient = fields.get('to')
  const amount = fields.get('amount')
  if ((network !== 'solana' && network !== 'ethereum' && network !== 'base' && network !== 'arbitrum' &&
      network !== 'robinhood' && network !== 'arc') || !recipient || !amount || amount !== amount.trim()) return null
  const chain = network === 'solana' ? 'solana' : 'evm'
  try {
    nativeUnits(chain, amount)
    return Object.freeze({ network, to: address(chain, recipient), amount })
  } catch { return null }
}

export function nativeIntent(accountId: string, chain: NativeChain, from: string, recipient: string, input: string, network?: EvmNetwork, data?: string): NativeIntent {
  if (chain === 'solana' && network !== undefined) throw new Error('Choose a Solana network for this transfer.')
  if (chain === 'solana' && data !== undefined) throw new Error('Solana transfer data is not supported here.')
  if (data !== undefined && (typeof data !== 'string' || data.length > 56_000 || !/^0x(?:[\da-f]{2})*$/i.test(data))) {
    throw new Error('The contract action data is invalid or too large to review.')
  }
  const contractData = data && data !== '0x' ? data.toLowerCase() : undefined
  const selectedNetwork: NativeNetwork = chain === 'solana' ? 'solana' : evmNetwork(network ?? 'ethereum')
  const units = nativeUnits(chain, input.trim(), Boolean(contractData))
  if (chain === 'evm' && selectedNetwork === 'arc' && units === 0n) throw new Error('Arc transfers must include a positive USDC amount.')
  return { accountId, chain, network: selectedNetwork, from: address(chain, from), to: address(chain, recipient.trim()), units, ...(contractData && { data: contractData }) }
}

export function sameNativeIntent(a: NativeIntent, b: NativeIntent): boolean {
  return a.accountId === b.accountId && a.chain === b.chain && intentNetwork(a) === intentNetwork(b)
    && a.from === b.from && a.to === b.to && a.units === b.units && a.data === b.data
}

export function nativeAmountLabel(chain: NativeChain, units: bigint, network: EvmNetwork = 'ethereum'): string {
  if (chain === 'solana') return `${formatUnits(units, 9)} SOL (${units} ${units === 1n ? 'lamport' : 'lamports'})`
  const symbol = network === 'arc' ? 'USDC' : 'ETH'
  return `${formatUnits(units, 18)} ${symbol} (${units} ${network === 'arc' ? 'USDC base units' : 'wei'})`
}

export function nativeFeeLabel(chain: NativeChain, feeUnits: bigint, network: EvmNetwork = 'ethereum') {
  return nativeAmountLabel(chain, feeUnits, network)
}

export function nativeMaximumDebitLabel(review: NativeReview) {
  return nativeAmountLabel(review.chain, review.intent.units + review.feeUnits,
    review.chain === 'evm' ? evmNetwork(intentNetwork(review.intent)) : 'ethereum')
}

export function bytesToNativeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}

const hex = (value: bigint | number) => `0x${value.toString(16)}`
function evmTransfer(intent: NativeIntent) {
  if (intent.data) return { from: intent.from, to: intent.to, value: hex(intent.units), data: intent.data }
  if (intentNetwork(intent) === 'arc') {
    const recipient = intent.to.slice(2).toLowerCase().padStart(64, '0')
    const amount = intent.units.toString(16).padStart(64, '0')
    return { from: intent.from, to: ARC_USDC_ADDRESS, value: '0x0', data: `0xa9059cbb${recipient}${amount}` }
  }
  return { from: intent.from, to: intent.to, value: hex(intent.units) }
}

function decodeArcUsdcBalance(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) {
    throw new Error('Invalid Arc USDC balance.')
  }
  return BigInt(value)
}

function arcTransferLogMatches(log: unknown, from: string, to: string, units: bigint) {
  const row = object(log)
  const topics = row.topics
  const fromTopic = `0x${from.slice(2).toLowerCase().padStart(64, '0')}`
  const toTopic = `0x${to.slice(2).toLowerCase().padStart(64, '0')}`
  return (typeof row.address === 'string' &&
      [ARC_USDC_ADDRESS.toLowerCase(), ARC_USDC_SYSTEM_EMITTER].includes(row.address.toLowerCase())) &&
    Array.isArray(topics) && topics.length === 3 &&
    String(topics[0]).toLowerCase() === ERC20_TRANSFER_TOPIC &&
    String(topics[1]).toLowerCase() === fromTopic &&
    String(topics[2]).toLowerCase() === toTopic &&
    typeof row.data === 'string' && /^0x[0-9a-f]{64}$/i.test(row.data) &&
    BigInt(row.data) === units
}

export function reviewedEvmTransfer(review: Extract<NativeReview, { chain: 'evm' }>) {
  const network = evmNetwork(intentNetwork(review.intent))
  return {
    ...evmTransfer(review.intent), gas: hex(review.gas), ...evmFeeRpcFields(review.fee),
    nonce: hex(review.nonce), chainId: evmChainIds[network],
  }
}

export function reviewedEvmReference(review: Extract<NativeReview, { chain: 'evm' }>, wire: string): string {
  const network = evmNetwork(intentNetwork(review.intent))
  const fee = review.fee
  const signed = EthereumTransaction.from(wire)
  const expected = evmTransfer(review.intent)
  const expectedValue = network === 'arc' ? 0n : review.intent.units
  if (!signed.hash || signed.from?.toLowerCase() !== review.intent.from.toLowerCase() ||
    signed.to?.toLowerCase() !== expected.to.toLowerCase() || signed.value !== expectedValue
    || signed.chainId !== BigInt(evmChainIds[network]) || signed.type !== fee.type || signed.nonce !== review.nonce
    || signed.gasLimit !== review.gas || signed.data !== (expected.data ?? '0x')) {
    throw new Error(`The ${evmNetworkLabels[network]} signature does not match the reviewed transaction.`)
  }
  if (fee.type === 0 ? signed.gasPrice !== fee.gasPrice
    : signed.maxFeePerGas !== fee.maxFeePerGas || signed.maxPriorityFeePerGas !== fee.maxPriorityFeePerGas) {
    throw new Error(`The ${evmNetworkLabels[network]} signature does not match the reviewed transfer fee.`)
  }
  return signed.hash
}

function readEvm<T>(rpc: NativeRpc, external: ExternalEvmRead | undefined, network: EvmNetwork, method: string, params: unknown[], decode: Decoder<T>) {
  return external ? external(method, params).then(decode) : rpc.read('evm', method, params, decode, false, false, network)
}

function solanaTransferTransaction(from: string, to: string, units: bigint, blockhash: string) {
  const payer = new PublicKey(from)
  return new Transaction({ feePayer: payer, recentBlockhash: blockhash as Blockhash })
    .add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(to), lamports: units }))
}

export async function prepareNativeReview(rpc: NativeRpc, intent: NativeIntent, external?: ExternalEvmRead): Promise<NativeReview> {
  if (intent.chain === 'solana') {
    const latest = await rpc.readSolanaTransfer('getLatestBlockhash', [confirmed], result => {
      const value = object(contextValue(result))
      if (typeof value.blockhash !== 'string') throw new Error('Missing Solana blockhash.')
      return { blockhash: address('solana', value.blockhash), lastValidBlockHeight: height(value.lastValidBlockHeight) }
    })
    const transaction = solanaTransferTransaction(intent.from, intent.to, intent.units, latest.blockhash)
    const message = bytesToNativeBase64(transaction.compileMessage().serialize())
    const [fee, balance] = await Promise.all([
      rpc.readSolanaTransfer('getFeeForMessage', [message, confirmed], result => {
        const value = contextValue(result)
        if (value === null) throw new Error('Solana could not price this blockhash. Review the transfer again.')
        return u64(value)
      }),
      rpc.readSolanaTransfer('getBalance', [intent.from, confirmed], solanaBalanceValue),
    ])
    if (balance < intent.units + fee) throw new Error('The wallet balance does not cover the amount and network fee.')
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    return { chain: 'solana', intent, feeUnits: fee, ...latest, preparedBase64: bytesToNativeBase64(wire) }
  }
  const network = evmNetwork(intentNetwork(intent))
  const [gasEstimate, fee, balance, nonce, arcUsdcBalance] = await Promise.all([
    readEvm(rpc, external, network, 'eth_estimateGas', [evmTransfer(intent)], value => quantity(value, maxU64)),
    reviewEvmFees(network, (method, params) => readEvm(rpc, external, network, method, params, value => value)),
    readEvm(rpc, external, network, 'eth_getBalance', [intent.from, 'pending'], quantity),
    readEvm(rpc, external, network, 'eth_getTransactionCount', [intent.from, 'pending'], value => quantity(value, BigInt(Number.MAX_SAFE_INTEGER))),
    network === 'arc'
      ? readEvm(rpc, external, network, 'eth_call', [{
          to: ARC_USDC_ADDRESS, data: `0x70a08231${intent.from.slice(2).toLowerCase().padStart(64, '0')}`,
        }, 'latest'], decodeArcUsdcBalance)
      : Promise.resolve(0n),
  ])
  const gas = (gasEstimate * 12n + 9n) / 10n
  if (gas === 0n || gas > maxU64) throw new Error(`Invalid ${evmNetworkLabels[network]} gas estimate.`)
  const feeUnits = gas * maxEvmFeePerGas(fee)
  if (network === 'arc') {
    if (arcUsdcBalance < intent.units) throw new Error('The wallet does not have enough Arc USDC for this transfer.')
    if (balance < feeUnits) throw new Error('The Arc USDC gas balance does not cover the estimated network fee.')
  } else if (balance < intent.units + feeUnits) {
    throw new Error('The wallet balance does not cover the amount and estimated network fee.')
  }
  return { chain: 'evm', intent, feeUnits, gas, fee, nonce: Number(nonce) }
}

async function checkNativeReview(rpc: NativeRpc, review: NativeReview, external?: ExternalEvmRead) {
  if (review.chain === 'solana') {
    const valid = await rpc.readSolanaTransfer('isBlockhashValid', [review.blockhash, confirmed], decodeBlockhashValidity)
    if (!valid) throw new Error('The Solana blockhash is no longer valid. Review the transfer again.')
  } else {
    const network = evmNetwork(intentNetwork(review.intent))
    if ((network === 'arc') !== (review.fee.type === 2)) throw new Error('The selected network fee format changed. Review the transfer again.')
    const [nonce, gasEstimate] = await Promise.all([
      readEvm(rpc, external, network, 'eth_getTransactionCount', [review.intent.from, 'pending'], quantity),
      readEvm(rpc, undefined, network, 'eth_estimateGas', [evmTransfer(review.intent)], value => quantity(value, maxU64))
        .catch(() => { throw new Error('The transaction could not be simulated successfully. Review it again before signing.') }),
    ])
    if (nonce !== BigInt(review.nonce)) throw new Error(`The ${evmNetworkLabels[network]} account nonce changed. Review the transfer again.`)
    if (gasEstimate === 0n || gasEstimate > review.gas) throw new Error('The transaction no longer fits the reviewed gas limit. Review it again before signing.')
  }
}

export type NativePending = Readonly<{
  id: string; chain: NativeChain; network?: NativeNetwork; from: string; to: string; units: string
  nonce: number | null; lastValidBlockHeight: number | null
  reference: string | null; acknowledged: boolean; externalEvm: boolean
  feeUnits?: string; originalReference?: string; blockhash?: string; data?: string
}>
export const nativePendingKey = 'pdao-native-send-pending-v1'
export type NativePendingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function readNativePending(storage: NativePendingStorage): NativePending | null {
  const raw = storage.getItem(nativePendingKey)
  if (raw === null) return null
  const row = object(JSON.parse(raw))
  if (typeof row.id !== 'string' || (row.chain !== 'solana' && row.chain !== 'evm') || typeof row.acknowledged !== 'boolean' || typeof row.externalEvm !== 'boolean'
    || typeof row.from !== 'string' || typeof row.to !== 'string' || typeof row.units !== 'string') {
    throw new Error('Native transfer recovery data could not be read.')
  }
  if (row.chain === 'solana' ? row.nonce !== null : row.lastValidBlockHeight !== null) throw new Error('Native transfer recovery data has inconsistent chain details.')
  const network: NativeNetwork = row.chain === 'solana' ? 'solana' : evmNetwork(row.network ?? 'ethereum')
  if (row.network !== undefined && row.network !== network) throw new Error('Native transfer recovery data has inconsistent network details.')
  if ((row.chain === 'solana') !== (network === 'solana')) throw new Error('Native transfer recovery data has inconsistent network details.')
  if (row.data !== undefined && (row.chain !== 'evm' || typeof row.data !== 'string' || row.data.length > 56_000 || !/^0x(?:[\da-f]{2})+$/i.test(row.data))) {
    throw new Error('Invalid stored EVM transaction data.')
  }
  const allowZeroValueCall = row.chain === 'evm' && network !== 'arc' && typeof row.data === 'string'
  if (!(allowZeroValueCall ? /^(?:0|[1-9][0-9]{0,77})$/ : /^[1-9][0-9]{0,77}$/).test(row.units)
      || BigInt(row.units) > (row.chain === 'solana' ? maxU64 : maxWord)) {
    throw new Error('Native transfer recovery data could not be read.')
  }
  const reference = row.reference === null ? null : nativeReference(row.chain, row.reference)
  if ((!reference && (!row.externalEvm || row.acknowledged)) || (row.chain === 'solana' && row.externalEvm)) {
    throw new Error('Native transfer recovery data has inconsistent references.')
  }
  if (row.feeUnits !== undefined && (typeof row.feeUnits !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(row.feeUnits)
    || BigInt(row.feeUnits) > (row.chain === 'solana' ? maxU64 : maxWord))) throw new Error('Invalid stored transfer fee.')
  const originalReference = row.originalReference === undefined ? undefined : nativeReference(row.chain, row.originalReference)
  if (row.blockhash !== undefined && (row.chain !== 'solana' || typeof row.blockhash !== 'string')) throw new Error('Invalid stored Solana blockhash.')
  return {
    id: row.id, chain: row.chain, network, from: address(row.chain, row.from), to: address(row.chain, row.to), units: row.units,
    nonce: row.chain === 'evm' ? height(row.nonce) : null, lastValidBlockHeight: row.chain === 'solana' ? height(row.lastValidBlockHeight) : null,
    reference, acknowledged: row.acknowledged, externalEvm: row.externalEvm,
    ...(row.feeUnits !== undefined && { feeUnits: row.feeUnits }), ...(originalReference && { originalReference }),
    ...(typeof row.data === 'string' && { data: row.data.toLowerCase() }),
    ...(typeof row.blockhash === 'string' && { blockhash: address('solana', row.blockhash) }),
  }
}

function savePending(storage: NativePendingStorage, pending: NativePending) {
  storage.setItem(nativePendingKey, JSON.stringify(pending))
}

export function clearNativePending(storage: NativePendingStorage, id: string) {
  if (readNativePending(storage)?.id === id) storage.removeItem(nativePendingKey)
}

type SignedTransfer = { wire: string; reference: string }
type WalletHandoff = { reference: string } | 'declined' | 'unknown'
export function recordWalletHandoff(storage: NativePendingStorage, pending: NativePending, outcome: WalletHandoff): NativePending | null {
  const current = readNativePending(storage)
  if (!current || current.id !== pending.id || current.reference || outcome === 'unknown') return current
  if (outcome === 'declined') {
    clearNativePending(storage, pending.id)
    return null
  }
  const submitted = { ...current, reference: outcome.reference, acknowledged: true }
  savePending(storage, submitted)
  return submitted
}
type SubmitOptions = {
  rpc: NativeRpc; review: NativeReview; storage: NativePendingStorage; assertCurrent: () => Promise<void>
  externalEvm?: ExternalEvmRead; sign: () => Promise<SignedTransfer>; onPending: (pending: NativePending) => void
  onWalletHandoff?: (pending: NativePending, outcome: Promise<WalletHandoff>) => void
}

export async function submitNativeTransfer({ rpc, review, storage, assertCurrent, externalEvm, sign, onPending, onWalletHandoff }: SubmitOptions): Promise<NativePending> {
  if (readNativePending(storage)) throw new Error('Check the outstanding transfer before sending again.')
  if (externalEvm && review.chain !== 'evm') throw new Error('The signer does not match the reviewed network.')
  await checkNativeReview(rpc, review, externalEvm)
  await assertCurrent()
  const signed = externalEvm ? null : await sign()
  const broadcast = signed ? await rpc.broadcaster(review) : null
  if (broadcast) {
    if (review.chain === 'evm') await checkNativeReview(rpc, review)
    await assertCurrent()
  }
  if (readNativePending(storage)) throw new Error('Check the outstanding transfer before sending again.')
  const pending: NativePending = {
    id: crypto.randomUUID(), chain: review.chain, network: intentNetwork(review.intent), from: review.intent.from, to: review.intent.to,
    units: review.intent.units.toString(), feeUnits: review.feeUnits.toString(), nonce: review.chain === 'evm' ? review.nonce : null,
    lastValidBlockHeight: review.chain === 'solana' ? review.lastValidBlockHeight : null,
    ...(review.chain === 'solana' && { blockhash: review.blockhash }),
    reference: signed ? nativeReference(review.chain, signed.reference) : null, acknowledged: false, externalEvm: Boolean(externalEvm),
    ...(review.chain === 'evm' && review.intent.data && { data: review.intent.data }),
  }
  savePending(storage, pending)
  onPending(pending)
  if (externalEvm && review.chain === 'evm') {
    const requestHash = async (): Promise<WalletHandoff> => {
      try { return { reference: nativeReference('evm', await externalEvm('eth_sendTransaction', [reviewedEvmTransfer(review)])) } }
      catch (reason) { return (reason as { code?: unknown } | null)?.code === 4001 ? 'declined' : 'unknown' }
    }
    const response = requestHash()
    if (onWalletHandoff) {
      onWalletHandoff(pending, response)
      return pending
    }
    const submitted = recordWalletHandoff(storage, pending, await response)
    if (!submitted) throw new Error('The wallet declined the transfer.')
    onPending(submitted)
    return submitted
  }
  let reference: string
  try {
    if (broadcast && signed) reference = await broadcast(signed.wire)
    else throw new Error('No signer is available for this wallet.')
    if (pending.reference && pending.reference !== reference) return pending
  } catch (reason) {
    if (reason instanceof SolanaPreflightRejected) {
      clearNativePending(storage, pending.id)
      throw reason
    }
    return pending
  }
  const submitted = { ...pending, reference, acknowledged: true }
  savePending(storage, submitted)
  onPending(submitted)
  return submitted
}

export type NativeObservation = { pending: NativePending; status: 'pending' | 'confirmed' | 'failed' | 'expired-unverified'; previousReference?: string | null; actualFeeUnits?: bigint; inclusionHeight?: string }

function executionFailed(err: unknown): boolean {
  if (err === null) return false
  if ((typeof err === 'string' && err.length > 0) || (err && typeof err === 'object' && !Array.isArray(err) && Object.keys(err).length === 1)) return true
  throw new Error('Incomplete Solana execution status.')
}

function solanaTransferReceipt(result: unknown, pending: NativePending, reference: string): NativeObservation | null {
  if (result === null) return null
  const tx = object(result)
  const pair = tx.transaction
  if ((tx.version !== undefined && tx.version !== 'legacy') || !Array.isArray(pair) || pair.length !== 2 || pair[1] !== 'base64'
    || typeof pair[0] !== 'string' || pair[0].length > Math.ceil(PACKET_DATA_SIZE / 3) * 4) throw new Error('Invalid Solana transfer receipt.')
  const wire = Uint8Array.from(atob(pair[0]), c => c.charCodeAt(0))
  // The Wallet prepares a legacy System transfer with one signature. Compare the entire signed message.
  if (wire.length <= 65 || wire[0] !== 1 || bs58.encode(wire.subarray(1, 65)) !== reference) throw new Error('The Solana receipt signature does not match.')
  const blockhash = pending.blockhash ?? Transaction.from(wire).recentBlockhash
  if (!blockhash) throw new Error('Missing Solana transfer blockhash.')
  const units = BigInt(pending.units)
  const expected = solanaTransferTransaction(pending.from, pending.to, units, blockhash).compileMessage()
  const expectedBytes = expected.serialize()
  const message = wire.subarray(65)
  if (message.length !== expectedBytes.length || !expectedBytes.every((byte, i) => byte === message[i])
    || !ed25519.verify(wire.subarray(1, 65), message, bs58.decode(pending.from), { zip215: false })) {
    throw new Error('The signed Solana receipt does not match the reviewed transfer.')
  }
  const meta = object(tx.meta)
  const failed = executionFailed(meta.err)
  const actualFeeUnits = u64(meta.fee)
  const { preBalances, postBalances } = meta
  if (!Array.isArray(preBalances) || !Array.isArray(postBalances) || preBalances.length !== expected.accountKeys.length
    || postBalances.length !== expected.accountKeys.length) throw new Error('Incomplete Solana transfer balances.')
  const recipientIndex = expected.instructions[0].accounts[1]
  const delivered = failed || recipientIndex === 0 ? 0n : units
  if (u64(preBalances[0]) - u64(postBalances[0]) !== actualFeeUnits + delivered
    || (recipientIndex !== 0 && u64(postBalances[recipientIndex]) - u64(preBalances[recipientIndex]) !== delivered)) {
    throw new Error('The receipt balances do not match the Solana transfer and network fee.')
  }
  return { pending: { ...pending, acknowledged: true }, status: failed ? 'failed' : 'confirmed', actualFeeUnits, inclusionHeight: String(height(tx.slot)) }
}

export async function observeNativeTransfer(rpc: NativeRpc, pending: NativePending, recoveryHash?: string): Promise<NativeObservation> {
  const reference = recoveryHash && pending.externalEvm ? nativeReference('evm', recoveryHash.trim()) : pending.reference
  if (!reference) return { pending, status: 'pending' }
  if (pending.chain === 'solana') {
    const status = await rpc.readSolanaTransfer('getSignatureStatuses', [[reference], { searchTransactionHistory: true }], result => {
      const value = contextValue(result)
      if (!Array.isArray(value) || value.length !== 1) throw new Error('Invalid Solana signature status.')
      if (value[0] === null) return null
      const item = object(value[0])
      if (!Object.hasOwn(item, 'err') || !['processed', 'confirmed', 'finalized'].includes(String(item.confirmationStatus))) {
        throw new Error('Incomplete Solana signature status.')
      }
      if (item.confirmationStatus === 'processed') return { commitment: 'processed' as const }
      return { commitment: item.confirmationStatus === 'finalized' ? 'finalized' as const : 'confirmed' as const,
        failed: executionFailed(item.err), slot: String(height(item.slot)) }
    }, true)
    if (status?.commitment === 'processed') return { pending: { ...pending, acknowledged: true }, status: 'pending' }
    if (!status && await rpc.readSolanaTransfer('getBlockHeight', [{ commitment: 'finalized' }], height) <= pending.lastValidBlockHeight!) {
      return { pending, status: 'pending' }
    }
    const receipt = await rpc.readSolanaTransfer('getTransaction',
      [reference, { encoding: 'base64', commitment: status?.commitment ?? 'finalized', maxSupportedTransactionVersion: 0 }], result => {
        const landed = solanaTransferReceipt(result, pending, reference)
        if (landed && status && (landed.inclusionHeight !== status.slot || (landed.status === 'failed') !== status.failed)) {
          throw new Error('The Solana receipt conflicts with the signature status.')
        }
        return landed
      }, true)
    return receipt ?? { pending, status: status ? 'pending' : 'expired-unverified' }
  }

  // An injected wallet can lose its response or return a hash before the node sees it.
  // Recover a hash only after binding the indexed transaction to the reviewed intent.
  const network = evmNetwork(pending.network ?? 'ethereum')
  const seen = await rpc.read('evm', 'eth_getTransactionByHash', [reference], result => {
    if (result === null) return null
    const tx = object(result)
    const intent: NativeIntent = {
      accountId: 'pending', chain: 'evm', network, from: pending.from, to: pending.to, units: BigInt(pending.units),
    }
    const expected = evmTransfer(intent)
    if (nativeReference('evm', tx.hash) !== reference || typeof tx.from !== 'string' || typeof tx.to !== 'string'
      || address('evm', tx.from) !== pending.from || address('evm', tx.to) !== expected.to
      || quantity(tx.nonce) !== BigInt(pending.nonce!) || quantity(tx.value) !== BigInt(expected.value)
      || tx.input !== (pending.data ?? expected.data ?? '0x')) {
      throw new Error(`That transaction does not match the reviewed ${evmNetworkLabels[network]} transfer.`)
    }
    if (tx.chainId !== undefined && tx.chainId !== null) requireEvmNetwork(tx.chainId, network)
    return true
  }, true, false, network)
  if (!seen) return { pending, status: 'pending' }
  const receipt = await rpc.read('evm', 'eth_getTransactionReceipt', [reference], result => {
    if (result === null) return null
    const receipt = object(result)
    if (nativeReference('evm', receipt.transactionHash) !== reference || !/^0x[\da-f]{64}$/i.test(String(receipt.blockHash))) {
      throw new Error('Invalid Ethereum transaction receipt.')
    }
    const blockNumber = hex(quantity(receipt.blockNumber))
    if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new Error('Invalid Ethereum transaction execution status.')
    if (network === 'arc' && receipt.status === '0x1' &&
        (!Array.isArray(receipt.logs) || !receipt.logs.some(log => arcTransferLogMatches(log, pending.from, pending.to, BigInt(pending.units))))) {
      throw new Error('The Arc receipt does not prove the reviewed USDC transfer.')
    }
    const index = Number(quantity(receipt.transactionIndex, BigInt(Number.MAX_SAFE_INTEGER)))
    return { blockNumber, index, blockHash: String(receipt.blockHash).toLowerCase(), status: receipt.status === '0x1' ? 'confirmed' as const : 'failed' as const,
      fee: quantity(receipt.gasUsed, maxU64) * quantity(receipt.effectiveGasPrice) }
  }, true, false, network)
  const included = receipt && await rpc.read('evm', 'eth_getBlockByNumber', [receipt.blockNumber, false], result => {
    if (!result) return false
    const block = object(result)
    return typeof block.hash === 'string' && block.hash.toLowerCase() === receipt.blockHash && hex(quantity(block.number)) === receipt.blockNumber
      && Array.isArray(block.transactions) && block.transactions[receipt.index]?.toLowerCase?.() === reference
  }, false, false, network)
  const replacement = pending.reference && reference !== pending.reference
  if (replacement && !included) return { pending, status: 'pending' }
  const found = { ...pending, reference, acknowledged: true,
    ...(replacement && { originalReference: pending.originalReference ?? pending.reference! }) }
  return { pending: found, status: included ? receipt.status : 'pending', previousReference: pending.reference,
    ...(included && { actualFeeUnits: receipt.fee, inclusionHeight: quantity(receipt.blockNumber).toString() }) }
}

export function persistNativeObservation(storage: NativePendingStorage, observation: NativeObservation) {
  const current = readNativePending(storage)
  if (current?.id !== observation.pending.id) return false
  if (current.reference !== observation.pending.reference && current.reference !== observation.previousReference) return false
  if (current.reference !== observation.pending.reference || current.acknowledged !== observation.pending.acknowledged) {
    savePending(storage, observation.pending)
  }
  return true
}
