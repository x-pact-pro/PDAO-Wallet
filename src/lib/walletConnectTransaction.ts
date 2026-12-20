import { Transaction, formatUnits, getAddress, keccak256, toUtf8Bytes, type TransactionRequest } from 'ethers'
import { evmFeeTransactionFields, maxEvmFeePerGas, reviewEvmFees, type EvmFeeReview } from './evmFees'
import { signNativeEvmTransaction, type WalletRecord } from './walletVault'
import type { EvmNetwork, NativeRpc } from './nativeSend'

const maxUint256 = (1n << 256n) - 1n
const chainIds: Record<EvmNetwork, bigint> = { ethereum: 1n, base: 8453n, arbitrum: 42161n, robinhood: 4663n, arc: 5042n }
const chainReferences: Record<EvmNetwork, string> = {
  ethereum: 'eip155:1', base: 'eip155:8453', arbitrum: 'eip155:42161', robinhood: 'eip155:4663', arc: 'eip155:5042',
}
const allowedFields = new Set([
  'from', 'to', 'value', 'data', 'input', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas',
  'nonce', 'chainId', 'type', 'accessList',
])

export type WalletConnectEvmRequest = Readonly<{
  from: string
  to?: string
  value: bigint
  data: string
  gas?: bigint
  gasPrice?: bigint
  maxFeePerGas?: bigint
  maxPriorityFeePerGas?: bigint
  nonce?: bigint
  type?: 0 | 2
  accessList?: TransactionRequest['accessList']
  chainId?: bigint
}>

export type WalletConnectEvmReview = Readonly<{
  network: EvmNetwork
  requestDigest: string
  chainId: bigint
  from: string
  to?: string
  value: bigint
  data: string
  nonce: bigint
  gasLimit: bigint
  fee: EvmFeeReview
  transaction: TransactionRequest
  estimatedFee: bigint
  maximumDebit: bigint
  erc20Transfer?: Erc20TransferReview
  erc20Approval?: Erc20ApprovalReview
  tokenKind?: 'erc20' | 'erc721' | 'unknown'
}>

type Erc20TransferReview = Readonly<{
  method: 'transfer' | 'transferFrom'
  sender?: string
  recipient: string
  token: string
  amountBaseUnits: string
  decimals?: number
}>

type Erc20ApprovalReview = Readonly<{
  token: string
  spender: string
  amountBaseUnits: string
  decimals?: number
  unlimited: boolean
}>

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function quantity(value: unknown, label: string, max = maxUint256): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`The app requested an inexact ${label}.`)
    const parsed = BigInt(value)
    if (parsed < 0n || parsed > max) throw new Error(`The app requested an invalid ${label}.`)
    return parsed
  }
  if (typeof value === 'bigint') {
    const parsed = BigInt(value)
    if (parsed < 0n || parsed > max) throw new Error(`The app requested an invalid ${label}.`)
    return parsed
  }
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) || value.length > 66) {
    throw new Error(`The app requested an invalid ${label}.`)
  }
  const parsed = BigInt(value)
  if (parsed > max) throw new Error(`The app requested an out-of-range ${label}.`)
  return parsed
}

function requestDigest(network: EvmNetwork, request: WalletConnectEvmRequest): string {
  const canonical = {
    network,
    from: request.from.toLowerCase(),
    to: request.to?.toLowerCase() ?? null,
    value: request.value.toString(),
    data: request.data,
    gas: request.gas?.toString() ?? null,
    gasPrice: request.gasPrice?.toString() ?? null,
    maxFeePerGas: request.maxFeePerGas?.toString() ?? null,
    maxPriorityFeePerGas: request.maxPriorityFeePerGas?.toString() ?? null,
    nonce: request.nonce?.toString() ?? null,
    type: request.type ?? null,
    chainId: request.chainId?.toString() ?? null,
    accessList: request.accessList ?? null,
  }
  return keccak256(toUtf8Bytes(JSON.stringify(canonical)))
}

function parseAccessList(value: unknown): NonNullable<TransactionRequest['accessList']> {
  if (!Array.isArray(value) || value.length > 32) throw new Error('The app sent an invalid or oversized access list.')
  let totalStorageKeys = 0
  return value.map(entry => {
    const row = Array.isArray(entry) ? { address: entry[0], storageKeys: entry[1] } : asRecord(entry)
    if (!row || typeof row.address !== 'string' || !Array.isArray(row.storageKeys)) {
      throw new Error('The app sent an invalid access-list entry.')
    }
    totalStorageKeys += row.storageKeys.length
    if (row.storageKeys.length > 256 || totalStorageKeys > 256) throw new Error('The app sent an oversized access list.')
    const address = getAddress(row.address)
    const storageKeys = row.storageKeys.map(key => {
      if (typeof key !== 'string' || !/^0x[0-9a-f]{64}$/i.test(key)) throw new Error('The app sent an invalid access-list storage key.')
      return key.toLowerCase()
    })
    return { address, storageKeys }
  })
}

function quantityHex(value: bigint) { return `0x${value.toString(16)}` }

// These are owned, normalized data objects; freezing must not freeze caller state.
function freezeReview(review: WalletConnectEvmReview): WalletConnectEvmReview {
  const list = review.transaction.accessList
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (!Array.isArray(entry)) Object.freeze(entry.storageKeys)
      Object.freeze(entry)
    }
    Object.freeze(list)
  }
  Object.freeze(review.transaction)
  Object.freeze(review.fee)
  if (review.erc20Transfer) Object.freeze(review.erc20Transfer)
  if (review.erc20Approval) Object.freeze(review.erc20Approval)
  return Object.freeze(review)
}

/** Match the approval to the current app request, account, and session network. */
export function walletConnectEvmReviewMatchesRequest(
  review: WalletConnectEvmReview,
  network: EvmNetwork,
  request: WalletConnectEvmRequest,
): boolean {
  return review.network === network && review.requestDigest === requestDigest(network, request)
}

/** Re-read WalletKit's live stores at the signing and broadcast boundaries. */
export function assertWalletConnectEvmRequestActive(review: WalletConnectEvmReview, state: {
  session?: { expiry: number; namespaces: Record<string, { chains?: string[]; accounts: string[]; methods: string[] }> }
  request?: { params: { chainId: string; request: { method: string; params: unknown; expiryTimestamp?: number } } }
}, nowSeconds = Date.now() / 1000): void {
  const { session, request } = state
  if (!session || !Number.isFinite(session.expiry) || session.expiry <= nowSeconds || !request) {
    throw new Error('This app request or connection has ended. Request it again before approving.')
  }
  const expiry = request.params.request.expiryTimestamp
  if (expiry !== undefined && (!Number.isFinite(expiry) || expiry <= nowSeconds)) {
    throw new Error('This app transaction request has expired.')
  }
  const chain = request.params.chainId
  const namespace = session.namespaces[chain] ?? session.namespaces.eip155
  if (!namespace?.methods.includes('eth_sendTransaction') ||
      !namespace.accounts.some(account => account.toLowerCase() === `${chain}:${review.from}`.toLowerCase())) {
    throw new Error('This app is no longer approved for this account and transaction method.')
  }
  const current = parseWalletConnectEvmRequest(request.params.request, review.from, chain)
  if (!walletConnectEvmReviewMatchesRequest(review, walletConnectNetwork(chain), current)) {
    throw new Error('The app request changed. Review the current transaction before approving.')
  }
}

function decodeErc20Transfer(data: string, token: string): Erc20TransferReview | undefined {
  const selector = data.slice(0, 10).toLowerCase()
  const expectedLength = selector === '0xa9059cbb' ? 138 : selector === '0x23b872dd' ? 202 : 0
  if (!expectedLength || data.length !== expectedLength) return
  const addressWord = (start: number) => {
    const word = data.slice(start, start + 64)
    if (word.length !== 64 || !/^0{24}[0-9a-f]{40}$/i.test(word)) throw new Error('Invalid ERC-20 address word.')
    return getAddress(`0x${word.slice(24)}`)
  }
  try {
    if (selector === '0xa9059cbb') {
      const recipient = addressWord(10)
      return { method: 'transfer', recipient, token, amountBaseUnits: BigInt(`0x${data.slice(74, 138)}`).toString() }
    }
    const sender = addressWord(10)
    const recipient = addressWord(74)
    return { method: 'transferFrom', sender, recipient, token, amountBaseUnits: BigInt(`0x${data.slice(138, 202)}`).toString() }
  } catch {
    return
  }
}

function decodeErc20Approval(data: string, token: string): Erc20ApprovalReview | undefined {
  if (data.slice(0, 10).toLowerCase() !== '0x095ea7b3' || data.length !== 138) return
  const word = data.slice(10, 74)
  if (!/^0{24}[0-9a-f]{40}$/i.test(word)) return
  try {
    const spender = getAddress(`0x${word.slice(24)}`)
    const amount = BigInt(`0x${data.slice(74, 138)}`)
    return { token, spender, amountBaseUnits: amount.toString(), unlimited: amount === maxUint256 }
  } catch {
    return
  }
}

async function readErc20Decimals(rpc: NativeRpc, network: EvmNetwork, token: string): Promise<number | undefined> {
  try {
    const result = await rpc.read('evm', 'eth_call', [{ to: token, data: '0x313ce567' }, 'latest'], value => value, false, false, network)
    if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) return
    const decimals = BigInt(result)
    // ERC-20 decimals is uint8. Unsupported metadata keeps the raw amount visible.
    return decimals <= 255n ? Number(decimals) : undefined
  } catch {
    // decimals() is optional in ERC-20; retain the exact base-unit amount and
    // make the missing display metadata explicit in the approval screen.
    return
  }
}

async function reportsErc721(rpc: NativeRpc, network: EvmNetwork, token: string): Promise<boolean | undefined> {
  try {
    // ERC-165 detection must reject contracts whose fallback returns true for
    // every interface. ERC-721 shares approve/transferFrom selectors with ERC-20.
    const results = await Promise.all(['01ffc9a7', 'ffffffff', '80ac58cd'].map(id =>
      rpc.read('evm', 'eth_call', [{ to: token, data: `0x01ffc9a7${id}${'0'.repeat(56)}`, gas: '0x7530' }, 'latest'], value => value, false, false, network)))
    const yes = `0x${'0'.repeat(63)}1`, no = `0x${'0'.repeat(64)}`
    if (results.some(value => value !== yes && value !== no) || results[1] !== no) return undefined
    if (results[0] === yes) return results[2] === yes
    return results[2] === no ? false : undefined
  } catch { return undefined }
}

export function walletConnectNetwork(chain: string): EvmNetwork {
  const found = (Object.entries(chainReferences) as [EvmNetwork, string][]).find(([, reference]) => reference === chain)
  if (!found) throw new Error('This wallet cannot respond on the app’s requested network.')
  return found[0]
}

export function parseWalletConnectEvmRequest(request: unknown, expectedFrom: string, expectedChain: string): WalletConnectEvmRequest {
  const call = asRecord(request)
  if (call?.method !== 'eth_sendTransaction' || !Array.isArray(call.params) || call.params.length !== 1) {
    throw new Error('This app sent an invalid transaction request.')
  }
  const tx = asRecord(call.params[0])
  if (!tx || Object.keys(tx).some(key => !allowedFields.has(key))) throw new Error('This app sent unsupported transaction fields.')
  if (typeof tx.from !== 'string') throw new Error('The transaction request is missing its sending account.')
  const from = getAddress(tx.from)
  if (from.toLowerCase() !== getAddress(expectedFrom).toLowerCase()) throw new Error('The transaction names a different wallet account.')
  const network = walletConnectNetwork(expectedChain)
  const expectedChainId = chainIds[network]
  const chainId = tx.chainId === undefined ? undefined : quantity(tx.chainId, 'network')
  if (chainId !== undefined && chainId !== expectedChainId) throw new Error('The transaction network differs from the connected app session.')
  const to = tx.to === undefined || tx.to === null ? undefined : getAddress(String(tx.to))
  const rawData = tx.data ?? tx.input ?? '0x'
  if (tx.data !== undefined && tx.input !== undefined && tx.data !== tx.input) throw new Error('The transaction contains conflicting call data.')
  if (typeof rawData !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(rawData) || rawData.length > 262_146) {
    throw new Error('The app sent invalid or oversized transaction data.')
  }
  const value = tx.value === undefined ? 0n : quantity(tx.value, 'transaction value')
  const gas = tx.gas === undefined ? undefined : quantity(tx.gas, 'gas limit')
  const gasPrice = tx.gasPrice === undefined ? undefined : quantity(tx.gasPrice, 'gas price')
  const maxFeePerGas = tx.maxFeePerGas === undefined ? undefined : quantity(tx.maxFeePerGas, 'maximum gas price')
  const maxPriorityFeePerGas = tx.maxPriorityFeePerGas === undefined ? undefined : quantity(tx.maxPriorityFeePerGas, 'priority gas price')
  if ((gasPrice !== undefined && (maxFeePerGas !== undefined || maxPriorityFeePerGas !== undefined)) ||
      ((maxFeePerGas === undefined) !== (maxPriorityFeePerGas === undefined))) {
    throw new Error('The app sent conflicting or incomplete transaction fee fields.')
  }
  const typeValue = tx.type === undefined ? undefined : quantity(tx.type, 'transaction type', 2n)
  if (typeValue !== undefined && typeValue !== 0n && typeValue !== 2n) throw new Error('This wallet does not support the app’s requested transaction type.')
  if (typeValue === 0n && maxFeePerGas !== undefined || typeValue === 2n && gasPrice !== undefined) {
    throw new Error('The app’s transaction type does not match its fee fields.')
  }
  if (network === 'arc' && (gasPrice !== undefined || typeValue === 0n)) throw new Error('Arc transactions require the network’s EIP-1559 fee format.')
  const nonce = tx.nonce === undefined ? undefined : quantity(tx.nonce, 'nonce', BigInt(Number.MAX_SAFE_INTEGER))
  const accessList = tx.accessList === undefined ? undefined : parseAccessList(tx.accessList)
  return {
    from, ...(to && { to }), value, data: rawData.toLowerCase(), ...(gas !== undefined && { gas }),
    ...(gasPrice !== undefined && { gasPrice }), ...(maxFeePerGas !== undefined && { maxFeePerGas }),
    ...(maxPriorityFeePerGas !== undefined && { maxPriorityFeePerGas }), ...(nonce !== undefined && { nonce }),
    ...(typeValue !== undefined && { type: Number(typeValue) as 0 | 2 }), ...(accessList && { accessList }),
    ...(chainId !== undefined && { chainId }),
  }
}

export async function prepareWalletConnectEvmReview(
  rpc: NativeRpc,
  network: EvmNetwork,
  request: WalletConnectEvmRequest,
): Promise<WalletConnectEvmReview> {
  // Detach nested access-list data as well as scalar fields before the first RPC.
  request = { ...request, ...(request.accessList ? { accessList: parseAccessList(request.accessList) } : {}) }
  const chainId = chainIds[network]
  const base = {
    from: request.from,
    ...(request.to && { to: request.to }),
    value: quantityHex(request.value),
    data: request.data,
    ...(request.accessList && { accessList: request.accessList }),
  }
  const [actualChain, latestBlockResult, estimatedGas, nonceValue, balance] = await Promise.all([
    rpc.read('evm', 'eth_chainId', [], value => quantity(value, 'network'), false, false, network),
    rpc.read('evm', 'eth_getBlockByNumber', ['latest', false], value => value, false, false, network),
    rpc.read('evm', 'eth_estimateGas', [base], value => quantity(value, 'gas estimate'), false, false, network),
    rpc.read('evm', 'eth_getTransactionCount', [request.from, 'pending'], value => quantity(value, 'nonce', BigInt(Number.MAX_SAFE_INTEGER)), false, false, network),
    rpc.read('evm', 'eth_getBalance', [request.from, 'pending'], value => quantity(value, 'wallet balance'), false, false, network),
  ])
  if (actualChain !== chainId) throw new Error('The network RPC returned a different EVM chain.')
  const blockGasLimit = quantity(asRecord(latestBlockResult)?.gasLimit, 'block gas limit')
  if (blockGasLimit === 0n || estimatedGas === 0n) throw new Error('The network returned an invalid transaction gas estimate.')
  if (request.chainId !== undefined && request.chainId !== chainId) throw new Error('The transaction network differs from the connected app session.')
  if (request.nonce !== undefined && request.nonce !== nonceValue) throw new Error('The transaction nonce changed. Ask the app for a fresh request.')
  const gasLimit = request.gas ?? (estimatedGas * 12n + 9n) / 10n
  if (gasLimit < estimatedGas) throw new Error('The app’s gas limit is below the network estimate. Ask the app for a fresh transaction.')
  if (gasLimit === 0n || gasLimit > blockGasLimit) throw new Error('The app’s gas limit exceeds the network block limit.')

  let fee: EvmFeeReview
  if (request.gasPrice !== undefined) fee = { type: 0, gasPrice: request.gasPrice }
  else if (request.maxFeePerGas !== undefined && request.maxPriorityFeePerGas !== undefined) {
    if (request.maxPriorityFeePerGas > request.maxFeePerGas) throw new Error('The app’s priority fee exceeds its maximum fee.')
    fee = { type: 2, maxFeePerGas: request.maxFeePerGas, maxPriorityFeePerGas: request.maxPriorityFeePerGas }
  } else fee = await reviewEvmFees(network, (method, params) => rpc.read('evm', method, params, value => value, false, false, network), request.type === 2)
  if (network === 'arc' && fee.type !== 2) throw new Error('Arc transactions require the network’s EIP-1559 fee format.')
  if (request.type !== undefined && request.type !== fee.type) throw new Error('The transaction type changed while preparing the review.')

  const transaction: TransactionRequest = {
    ...(request.to ? { to: request.to } : { to: null }), value: quantityHex(request.value), data: request.data,
    chainId: Number(chainId), nonce: Number(nonceValue), gasLimit,
    ...evmFeeTransactionFields(fee), ...(request.accessList && { accessList: request.accessList }),
  }
  // ethers validates the complete transaction envelope before it reaches the signing UI.
  try { Transaction.from(transaction as Parameters<typeof Transaction.from>[0]) }
  catch { throw new Error('The app sent a transaction that cannot be safely prepared.') }
  const estimatedFee = gasLimit * maxEvmFeePerGas(fee)
  const maximumDebit = request.value + estimatedFee
  if (maximumDebit > maxUint256) throw new Error('The app requested a value and network fee above the transaction limit.')
  if (balance < maximumDebit) throw new Error('The wallet balance does not cover the transaction value and maximum network fee.')
  return freezeReview({ network, requestDigest: requestDigest(network, request), chainId, from: request.from, ...(request.to && { to: request.to }), value: request.value,
    data: request.data, nonce: nonceValue, gasLimit, fee, transaction, estimatedFee, maximumDebit })
}

export function verifyWalletConnectEvmSignature(review: WalletConnectEvmReview, wire: string): string {
  let signed: Transaction
  try { signed = Transaction.from(wire) } catch { throw new Error('The wallet returned an invalid signed transaction.') }
  const expectedType = review.fee.type
  const fieldsMatch = signed.hash && signed.from?.toLowerCase() === review.from.toLowerCase() &&
    (signed.to?.toLowerCase() ?? undefined) === review.to?.toLowerCase() && signed.value === review.value &&
    signed.data === review.data && signed.chainId === review.chainId && signed.nonce === Number(review.nonce) &&
    signed.gasLimit === review.gasLimit && signed.type === expectedType &&
    (expectedType === 0 ? signed.gasPrice === review.fee.gasPrice :
      signed.maxFeePerGas === review.fee.maxFeePerGas && signed.maxPriorityFeePerGas === review.fee.maxPriorityFeePerGas)
  let accessListMatches = false
  try {
    const expected = Transaction.from(review.transaction as Parameters<typeof Transaction.from>[0])
    accessListMatches = JSON.stringify(signed.accessList ?? []) === JSON.stringify(expected.accessList ?? [])
  } catch { /* the review is invalid and cannot be signed */ }
  if (!fieldsMatch || !accessListMatches) throw new Error('The signed transaction does not match the reviewed app request.')
  return signed.hash!
}

export function walletConnectTransactionSummary(review: WalletConnectEvmReview) {
  const nativeSymbol = review.network === 'arc' ? 'USDC' : 'ETH'
  // Arc's native USDC JSON-RPC value and gas units use 18 decimals too.
  const nativeDecimals = 18
  const selector = review.data.length >= 10 ? review.data.slice(0, 10).toLowerCase() : '0x'
  const approval = review.erc20Approval ?? (review.to ? decodeErc20Approval(review.data, review.to) : undefined)
  const permit2Action = review.to?.toLowerCase() === '0x000000000022d473030f116ddee9f6b43ac78ba3' && review.data !== '0x'
  const erc20Transfer = review.erc20Transfer ?? (review.to ? decodeErc20Transfer(review.data, review.to) : undefined)
  return {
    nativeSymbol,
    nativeValue: formatUnits(review.value, nativeDecimals),
    maximumNetworkFee: formatUnits(review.estimatedFee, nativeDecimals),
    maximumDebit: formatUnits(review.maximumDebit, nativeDecimals),
    gasLimit: review.gasLimit.toString(),
    maxFeePerGasGwei: formatUnits(maxEvmFeePerGas(review.fee), 9),
    dataBytes: (review.data.length - 2) / 2,
    selector,
    ...(approval ? { approval: { ...approval, amount: approval.amountBaseUnits } } : {}),
    ...(erc20Transfer ? { erc20Transfer } : {}),
    tokenKind: review.tokenKind ?? 'unknown',
    permit2Action,
    accessListEntries: Array.isArray(review.transaction.accessList) ? review.transaction.accessList.length : 0,
  }
}

/** Format the complete ERC-20 uint8 decimals range without floating-point math. */
export function walletConnectTokenAmount(amountBaseUnits: string, decimals?: number): string {
  if (decimals === undefined || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    return `${amountBaseUnits} raw token units (decimals unavailable)`
  }
  const digits = BigInt(amountBaseUnits).toString().padStart(decimals + 1, '0')
  if (decimals === 0) return `${digits} token units`
  const whole = digits.slice(0, -decimals)
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return `${whole}${fraction ? `.${fraction}` : ''} token units`
}

/** Attach token decimals to the exact ERC-20 transfer encoded in the reviewed calldata. */
export async function enrichWalletConnectEvmReview(rpc: NativeRpc, review: WalletConnectEvmReview): Promise<WalletConnectEvmReview> {
  if (!review.to) return review
  const transfer = decodeErc20Transfer(review.data, review.to)
  const approval = decodeErc20Approval(review.data, review.to)
  if (!transfer && !approval) return review
  const ambiguousSelector = Boolean(approval || transfer?.method === 'transferFrom')
  const [nft, tokenDecimals] = await Promise.all([
    ambiguousSelector ? reportsErc721(rpc, review.network, review.to) : false,
    readErc20Decimals(rpc, review.network, review.to),
  ])
  const decimals = nft ? undefined : tokenDecimals
  return freezeReview({
    ...review,
    tokenKind: nft === true ? 'erc721' : !ambiguousSelector || (nft === false && decimals !== undefined) ? 'erc20' : 'unknown',
    ...(transfer ? { erc20Transfer: { ...transfer, ...(decimals !== undefined ? { decimals } : {}) } } : {}),
    ...(approval ? { erc20Approval: { ...approval, ...(decimals !== undefined ? { decimals } : {}) } } : {}),
  })
}

/** Recheck mutable chain state immediately before local signing so a stale nonce cannot replace another transaction. */
export async function assertWalletConnectReviewCurrent(rpc: NativeRpc, review: WalletConnectEvmReview): Promise<void> {
  const base = {
    from: review.from,
    ...(review.to && { to: review.to }),
    value: quantityHex(review.value),
    data: review.data,
    ...(review.transaction.accessList && { accessList: review.transaction.accessList }),
  }
  const [actualChain, latestBlock, estimatedGas, nonce, balance] = await Promise.all([
    rpc.read('evm', 'eth_chainId', [], value => quantity(value, 'network'), false, false, review.network),
    rpc.read('evm', 'eth_getBlockByNumber', ['latest', false], value => value, false, false, review.network),
    rpc.read('evm', 'eth_estimateGas', [base], value => quantity(value, 'gas estimate'), false, false, review.network),
    rpc.read('evm', 'eth_getTransactionCount', [review.from, 'pending'], value => quantity(value, 'nonce', BigInt(Number.MAX_SAFE_INTEGER)), false, false, review.network),
    rpc.read('evm', 'eth_getBalance', [review.from, 'pending'], value => quantity(value, 'wallet balance'), false, false, review.network),
  ])
  const block = asRecord(latestBlock)
  if (actualChain !== review.chainId) throw new Error('The wallet network changed. Review the app request again.')
  if (nonce !== review.nonce) throw new Error('The wallet’s pending transactions changed. Ask the app for a fresh request.')
  if (estimatedGas === 0n || estimatedGas > review.gasLimit || quantity(block?.gasLimit, 'block gas limit') < review.gasLimit) {
    throw new Error('The transaction estimate changed. Review the app request again.')
  }
  if (balance < review.maximumDebit) throw new Error('The wallet balance changed and no longer covers this transaction.')
  if (review.fee.type === 0) {
    const gasPrice = await rpc.read('evm', 'eth_gasPrice', [], value => quantity(value, 'gas price'), false, false, review.network)
    if (gasPrice > review.fee.gasPrice) throw new Error('The network fee changed. Review the app request again.')
  } else {
    const baseFee = quantity(block?.baseFeePerGas, 'base fee')
    if (baseFee > review.fee.maxFeePerGas) throw new Error('The network fee changed. Review the app request again.')
  }
}

export type WalletConnectTxJournalRecord = Readonly<{
  topic: string
  requestId: string
  requestDigest: string
  transactionHash: string
  chain: string
  from: string
  to?: string
  value: string
  dataHash: string
  createdAt: number
  status: 'pending' | 'accepted' | 'unknown'
}>
export type WalletConnectTxJournalStorage = Pick<Storage, 'getItem' | 'setItem'>
const legacyTxJournalKey = 'pdao-walletconnect-transaction-journal-v1'
const txJournalPrefix = 'pdao-walletconnect-transaction-journal-v2:'
const retiredTopicPrefix = 'pdao-walletconnect-retired-topics-v1:'
const maxJournalRows = 500
const maxJournalBytes = 1_000_000
const maxRetiredTopics = 5_000
const stalePendingJournalMs = 5 * 60 * 1000
const inFlightWalletConnectBroadcasts = new Set<string>()

function journalRowKey(key: string, topic: string, requestId: string | number) {
  return `${key}\u0000${topic}\u0000${String(requestId)}`
}

function journalKey(walletScope?: string) {
  if (walletScope === undefined || walletScope === 'legacy') return legacyTxJournalKey
  if (typeof walletScope !== 'string' || walletScope.length < 1 || walletScope.length > 256) {
    throw new Error('The app transaction wallet reference is invalid.')
  }
  return `${txJournalPrefix}${encodeURIComponent(walletScope)}`
}

function retiredTopicsKey(walletScope?: string) {
  if (walletScope === undefined || walletScope === 'legacy') return `${retiredTopicPrefix}legacy`
  if (typeof walletScope !== 'string' || walletScope.length < 1 || walletScope.length > 256) {
    throw new Error('The app transaction wallet reference is invalid.')
  }
  return `${retiredTopicPrefix}${encodeURIComponent(walletScope)}`
}

function readRetiredTopics(storage: WalletConnectTxJournalStorage, key: string): Record<string, true> {
  const raw = storage.getItem(key)
  if (raw === null) return {}
  if (raw.length > maxJournalBytes) throw new Error('The saved app connection history is too large to read safely.')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('The saved app connection history could not be read safely.') }
  const envelope = asRecord(parsed)
  const topics = asRecord(envelope?.topics)
  if (envelope?.version !== 1 || !topics || Object.keys(topics).length > maxRetiredTopics) {
    throw new Error('The saved app connection history has an unsupported format.')
  }
  const clean = Object.create(null) as Record<string, true>
  for (const [topic, retired] of Object.entries(topics)) {
    if (!topic || topic.length > 128 || retired !== true) {
      throw new Error('The saved app connection history contains an invalid entry.')
    }
    clean[topic] = true
  }
  return clean
}

/** Persist protocol-confirmed deletion so another wallet tab cannot sign a stale request. */
export function retireWalletConnectSessionTopic(
  storage: WalletConnectTxJournalStorage,
  topic: string,
  walletScope?: string,
): void {
  if (typeof topic !== 'string' || topic.length < 1 || topic.length > 128) throw new Error('The app connection reference is invalid.')
  const key = retiredTopicsKey(walletScope)
  const topics = readRetiredTopics(storage, key)
  topics[topic] = true
  if (Object.keys(topics).length > maxRetiredTopics) throw new Error('The saved app connection history is full and cannot be cleared safely.')
  persistRetiredTopics(storage, topics, key)
}

function persistRetiredTopics(storage: WalletConnectTxJournalStorage, topics: Record<string, true>, key: string) {
  storage.setItem(key, JSON.stringify({ version: 1, topics }))
}

/** Check the shared retirement marker immediately before handling a session request. */
export function isWalletConnectSessionTopicRetired(
  storage: WalletConnectTxJournalStorage,
  topic: string,
  walletScope?: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(readRetiredTopics(storage, retiredTopicsKey(walletScope)), topic)
}

function readTransactionJournal(storage: WalletConnectTxJournalStorage, key = legacyTxJournalKey): WalletConnectTxJournalRecord[] {
  const raw = storage.getItem(key)
  if (raw === null) return []
  if (raw.length > maxJournalBytes) throw new Error('The saved app transaction history is too large to read safely.')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('The saved app transaction history could not be read safely.') }
  const envelope = asRecord(parsed)
  if (envelope?.version !== 1 || !Array.isArray(envelope.records) || envelope.records.length > maxJournalRows) {
    throw new Error('The saved app transaction history has an unsupported format.')
  }
  return envelope.records.map((row): WalletConnectTxJournalRecord => {
    const value = asRecord(row)
    if (!value || typeof value.topic !== 'string' || value.topic.length > 128 ||
        typeof value.requestId !== 'string' || value.requestId.length > 128 ||
        typeof value.requestDigest !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value.requestDigest) ||
        typeof value.transactionHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value.transactionHash) ||
        typeof value.chain !== 'string' || !Object.values(chainReferences).includes(value.chain) ||
        typeof value.from !== 'string' || !/^0x[0-9a-f]{40}$/i.test(value.from) ||
        (value.to !== undefined && (typeof value.to !== 'string' || !/^0x[0-9a-f]{40}$/i.test(value.to))) ||
        typeof value.value !== 'string' || !/^(?:0|[1-9]\d{0,77})$/.test(value.value) ||
        typeof value.dataHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value.dataHash) ||
        typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) ||
        !['pending', 'accepted', 'unknown'].includes(String(value.status))) {
      throw new Error('The saved app transaction history contains an invalid entry.')
    }
    return value as unknown as WalletConnectTxJournalRecord
  })
}

function persistTransactionJournal(storage: WalletConnectTxJournalStorage, rows: WalletConnectTxJournalRecord[], key = legacyTxJournalKey) {
  storage.setItem(key, JSON.stringify({ version: 1, records: rows }))
}

export function findWalletConnectTransactionJournal(
  storage: WalletConnectTxJournalStorage,
  topic: string,
  requestId: string | number,
  digest: string,
  walletScope?: string,
): WalletConnectTxJournalRecord | undefined {
  const key = journalKey(walletScope)
  let existing = readTransactionJournal(storage, key).find(row => row.topic === topic && row.requestId === String(requestId))
  // The previous version kept a shared journal. Consult it during migration,
  // but never let one wallet prune another wallet's records.
  if (!existing && key !== legacyTxJournalKey) {
    existing = readTransactionJournal(storage, legacyTxJournalKey).find(row => row.topic === topic && row.requestId === String(requestId))
  }
  if (existing && existing.requestDigest !== digest) {
    throw new Error('This app reused a request ID for a different transaction. No second transaction was sent.')
  }
  return existing
}

/**
 * Retire only topics explicitly marked deleted by WalletConnect. An empty
 * active-session list in one tab is not proof that another tab has stopped
 * processing the same topic. Keep a pending record for five minutes to cover a
 * crash or a broadcast still settling in another tab.
 */
export function pruneWalletConnectTransactionJournal(
  storage: WalletConnectTxJournalStorage,
  walletScope?: string,
): number {
  const key = journalKey(walletScope)
  const retiredKey = retiredTopicsKey(walletScope)
  const now = Date.now()
  const retiredTopics = readRetiredTopics(storage, retiredKey)
  const originalRows = readTransactionJournal(storage, key)
  let agedPending = false
  const rows = originalRows.map(row => {
    const activeBroadcast = inFlightWalletConnectBroadcasts.has(journalRowKey(key, row.topic, row.requestId))
    if (row.status === 'pending' && !activeBroadcast && now - row.createdAt >= stalePendingJournalMs) {
      agedPending = true
      return { ...row, status: 'unknown' as const }
    }
    return row
  })
  // A live broadcast may outlast the session-delete event. After the broadcast
  // settles, unknown/accepted rows for that retired topic are safe to prune.
  const retained = rows.filter(row => {
    const activeBroadcast = inFlightWalletConnectBroadcasts.has(journalRowKey(key, row.topic, row.requestId))
    const retired = Object.prototype.hasOwnProperty.call(retiredTopics, row.topic)
    if (!retired) return true
    if (activeBroadcast) return true
    return row.status === 'pending' && now - row.createdAt < stalePendingJournalMs
  })
  const removed = originalRows.length - retained.length
  if (removed > 0 || agedPending) persistTransactionJournal(storage, retained, key)
  return removed
}

export function beginWalletConnectTransactionJournal(
  storage: WalletConnectTxJournalStorage,
  topic: string,
  requestId: string | number,
  review: WalletConnectEvmReview,
  transactionHash: string,
  walletScope?: string,
): { record: WalletConnectTxJournalRecord; reused: boolean } {
  const key = journalKey(walletScope)
  const rows = readTransactionJournal(storage, key)
  const id = String(requestId)
  if (!topic || topic.length > 128 || id.length > 128 || !/^0x[0-9a-f]{64}$/i.test(review.requestDigest)) {
    throw new Error('The app transaction reference is invalid.')
  }
  const existing = findWalletConnectTransactionJournal(storage, topic, id, review.requestDigest, walletScope)
  if (existing) {
    return { record: existing, reused: true }
  }
  if (rows.length >= maxJournalRows) throw new Error('Too many recent app requests. Let any current send finish, then disconnect an app connection and reconnect to continue.')
  const record: WalletConnectTxJournalRecord = {
    topic, requestId: id, requestDigest: review.requestDigest, transactionHash, chain: chainReferences[review.network], from: review.from,
    ...(review.to && { to: review.to }), value: review.value.toString(), dataHash: keccak256(review.data),
    createdAt: Date.now(), status: 'pending',
  }
  persistTransactionJournal(storage, [...rows, record], key)
  return { record, reused: false }
}

export function updateWalletConnectTransactionJournal(
  storage: WalletConnectTxJournalStorage,
  topic: string,
  requestId: string | number,
  status: WalletConnectTxJournalRecord['status'],
  walletScope?: string,
) {
  const id = String(requestId)
  const key = journalKey(walletScope)
  const rows = readTransactionJournal(storage, key)
  const index = rows.findIndex(row => row.topic === topic && row.requestId === id)
  if (index < 0) throw new Error('The transaction reference could not be saved.')
  const next = [...rows]
  if (next[index].status !== 'pending') return
  next[index] = { ...next[index], status }
  persistTransactionJournal(storage, next, key)
}

export async function submitWalletConnectEvmTransaction(options: {
  rpc: NativeRpc
  review: WalletConnectEvmReview
  wallet: WalletRecord
  topic: string
  requestId: string | number
  storage: WalletConnectTxJournalStorage
  passphrase?: string
  assertRequestLive: () => void
}): Promise<{ transactionHash: string; status: 'accepted' | 'unknown'; reused: boolean }> {
  options.assertRequestLive()
  const walletScope = options.wallet.id
  if (isWalletConnectSessionTopicRetired(options.storage, options.topic, walletScope)) {
    throw new Error('This app connection has ended. Reconnect the app before approving another request.')
  }
  const prior = findWalletConnectTransactionJournal(options.storage, options.topic, options.requestId, options.review.requestDigest, walletScope)
  if (prior) return {
    transactionHash: prior.transactionHash,
    status: prior.status === 'accepted' ? 'accepted' : 'unknown',
    reused: true,
  }
  await assertWalletConnectReviewCurrent(options.rpc, options.review)
  options.assertRequestLive()
  const wire = await signNativeEvmTransaction(options.wallet, options.passphrase, options.review.transaction)
  options.assertRequestLive()
  if (isWalletConnectSessionTopicRetired(options.storage, options.topic, walletScope)) {
    throw new Error('This app connection has ended. Reconnect the app before approving another request.')
  }
  const transactionHash = verifyWalletConnectEvmSignature(options.review, wire)
  const journal = beginWalletConnectTransactionJournal(options.storage, options.topic, options.requestId, options.review, transactionHash, walletScope)
  if (journal.reused) return {
    transactionHash: journal.record.transactionHash,
    status: journal.record.status === 'accepted' ? 'accepted' : 'unknown',
    reused: true,
  }
  const key = journalKey(walletScope)
  const rowKey = journalRowKey(key, options.topic, options.requestId)
  inFlightWalletConnectBroadcasts.add(rowKey)
  try {
    const acknowledged = await options.rpc.broadcastEvmRawTransaction(options.review.network, wire)
    if (acknowledged.toLowerCase() !== transactionHash.toLowerCase()) throw new Error('The network returned a different transaction reference.')
    updateWalletConnectTransactionJournal(options.storage, options.topic, options.requestId, 'accepted', walletScope)
    return { transactionHash, status: 'accepted', reused: false }
  } catch {
    // The signed reference is durable. Never retry a broadcast whose outcome may be unknown.
    updateWalletConnectTransactionJournal(options.storage, options.topic, options.requestId, 'unknown', walletScope)
    return { transactionHash, status: 'unknown', reused: false }
  } finally {
    inFlightWalletConnectBroadcasts.delete(rowKey)
  }
}
