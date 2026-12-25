import { verifyAsync } from '@noble/ed25519'
import { PACKET_DATA_SIZE, PublicKey, VersionedTransaction, type Connection, type VersionedTransactionResponse } from '@solana/web3.js'
import bs58 from 'bs58'
import { parseTradePriceReview, type TradePriceReview } from './executionPrice.ts'
import { CLASSIC_TOKEN_PROGRAM, decodeSwapMint, TOKEN_2022_PROGRAM, type SwapTokenProgram } from './swapMint.ts'
import { MAX_SWAP_SLIPPAGE_BPS } from './swapAmounts.ts'
import { PDAO_JUPITER_FEE_BPS } from './jupiterPlatformFee.ts'
import { PDAO_SWAP_OFFER_END_AT } from './pdaoSwapFeePolicy.ts'
export { CLASSIC_TOKEN_PROGRAM } from './swapMint.ts'

export const SOL_MINT = 'So11111111111111111111111111111111111111112'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const JUPITER_REVIEW_MS = 60_000
export const MAX_JUPITER_PRIORITY_LAMPORTS = 1_000_000
const MAX_PLATFORM_FEE_BPS = 100
const MAX_U64 = (1n << 64n) - 1n
const verifiedMint: unique symbol = Symbol('verified SPL mint')
export type VerifiedSwapMint = Readonly<{ mint: string; decimals: number; program: SwapTokenProgram; [verifiedMint]: true }>

export async function readJupiterSwapMint(connection: Pick<Connection, 'getAccountInfo'>, mint: string): Promise<VerifiedSwapMint> {
  const key = new PublicKey(mint)
  if (key.toBase58() !== mint || mint === SOL_MINT) throw new Error('Choose a Solana token mint other than wrapped SOL.')
  const account = await connection.getAccountInfo(key, 'confirmed')
  if (!account || account.executable) throw new Error('This address is not a classic SPL token mint or a supported Token-2022 mint.')
  const decoded = decodeSwapMint(key, account.owner.toBase58(), account.data)
  return Object.freeze({ mint, ...decoded, [verifiedMint]: true as const })
}

export type SwapSelection = Readonly<{
  payer: string
  inputMint: string
  outputMint: string
  inputAmount: bigint
  slippageBps: number
  inputToken?: VerifiedSwapMint
  outputToken?: VerifiedSwapMint
  inputLabel?: string
  outputLabel?: string
  /** @deprecated Use inputToken/outputToken for new pair selections. */
  token?: VerifiedSwapMint
}>

export function jupiterSwapToken(selection: SwapSelection, mint?: string): { mint: string; decimals: number; program: SwapTokenProgram } {
  const candidates = [selection.inputToken, selection.outputToken, selection.token].filter(
    (token): token is VerifiedSwapMint => Boolean(token),
  )
  const nonNative = [selection.inputMint, selection.outputMint].filter(address => address !== SOL_MINT)
  const target = mint ?? (nonNative.length === 1 ? nonNative[0] : undefined)
  if (!target || target === SOL_MINT || !nonNative.includes(target))
    throw new Error('Select distinct Solana Mainnet tokens for this swap.')
  const verified = candidates.find(token => token.mint === target)
  if (verified) {
    if (verified[verifiedMint] !== true) throw new Error('The selected token mint was not verified.')
    return verified
  }
  // Preserve the original SOL/USDC selection shape for saved receipts and existing callers.
  if (target === USDC_MINT && candidates.length === 0)
    return { mint: USDC_MINT, decimals: 6, program: CLASSIC_TOKEN_PROGRAM }
  throw new Error('Verify both selected SPL token mints before requesting a swap.')
}

export type JupiterIntent = SwapSelection & Readonly<{
  transactionBase64: string
  requestId: string
  lastValidBlockHeight: string
  expiresAt: number
  quotedOutput: bigint
  minimumOutput: bigint
  platformFeeBps: number
  feeMint: string | null
  feeAccount: string | null
  maxSignatureFee: bigint
  maxPriorityFee: bigint
  intermediateMints?: readonly string[]
}>

export function describeJupiterPriceReview(intent: JupiterIntent): TradePriceReview {
  const inputDecimals = intent.inputMint === SOL_MINT ? 9 : jupiterSwapToken(intent, intent.inputMint).decimals
  const outputDecimals = intent.outputMint === SOL_MINT ? 9 : jupiterSwapToken(intent, intent.outputMint).decimals
  const review = parseTradePriceReview({
    inputMint: intent.inputMint,
    outputMint: intent.outputMint,
    inputDecimals,
    outputDecimals,
    inputLabel: intent.inputLabel ?? (intent.inputMint === SOL_MINT ? 'SOL' : intent.inputMint === USDC_MINT ? 'USDC' : 'Selected token'),
    outputLabel: intent.outputLabel ?? (intent.outputMint === SOL_MINT ? 'SOL' : intent.outputMint === USDC_MINT ? 'USDC' : 'Selected token'),
    inputUnits: intent.inputAmount.toString(),
    expectedOutputUnits: intent.quotedOutput.toString(),
    minimumOutputUnits: intent.minimumOutput.toString(),
  })
  if (!review) throw new Error('The execution price could not be reviewed for this order.')
  return review
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function units(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > MAX_U64)
    throw new Error(`Invalid ${label} in Jupiter order.`)
  return BigInt(value)
}

function integer(value: unknown, max: number, label: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new Error(`Unsupported ${label} in Jupiter order.`)
  return value
}

export function readJupiterIntent(body: unknown, selection: SwapSelection, requestedAt: number, expectedPlatformFeeBps?: number): JupiterIntent {
  if (selection.inputMint === selection.outputMint) throw new Error('Choose two different tokens.')
  if (selection.inputMint !== SOL_MINT) jupiterSwapToken(selection, selection.inputMint)
  if (selection.outputMint !== SOL_MINT) jupiterSwapToken(selection, selection.outputMint)
  const row = record(body)
  const { payer, inputMint, outputMint, inputAmount } = selection
  if (typeof row.transaction !== 'string' || !row.transaction || typeof row.requestId !== 'string' || !row.requestId.trim())
    throw new Error(typeof row.errorMessage === 'string' ? row.errorMessage : 'Jupiter did not return a signable order.')
  if (row.router !== 'metis' || row.swapMode !== 'ExactIn' || row.gasless === true ||
      row.signatureFeePayer !== payer || [row.prioritizationFeePayer, row.rentFeePayer].some(value => value != null && value !== payer))
    throw new Error('Trade requires a wallet-paid Metis ExactIn order.')
  if (row.taker !== payer || row.inputMint !== inputMint || row.outputMint !== outputMint ||
      inputAmount <= 0n || units(row.inAmount, 'input amount') !== inputAmount)
    throw new Error('Jupiter order does not match the selected wallet, assets and amount.')
  const quotedOutput = units(row.outAmount, 'estimated output')
  const minimumOutput = units(row.otherAmountThreshold, 'minimum output')
  const slippageBps = integer(row.slippageBps, MAX_SWAP_SLIPPAGE_BPS, 'slippage')
  if (slippageBps !== selection.slippageBps)
    throw new Error('Jupiter returned a different slippage limit. Request a fresh quote.')
  const signedMinimumOutput = quotedOutput * BigInt(10_000 - slippageBps) / 10_000n
  if (minimumOutput === 0n || signedMinimumOutput === 0n)
    throw new Error('The minimum received rounds to zero at this amount and price tolerance. Review the amount or tolerance before requesting another quote.')
  // The provider threshold can differ by one unit from the Jupiter instruction's
  // enforceable floor. The instruction's output amount and slippage fields
  // determine the floor. Use
  // that exact floor in the review even if the provider threshold rounds up or
  // down. inspectRoute independently decodes the serialized instruction and
  // verifies it cannot deliver less than this reviewed amount.
  if (minimumOutput > quotedOutput)
    throw new Error('Jupiter returned a minimum above its quoted output. Request a fresh quote.')
  const platformFeeBps = integer(row.feeBps, MAX_PLATFORM_FEE_BPS, 'swap fee')
  const platform = record(row.platformFee)
  if ((expectedPlatformFeeBps !== undefined &&
       (![0, PDAO_JUPITER_FEE_BPS].includes(expectedPlatformFeeBps) || platformFeeBps !== expectedPlatformFeeBps)) ||
      (platform.feeBps ?? 0) !== platformFeeBps ||
      (platformFeeBps !== 0 && ((row.feeMint !== inputMint && row.feeMint !== outputMint) || platform.feeMint !== row.feeMint)))
    throw new Error('Jupiter returned an unsupported fee breakdown or fee asset.')
  let feeAccount: string | null = null
  if (platformFeeBps === PDAO_JUPITER_FEE_BPS) {
    if (row.feeMint !== outputMint) throw new Error('PDAO swap fees must be collected in the output token.')
    if (typeof row.feeAccount !== 'string') throw new Error('Jupiter did not return PDAO\'s reviewed swap-fee account.')
    try {
      feeAccount = new PublicKey(row.feeAccount).toBase58()
      if (feeAccount !== row.feeAccount) throw Error()
    } catch { throw new Error('Jupiter returned an invalid PDAO swap-fee account.') }
  }
  const lastValidBlockHeight = typeof row.lastValidBlockHeight === 'number'
    ? String(integer(row.lastValidBlockHeight, Number.MAX_SAFE_INTEGER, 'last valid block height')) : row.lastValidBlockHeight
  if (units(lastValidBlockHeight, 'last valid block height') === 0n) throw new Error('Jupiter order has no valid block height.')
  let intermediateMints: readonly string[] | undefined
  if ([selection.inputToken, selection.outputToken, selection.token].some(token => token?.program === TOKEN_2022_PROGRAM) && Array.isArray(row.routePlan)) {
    const legs = row.routePlan.map(step => record(record(step).swapInfo))
    const inputs = new Set(legs.map(leg => leg.inputMint))
    const intermediate = new Set(legs.map(leg => leg.outputMint).filter((mint): mint is string =>
      typeof mint === 'string' && mint !== inputMint && mint !== outputMint && inputs.has(mint)))
    if (intermediate.size > 2) throw new Error('This route uses too many intermediate token accounts.')
    intermediateMints = Object.freeze([...intermediate].map(mint => new PublicKey(mint).toBase58()))
  }
  return Object.freeze({
    ...selection, transactionBase64: row.transaction, requestId: row.requestId, lastValidBlockHeight: lastValidBlockHeight as string,
    expiresAt: requestedAt + JUPITER_REVIEW_MS, quotedOutput, minimumOutput: signedMinimumOutput, slippageBps, platformFeeBps,
    feeMint: platformFeeBps === 0 ? null : row.feeMint as string, feeAccount, intermediateMints,
    maxSignatureFee: BigInt(integer(row.signatureFeeLamports, 5_000, 'signature fee')),
    maxPriorityFee: BigInt(integer(row.prioritizationFeeLamports, MAX_JUPITER_PRIORITY_LAMPORTS, 'priority fee')),
  })
}

export function assertJupiterReviewCurrent(intent: JupiterIntent, selection: SwapSelection, now = Date.now()) {
  if (now >= intent.expiresAt) throw new Error('This Jupiter order expired. Request a fresh quote.')
  if (intent.platformFeeBps === 0 && now >= PDAO_SWAP_OFFER_END_AT)
    throw new Error('The Christmas offer has ended. Request a fresh quote with the current PDAO fee.')
  if (intent.payer !== selection.payer || intent.inputMint !== selection.inputMint ||
      intent.outputMint !== selection.outputMint || intent.inputAmount !== selection.inputAmount ||
      intent.slippageBps !== selection.slippageBps || intent.inputToken !== selection.inputToken ||
      intent.outputToken !== selection.outputToken || intent.token !== selection.token ||
      intent.inputLabel !== selection.inputLabel || intent.outputLabel !== selection.outputLabel)
    throw new Error('The wallet or swap selection changed. Request a fresh quote.')
}

export function decodeJupiterTransaction(base64: string) {
  if (base64.length > 4 * Math.ceil(PACKET_DATA_SIZE / 3)) throw new Error('Jupiter transaction exceeds Solana packet size.')
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  if (bytes.length > PACKET_DATA_SIZE) throw new Error('Jupiter transaction exceeds Solana packet size.')
  const transaction = VersionedTransaction.deserialize(bytes)
  if (transaction.version !== 0 || btoa(String.fromCharCode(...transaction.serialize())) !== base64)
    throw new Error('Trade requires a canonical Solana v0 transaction.')
  return transaction
}

export async function jupiterMessageHash(transaction: VersionedTransaction) {
  const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(transaction.message.serialize()))
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function verifySignedJupiterOrder(base64: string, intent: JupiterIntent, messageHash: string) {
  const transaction = decodeJupiterTransaction(base64)
  const [payer] = transaction.message.staticAccountKeys
  const [signature] = transaction.signatures
  if (await jupiterMessageHash(transaction) !== messageHash || payer?.toBase58() !== intent.payer ||
      transaction.signatures.length !== 1 || !signature?.some(byte => byte !== 0) ||
      !await verifyAsync(signature, transaction.message.serialize(), payer.toBytes(), { zip215: false }))
    throw new Error('The wallet did not return a valid signature for the reviewed order.')
  return bs58.encode(signature)
}

export type JupiterProviderResult = Readonly<{ state: 'unknown' | 'accepted' | 'failed'; detail: string }>
export type JupiterChainState = 'pending' | 'confirmed' | 'finalized' | 'failed' | 'expired' | 'unavailable'
type Blockhash = Parameters<Connection['isBlockhashValid']>[0]
export type JupiterReceipt = Readonly<{
  signature: string; blockhash: Blockhash; lastValidBlockHeight: string; messageHash?: string; priceReview?: TradePriceReview
}>
export const jupiterReceiptKey = 'pdao-jupiter-swap-receipt-v1'

export function readJupiterReceipt(storage?: Pick<Storage, 'getItem'>): JupiterReceipt | null {
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(jupiterReceiptKey)
    if (!raw) return null
    const row = record(JSON.parse(raw))
    if (typeof row.signature !== 'string' || row.signature.length > 88 || bs58.decode(row.signature).length !== 64 ||
        typeof row.blockhash !== 'string' || row.blockhash.length > 44 || bs58.decode(row.blockhash).length !== 32 ||
        typeof row.lastValidBlockHeight !== 'string' || units(row.lastValidBlockHeight, 'last valid block height') === 0n) return null
    const messageHash = typeof row.messageHash === 'string' && /^[0-9a-f]{64}$/.test(row.messageHash) ? row.messageHash : undefined
    const priceReview = messageHash ? parseTradePriceReview(row.priceReview) : null
    return {
      signature: row.signature, blockhash: row.blockhash as Blockhash, lastValidBlockHeight: row.lastValidBlockHeight,
      ...(messageHash && { messageHash }),
      ...(priceReview && { priceReview }),
    }
  } catch {
    return null
  }
}

export function saveJupiterReceipt(storage: Pick<Storage, 'setItem'>, receipt: JupiterReceipt) {
  storage.setItem(jupiterReceiptKey, JSON.stringify(receipt))
}

function hasTransactionResult(error: unknown) {
  return error === null || (typeof error === 'string' && error.length > 0) ||
    (typeof error === 'object' && !Array.isArray(error) && Object.keys(error).length === 1)
}

export async function verifyFinalizedSwapReceipt(receipt: JupiterReceipt, response: VersionedTransactionResponse | null) {
  const message = response?.transaction.message, meta = response?.meta
  if (!response || (response.version !== undefined && response.version !== 0) || message?.version !== 0 || !meta || response.transaction.signatures.length !== 1 ||
      response.transaction.signatures[0] !== receipt.signature || message.recentBlockhash !== receipt.blockhash ||
      message.header.numRequiredSignatures !== 1 || typeof response.slot !== 'bigint' || response.slot < 0n ||
      typeof meta.fee !== 'bigint' || meta.fee < 0n || meta.fee > MAX_U64 || !Array.isArray(meta.preBalances) ||
      !Array.isArray(meta.postBalances) || !meta.preBalances.length || meta.preBalances.length !== meta.postBalances.length ||
      ![...meta.preBalances, ...meta.postBalances].every(n => typeof n === 'bigint' && n >= 0n && n <= MAX_U64) ||
      !hasTransactionResult(meta.err)) {
    throw new Error('Finalized transaction details are unavailable for this receipt.')
  }
  const owner = message.staticAccountKeys[0]
  if (!owner || !await verifyAsync(bs58.decode(receipt.signature), message.serialize(), owner.toBytes(), { zip215: false }))
    throw new Error('The finalized message does not match the wallet signature.')
  if (receipt.messageHash !== undefined && await jupiterMessageHash(new VersionedTransaction(message)) !== receipt.messageHash)
    throw new Error('The finalized message does not match the saved review.')
  return { owner, meta, slot: response.slot }
}

export async function readJupiterChainStatus(
  connection: Pick<Connection, 'getSignatureStatuses' | 'getBlockHeight' | 'isBlockhashValid' | 'getTransaction' | 'getGenesisHash'>,
  receipt: JupiterReceipt,
): Promise<JupiterChainState> {
  const { signature, blockhash, lastValidBlockHeight } = receipt
  try {
    const read = async () => {
      const result = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true }).catch(() => undefined)
      if (!result) return undefined
      const { value } = result
      if (value.length !== 1 || value[0] === undefined || (value[0] && !hasTransactionResult(value[0].err)))
        throw new Error('Incomplete Solana signature status response.')
      return value[0]
    }
    const classify = (status: Awaited<ReturnType<typeof read>>): JupiterChainState => {
      if (!status) return status === undefined ? 'unavailable' : 'pending'
      if (status.err !== null) return status.confirmationStatus === 'finalized' ? 'failed' : 'pending'
      return status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized'
        ? status.confirmationStatus : 'pending'
    }
    const status = await read()
    if (status) return classify(status)
    const height = await connection.getBlockHeight('finalized')
    if (typeof height !== 'bigint' || height < 0n) return 'unavailable'
    if (height <= BigInt(lastValidBlockHeight) ||
        (await connection.isBlockhashValid(blockhash, { commitment: 'confirmed' })).value !== false) return classify(status)
    if (await connection.getGenesisHash() !== '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d') return 'unavailable'
    const [afterExpiry, original] = await Promise.all([
      read(), connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }).catch(() => null),
    ])
    // A pruned RPC can return null for a landed transaction. Expiry only closes its submission window.
    if (!original) {
      if (afterExpiry?.confirmationStatus === 'finalized') return 'unavailable'
      return afterExpiry ? classify(afterExpiry) : 'expired'
    }
    const { meta, slot } = await verifyFinalizedSwapReceipt(receipt, original)
    if (afterExpiry && (afterExpiry.slot !== slot || (afterExpiry.err === null) !== (meta.err === null))) return 'unavailable'
    return meta.err === null ? 'finalized' : 'failed'
  } catch {
    return 'unavailable'
  }
}
