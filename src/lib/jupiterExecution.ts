import {
  decodeJupiterTransaction, describeJupiterPriceReview, jupiterReceiptKey, readJupiterChainStatus, readJupiterReceipt,
  saveJupiterReceipt, verifySignedJupiterOrder,
  type JupiterIntent, type JupiterProviderResult, type JupiterReceipt,
} from './jupiterOrder'
import { Buffer } from 'buffer'
import type { InspectedSwap } from './solanaTransactionSecurity'
import type { PreparedSolanaTransaction } from './walletVault'
import { assertNewSwapSignature, checkPriorSwap } from './swapReceiptHistory'

type ReceiptConnection = Parameters<typeof readJupiterChainStatus>[0] & Pick<import('@solana/web3.js').Connection, 'sendRawTransaction' | 'simulateTransaction'>
type ExecuteLock = <T>(action: () => Promise<T>) => Promise<T>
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

async function submitOnce(connection: ReceiptConnection, signedTransaction: string, signature: string) {
  try {
    const acceptedSignature = await connection.sendRawTransaction(Buffer.from(signedTransaction, 'base64'), {
      skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0n,
    })
    if (acceptedSignature === signature)
      return { state: 'accepted', detail: 'Alchemy accepted the wallet-signed transaction. Checking Solana independently.' } as const
    return { state: 'unknown', detail: 'The RPC provider returned a different signature. Checking the wallet-signed transaction.' } as const
  } catch {
    return unknown
  }
}

export async function executeJupiterSwap({
  order, inspection, connection, storage, assertCurrent, reinspect, beforeSign, sign, onReceipt,
  acknowledgedSignature, withLock = withJupiterExecutionLock,
}: {
  order: JupiterIntent
  inspection: InspectedSwap
  connection: ReceiptConnection
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  assertCurrent(): void
  reinspect(transaction: ReturnType<typeof decodeJupiterTransaction>): Promise<InspectedSwap>
  beforeSign?(): Promise<void> | void
  sign(transaction: PreparedSolanaTransaction): Promise<string>
  onReceipt(receipt: JupiterReceipt): void
  acknowledgedSignature?: string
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
    const transaction = decodeJupiterTransaction(order.transactionBase64)
    const blockhash = transaction.message.recentBlockhash
    await checkPriorSwap(storage, jupiterReceiptKey, previous, inspection.messageHash, blockhash, acknowledgedSignature,
      receipt => readJupiterChainStatus(connection, receipt), onReceipt)
    current()

    const checked = await reinspect(transaction)
    if (checked.messageHash !== inspection.messageHash || checked.maxNetworkFee !== inspection.maxNetworkFee ||
        checked.maxAccountRent !== inspection.maxAccountRent) throw new Error('The reviewed transaction or fees changed.')
    current()
    const simulation = await connection.simulateTransaction(transaction, {
      commitment: 'confirmed', sigVerify: false, innerInstructions: true,
    })
    if (simulation.value.err !== null)
      throw new Error('The swap did not pass a fresh Solana simulation. PDAO did not request a signature. Refresh the quote and try again.')
    current()
    await beforeSign?.()
    current()
    const signed = await sign({ transactionBase64: order.transactionBase64, version: 'v0', requiredSigners: [order.payer] })
    current()
    const signature = await verifySignedJupiterOrder(signed, order, inspection.messageHash)
    assertNewSwapSignature(storage, jupiterReceiptKey, signature, previous)
    const [blockhashStatus, blockHeight] = await Promise.all([
      connection.isBlockhashValid(blockhash, { commitment: 'confirmed' }),
      connection.getBlockHeight('confirmed'),
    ])
    if (!blockhashStatus.value || blockHeight > BigInt(order.lastValidBlockHeight))
      throw new Error('The signed transaction blockhash expired. Request a new quote.')
    current()
    const priorValue = storage.getItem(jupiterReceiptKey)
    const concurrent = readSavedReceipt(priorValue)
    if (concurrent?.signature !== previous?.signature) {
      if (concurrent) onReceipt(concurrent)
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
    const submitted = submitOnce(connection, signed, signature)
    onReceipt(receipt)
    return submitted
  })
}
