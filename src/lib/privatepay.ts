import { PublicKey, Transaction } from '@solana/web3.js'
import type { PreparedSolanaTransaction } from './walletVault.ts'
import { PRIVATEPAY_ORIGIN, type PrivatePayOrigin } from './exchangeOrigin.ts'

export { PRIVATEPAY_ORIGIN }
export const PRIVATEPAY_RESOURCE = `${PRIVATEPAY_ORIGIN}/services/privatepay-x402`
export const PRIVATEPAY_PROVIDER = 'privatedao-agent-exchange'
export const PRIVATEPAY_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
export const PRIVATEPAY_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const PRIVATEPAY_VALIDATOR = 'MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo'
const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const memoProgram = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')

export type PaymentOwner = { accountScope: string; walletId: string; payer: string }
export type PaymentIntent = { resource: string; providerId: string; amount: string; recipient: string }
export type PaymentAttempt = {
  version: 1
  origin?: PrivatePayOrigin
  owner: PaymentOwner
  intent: PaymentIntent
  nonce: string
  createdAt: number
  requestId?: string
  paymentId?: string
  reviewExpiresAt?: number
  submitted: boolean
  settlementReference?: string
}
export type PaymentAccept = {
  scheme: 'exact-magicblock'
  network: string
  asset: string
  amount: string
  payTo: string
  maxTimeoutSeconds: number
  extra: {
    paymentId: string; merchantId: string; payer: string; resource: string
    cluster: 'mainnet-private'; settlement: 'ephemeral-rollup'; validator: string
    transaction: string; recentBlockhash: string; lastValidBlockHeight: number
    expiresAt: string; paymentFlow: 'upfront'; assetTransferMethod: 'delegated-spl'
    [key: string]: unknown
  }
}
export type PaymentChallenge = {
  x402Version: 2
  resource: { url: string; [key: string]: unknown }
  accepts: [PaymentAccept]
  [key: string]: unknown
}
export type ReviewedPayment = {
  challenge: PaymentChallenge
  requestId: string
  paymentId: string
  expiresAt: number
  signingRequest: PreparedSolanaTransaction
}
export type PaymentProof = {
  x402Version: 2
  resource: PaymentChallenge['resource']
  accepted: PaymentAccept
  payload: { paymentId: string; transaction: string }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid PrivatePAY response.')
  return value as Record<string, unknown>
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}
export function address(value: string): string {
  if (new PublicKey(value).toBase58() !== value) throw new Error('Enter a canonical Solana address.')
  return value
}
// Agent Exchange service checkout limit, expressed in USDC base units.
const serviceMaximum = 1_000_000_000_000n
export function usdcUnits(input: string): string {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/.exec(input.trim())
  if (!match || input.length > 30) throw new Error('Enter a positive USDC amount with at most six decimals.')
  const units = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'))
  if (units < 1n || units > serviceMaximum) throw new Error('USDC amount is outside the supported range.')
  return units.toString()
}
export function formatUsdc(units: string): string {
  const value = BigInt(units)
  return `${value / 1_000_000n}.${String(value % 1_000_000n).padStart(6, '0')}`
}
export function paymentIntent(input: PaymentIntent): PaymentIntent {
  const url = new URL(input.resource.trim())
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || input.resource.length > 2048) {
    throw new Error('The resource must be an HTTPS URL without credentials or a fragment.')
  }
  const providerId = input.providerId.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(providerId)) throw new Error('Enter a valid provider ID.')
  if (!/^[1-9][0-9]{0,19}$/.test(input.amount) || BigInt(input.amount) > serviceMaximum) {
    throw new Error('Invalid USDC base units.')
  }
  return { resource: input.resource.trim(), providerId, amount: input.amount, recipient: address(input.recipient.trim()) }
}
export async function expectedRequestId(attempt: PaymentAttempt): Promise<string> {
  return `pp_${(await paymentDigest({
    resource: attempt.intent.resource, providerId: attempt.intent.providerId,
    amount: attempt.intent.amount, nonce: attempt.nonce,
  })).slice(0, 32)}`
}
async function paymentDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(value))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
}
export type ServiceQuote = { owner: PaymentOwner; intent: PaymentIntent; nonce: string; requestId: string; expiresAt: number }

/** /requirements returns a quote, not the merchant's checkout or a signable transaction. */
export async function reviewServiceQuote(attempt: PaymentAttempt, response: Record<string, unknown>, requestedAt: number): Promise<ServiceQuote> {
  const requestId = await expectedRequestId(attempt)
  const requirements = object(response.requirements)
  const header = typeof response.header === 'string' && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(response.header)))
  if (canonical(header) !== canonical(requirements) || response.request_id !== requestId || requirements.x402Version !== 2
    || !Array.isArray(requirements.accepts) || requirements.accepts.length !== 1) throw new Error('The returned quote does not match this request.')
  const accept = object(requirements.accepts[0])
  const extra = object(accept.extra)
  const pdao = object(response.pdao)
  const { intent, owner, nonce } = attempt
  if (object(requirements.resource).url !== intent.resource || extra.request_id !== requestId
    || extra.provider_commitment !== await paymentDigest(intent.providerId)
    || extra.paymentId !== await paymentDigest({ requestId, payer: owner.payer, resource: intent.resource, providerId: intent.providerId, amount: intent.amount })
    || accept.scheme !== 'exact-magicblock' || accept.asset !== PRIVATEPAY_USDC || accept.network !== PRIVATEPAY_NETWORK
    || accept.payTo !== intent.recipient || accept.amount !== intent.amount || extra.cluster !== 'mainnet-private'
    || extra.settlement !== 'ephemeral-rollup' || extra.paymentFlow !== 'upfront' || extra.pdao_required !== false
    || extra.pdao_benefits_selected !== false || pdao.selected === true || pdao.required === true
    || !Number.isSafeInteger(accept.maxTimeoutSeconds) || Number(accept.maxTimeoutSeconds) < 1 || Number(accept.maxTimeoutSeconds) > 86400) {
    throw new Error('The service quote differs from the selected payer, merchant, amount or payment terms.')
  }
  return { owner: { ...owner }, intent: { ...intent }, nonce, requestId, expiresAt: requestedAt + Number(accept.maxTimeoutSeconds) * 1000 }
}
export function paymentBody(attempt: PaymentAttempt) {
  return {
    payer: attempt.owner.payer, resource: attempt.intent.resource, provider_id: attempt.intent.providerId,
    amount_base_units: attempt.intent.amount, nonce: attempt.nonce, pdao_optional: true,
    ...(attempt.paymentId ? { payment_id: attempt.paymentId } : {}),
  }
}
export function encodeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}
export function decodeBase64(value: string, maximum = 16384): Uint8Array {
  if (!value || value.length > maximum || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('PrivatePAY requires canonical standard Base64.')
  }
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0))
  if (encodeBase64(bytes) !== value) throw new Error('PrivatePAY returned noncanonical Base64.')
  return bytes
}
export function encodeProof(proof: PaymentProof): string {
  const value = encodeBase64(new TextEncoder().encode(JSON.stringify(proof)))
  if (value.length > 16384) throw new Error('PrivatePAY proof exceeds the supported header size.')
  return value
}
export function assertFresh(payment: ReviewedPayment, now = Date.now()) {
  if (now >= payment.expiresAt) throw new Error('This payment review expired. No new signature or submission was requested.')
}

/**
 * The reviewed upstream api/src/payments/client.ts contract is a legacy SPL
 * transfer between mint-derived projected ATAs plus payment:<id> memo.
 * Checkout has one buyer signer, no sponsor, no setup and no extra instructions.
 */
export async function inspectPaymentTransaction(accept: PaymentAccept, encoded = accept.extra.transaction): Promise<Transaction> {
  const bytes = decodeBase64(encoded, 1644)
  if (bytes.length > 1232) throw new Error('Payment transaction is too large.')
  const tx = Transaction.from(bytes)
  const message = tx.compileMessage()
  const payer = new PublicKey(accept.extra.payer)
  const mint = new PublicKey(accept.asset)
  const ata = async (owner: string) => (await PublicKey.findProgramAddress(
    [new PublicKey(owner).toBytes(), tokenProgram.toBytes(), mint.toBytes()], associatedProgram,
  ))[0]
  const [source, destination] = await Promise.all([ata(accept.extra.payer), ata(accept.payTo)])
  const [transfer, memo] = tx.instructions
  if (!tx.feePayer?.equals(payer) || message.header.numRequiredSignatures !== 1
    || tx.recentBlockhash !== accept.extra.recentBlockhash || tx.instructions.length !== 2
    || !transfer.programId.equals(tokenProgram) || transfer.data.length !== 9 || transfer.data[0] !== 3
    || new DataView(transfer.data.buffer, transfer.data.byteOffset, transfer.data.byteLength).getBigUint64(1, true).toString() !== accept.amount
    || transfer.keys.length !== 3
    || !transfer.keys[0].pubkey.equals(source) || !transfer.keys[0].isWritable || transfer.keys[0].isSigner
    || !transfer.keys[1].pubkey.equals(destination) || !transfer.keys[1].isWritable || transfer.keys[1].isSigner
    || !transfer.keys[2].pubkey.equals(payer) || !transfer.keys[2].isSigner
    || !memo.programId.equals(memoProgram) || memo.keys.length !== 0
    || new TextDecoder('utf-8', { fatal: true }).decode(memo.data) !== `payment:${accept.extra.paymentId}`) {
    throw new Error('The transaction does not match the approved recipient, USDC amount, payer and payment ID.')
  }
  return tx
}

export async function reviewChallenge(
  attempt: PaymentAttempt, raw: unknown, header: string | null, requestedAt: number, now = Date.now(),
): Promise<ReviewedPayment> {
  const response = object(raw)
  const challenge = object(response.x402)
  if (header) {
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(header)))
    if (canonical(decoded) !== canonical(challenge)) throw new Error('Payment header and response disagree.')
  }
  const requestId = await expectedRequestId(attempt)
  if (response.request_id !== requestId || typeof response.payment_id !== 'string' || !/^[a-f0-9]{64}$/.test(response.payment_id)) {
    throw new Error('Payment identity does not match this purchase.')
  }
  const pdao = response.pdao ? object(response.pdao) : {}
  if (pdao.required === true || pdao.selected === true) throw new Error('An additional PDAO fee requires a separate reviewed payment.')
  if (challenge.x402Version !== 2 || !Array.isArray(challenge.accepts) || challenge.accepts.length !== 1) {
    throw new Error('Expected one x402 v2 payment requirement.')
  }
  const accept = object(challenge.accepts[0])
  const extra = object(accept.extra)
  const checks = [
    [object(challenge.resource).url, attempt.intent.resource],
    [accept.scheme, 'exact-magicblock'], [accept.network, PRIVATEPAY_NETWORK], [accept.asset, PRIVATEPAY_USDC],
    [accept.amount, attempt.intent.amount], [accept.payTo, attempt.intent.recipient],
    // This service checkout explicitly binds merchantId to its treasury in
    // Exchange privatePayCheckoutMismatchFields; arbitrary merchant links do not.
    [extra.paymentId, response.payment_id], [extra.merchantId, attempt.intent.recipient],
    [extra.payer, attempt.owner.payer], [extra.resource, attempt.intent.resource],
    [extra.cluster, 'mainnet-private'], [extra.settlement, 'ephemeral-rollup'],
    [extra.validator, PRIVATEPAY_VALIDATOR], [extra.assetTransferMethod, 'delegated-spl'], [extra.paymentFlow, 'upfront'],
  ]
  if (checks.some(([actual, expected]) => actual !== expected)) throw new Error('The provider challenge differs from the approved payment.')
  if (!Number.isSafeInteger(accept.maxTimeoutSeconds) || Number(accept.maxTimeoutSeconds) < 1 || Number(accept.maxTimeoutSeconds) > 86400
    || typeof extra.expiresAt !== 'string' || !Number.isFinite(Date.parse(extra.expiresAt))
    || !Number.isSafeInteger(extra.lastValidBlockHeight) || Number(extra.lastValidBlockHeight) < 1
    || typeof extra.recentBlockhash !== 'string' || typeof extra.transaction !== 'string') {
    throw new Error('The challenge has an invalid transaction lifetime.')
  }
  const checkoutExpiry = response.provider_checkout ? object(response.provider_checkout).expires_at : undefined
  if (checkoutExpiry != null && (typeof checkoutExpiry !== 'string' || !Number.isFinite(Date.parse(checkoutExpiry)))) {
    throw new Error('The checkout expiry is invalid.')
  }
  const expiresAt = Math.min(
    Date.parse(extra.expiresAt), requestedAt + Number(accept.maxTimeoutSeconds) * 1000,
    typeof checkoutExpiry === 'string' ? Date.parse(checkoutExpiry) : Infinity,
    attempt.reviewExpiresAt ?? Infinity,
  )
  const payment: ReviewedPayment = {
    challenge: structuredClone(challenge) as PaymentChallenge, requestId, paymentId: response.payment_id, expiresAt,
    signingRequest: { transactionBase64: extra.transaction, version: 'legacy', requiredSigners: [attempt.owner.payer] },
  }
  assertFresh(payment, now)
  const tx = await inspectPaymentTransaction(payment.challenge.accepts[0])
  assertFresh(payment, now)
  if (tx.signatures.some(item => item.signature?.some(byte => byte !== 0))) throw new Error('An unsigned buyer checkout was expected.')
  return payment
}

export async function signPayment(
  attempt: PaymentAttempt, payment: ReviewedPayment, signer: (prepared: PreparedSolanaTransaction) => Promise<string>,
  isCurrent: () => boolean, now: () => number = Date.now,
): Promise<PaymentProof> {
  // Keep the reviewed message and proof metadata fixed across wallet approval.
  payment = structuredClone(payment)
  attempt = structuredClone(attempt)
  assertFresh(payment, now())
  if (!isCurrent()) throw new Error('The paying account changed. Reopen this payment with its original account.')
  const accepted = payment.challenge.accepts[0]
  if (payment.requestId !== attempt.requestId || payment.paymentId !== attempt.paymentId
    || accepted.extra.paymentId !== attempt.paymentId || accepted.extra.payer !== attempt.owner.payer
    || accepted.payTo !== attempt.intent.recipient || accepted.amount !== attempt.intent.amount
    || accepted.asset !== PRIVATEPAY_USDC || accepted.network !== PRIVATEPAY_NETWORK
    || accepted.extra.validator !== PRIVATEPAY_VALIDATOR || accepted.extra.cluster !== 'mainnet-private'
    || payment.challenge.resource.url !== attempt.intent.resource || accepted.extra.resource !== attempt.intent.resource
    || payment.signingRequest.transactionBase64 !== accepted.extra.transaction
    || payment.signingRequest.version !== 'legacy'
    || canonical(payment.signingRequest.requiredSigners) !== canonical([attempt.owner.payer])) {
    throw new Error('The signing request differs from the approved purchase.')
  }
  const original = (await inspectPaymentTransaction(accepted)).serializeMessage()
  assertFresh(payment, now())
  if (!isCurrent()) throw new Error('The paying account changed before wallet approval.')
  const signed = await signer(structuredClone(payment.signingRequest))
  if (!isCurrent()) throw new Error('The paying account changed. The returned signature was discarded.')
  assertFresh(payment, now())
  const signedTx = await inspectPaymentTransaction(accepted, signed)
  if (encodeBase64(signedTx.serializeMessage()) !== encodeBase64(original) || !await signedTx.verifySignatures(true)) {
    throw new Error('The wallet changed the payment or did not return a valid payer signature.')
  }
  assertFresh(payment, now())
  if (!isCurrent()) throw new Error('The paying account changed. The returned signature was discarded.')
  return {
    x402Version: 2, resource: structuredClone(payment.challenge.resource), accepted: structuredClone(accepted),
    payload: { paymentId: payment.paymentId, transaction: signed },
  }
}
