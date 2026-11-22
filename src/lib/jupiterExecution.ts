import {
  decodeJupiterTransaction, describeJupiterPriceReview, jupiterReceiptKey, normalizeJupiterExecution, readJupiterChainStatus, readJupiterReceipt,
  saveJupiterReceipt, verifySignedJupiterOrder,
  type JupiterIntent, type JupiterProviderResult, type JupiterReceipt,
} from './jupiterOrder'
import type { InspectedSwap } from './solanaTransactionSecurity'
import type { PreparedSolanaTransaction } from './walletVault'

type ReceiptConnection = Parameters<typeof readJupiterChainStatus>[0]
type ExecuteLock = <T>(action: () => Promise<T>) => Promise<T>
const executeUrl = 'https://api.jup.ag/swap/v2/execute'
const unknown: JupiterProviderResult = {
  state: 'unknown', detail: 'Submission status is unknown. Checking the original signature on Solana.',
}

export async function withJupiterExecutionLock<T>(action: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks
  if (!locks) throw new Error('This browser cannot coordinate swap approvals across wallet windows.')
  return locks.request(jupiterReceiptKey, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('Another swap approval is already in progress.')
    return action()
  })
}

function readSavedReceipt(raw: string | null) {
  if (raw === null) return null
  const receipt = readJupiterReceipt({ getItem: () => raw })
  if (!receipt) throw new Error('The saved swap receipt could not be read. Verify the previous trade before continuing.')
  return receipt
}

async function submitOnce(request: typeof fetch, signedTransaction: string, order: JupiterIntent, signature: string) {
  try {
    const response = await request(executeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ signedTransaction, requestId: order.requestId, lastValidBlockHeight: order.lastValidBlockHeight }),
      signal: AbortSignal.timeout(20_000), redirect: 'error', credentials: 'omit', cache: 'no-store',
    })
    if (response.status === 401 || response.status === 403)
      return { state: 'failed', detail: 'Jupiter refused keyless authorization. Checking the saved Solana signature.' } as const
    if (response.status === 429)
      return { state: 'failed', detail: 'Jupiter rate-limited submission. Checking the saved Solana signature.' } as const
    if (response.status >= 500 || response.status === 408 || response.status === 409 || response.status === 425) return unknown
    const body: unknown = await response.json()
    if (body && typeof body === 'object' && 'code' in body && (body.code === -1001 || body.code === -2001)) return unknown
    if (response.status === 400 || response.status === 422)
      return { state: 'failed', detail: 'Jupiter refused the transaction payload. Checking the saved Solana signature.' } as const
    return normalizeJupiterExecution(body, response.ok, signature)
  } catch {
    return unknown
  }
}

export async function executeJupiterSwap({
  order, inspection, connection, storage, assertCurrent, reinspect, sign, onReceipt,
  request = fetch, withLock = withJupiterExecutionLock,
}: {
  order: JupiterIntent
  inspection: InspectedSwap
  connection: ReceiptConnection
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  assertCurrent(): void
  reinspect(transaction: ReturnType<typeof decodeJupiterTransaction>): Promise<InspectedSwap>
  sign(transaction: PreparedSolanaTransaction): Promise<string>
  onReceipt(receipt: JupiterReceipt): void
  request?: typeof fetch
  withLock?: ExecuteLock
}): Promise<JupiterProviderResult> {
  return withLock(async () => {
    const current = () => {
      assertCurrent()
      if (Date.now() >= order.expiresAt) throw new Error('This Jupiter order expired. Request a fresh quote.')
    }
    current()
    if (!/^[\x21-\x7e]{1,128}$/.test(order.requestId) ||
        !/^[1-9]\d{0,19}$/.test(order.lastValidBlockHeight) || BigInt(order.lastValidBlockHeight) > (1n << 64n) - 1n) {
      throw new Error('The Jupiter order is missing valid execution details. Request a fresh quote.')
    }
    const priceReview = describeJupiterPriceReview(order)
    const previous = readSavedReceipt(storage.getItem(jupiterReceiptKey))
    if (previous) {
      if (previous.messageHash === inspection.messageHash) {
        onReceipt(previous)
        throw new Error('This transaction was already recorded. Check its Solana status.')
      }
      const status = await readJupiterChainStatus(connection, previous)
      if (status !== 'finalized' && status !== 'failed' && status !== 'expired') {
        onReceipt(previous)
        throw new Error('A previous swap is awaiting a Solana chain check.')
      }
      current()
    }

    const transaction = decodeJupiterTransaction(order.transactionBase64)
    const checked = await reinspect(transaction)
    if (checked.messageHash !== inspection.messageHash || checked.maxNetworkFee !== inspection.maxNetworkFee ||
        checked.maxAccountRent !== inspection.maxAccountRent) throw new Error('The reviewed transaction or fees changed.')
    current()
    const signed = await sign({ transactionBase64: order.transactionBase64, version: 'v0', requiredSigners: [order.payer] })
    current()
    const signature = await verifySignedJupiterOrder(signed, order, inspection.messageHash)
    const blockhash = transaction.message.recentBlockhash
    if (previous?.signature === signature) {
      onReceipt(previous)
      throw new Error('This transaction was already recorded. Check its Solana status.')
    }
    const [blockhashStatus, blockHeight] = await Promise.all([
      connection.isBlockhashValid(blockhash, { commitment: 'confirmed' }),
      connection.getBlockHeight('confirmed'),
    ])
    if (!blockhashStatus.value || blockHeight > BigInt(order.lastValidBlockHeight))
      throw new Error('The signed transaction blockhash expired. Request a new quote.')
    current()
    const priorValue = storage.getItem(jupiterReceiptKey)
    const concurrent = readSavedReceipt(priorValue)
    if (concurrent && concurrent.signature !== previous?.signature) {
      onReceipt(concurrent)
      throw new Error('A previous swap is awaiting a Solana chain check.')
    }
    const receipt = { signature, blockhash, lastValidBlockHeight: order.lastValidBlockHeight, messageHash: inspection.messageHash, priceReview }
    saveJupiterReceipt(storage, receipt)
    if (storage.getItem(jupiterReceiptKey) !== JSON.stringify(receipt)) throw new Error('Could not save the transaction receipt.')
    try {
      current()
    } catch (error) {
      if (priorValue === null) storage.removeItem(jupiterReceiptKey)
      else storage.setItem(jupiterReceiptKey, priorValue)
      throw error
    }
    const submitted = submitOnce(request, signed, order, signature)
    onReceipt(receipt)
    return submitted
  })
}
