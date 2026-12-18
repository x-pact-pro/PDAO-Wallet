import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { exchangeInput } from './exchangePurchase'
import { PRIVATEPAY_ORIGINS, privatePayRecordOrigin, type PrivatePayOrigin } from './exchangeOrigin'
import { address, assertFresh, canonical, decodeBase64, encodeBase64, encodeProof, formatUsdc, inspectPaymentTransaction, object, usdcUnits,
  PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR,
  type PaymentAttempt, type PaymentChallenge, type PaymentProof, type ReviewedPayment } from './privatepay'
import { createPrivatePayClient, privatePayJobResultMessage, type PrivatePayJobResultProof } from './privatepayClient'
export { signExternalPrivatePayJobResult, type PrivatePayJobResultProof } from './privatepayClient'

export type JobService = { id: string; title: string; kind: 'free' | 'paid'; seller?: true }
type BuyerPricing = Readonly<{
  version: 1; job_id: string; request_id: string; quote_id: string; payment_id: string; service_id: string;
  input_hash: string; payer: string; pay_to: string; currency: 'USDC'; network: 'solana-mainnet-beta'; mint: string;
  service_subtotal_base_units: string; platform_fee_base_units: string; processing_fee_base_units: string;
  privatepay_fee_base_units: string; total_base_units: string; treasury_base_units: string; challenge_hash: string; pricing_digest: string;
}>
export type JobPurchase = Readonly<{
  origin?: PrivatePayOrigin;
  token: string; serviceId: string; seller: boolean; inputHash: string; payer: string; createdAt: number;
  jobId?: string; requestId?: string; paymentId?: string; challengeHash?: string; quoteId?: string; buyerPricing?: BuyerPricing; serverInputHash?: string;
  quote?: { hash: string; proofTermsHash?: string; pricingDigest?: string; amount: string; recipient: string; expiresAt: number };
  submitted: boolean; rejected?: true; recovery?: true; observeOnly?: true; expired?: true; receiptId?: string;
}>
export type JobObservation = { status: 'awaiting_payment' | 'running' | 'completed' | 'cancelled' | 'failed' | 'recovery_required'; receiptId?: string; paymentVerified: boolean }
export type JobReview = { attempt: PaymentAttempt; payment: ReviewedPayment; hash: string; proofTermsHash: string; pricingDigest?: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const jobPattern = /^job_[A-Za-z0-9-]{1,128}$/
const requestPattern = /^pp_[a-f0-9]{32}$/
const quotePattern = /^q_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const hashPattern = /^[a-f0-9]{64}$/
const receiptPattern = /^rvr_[a-f0-9]{32}$/
const digest = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(canonical(value))))
// Exchange normalizes object keys to NFC and JSON.stringify emits integer keys in numeric order.
function exchangeDigest(value: unknown) {
  const json = JSON.stringify(value, (_, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k.normalize('NFC'), (item as Record<string, unknown>)[k]])) : item)
  return bytesToHex(sha256(new TextEncoder().encode(json)))
}
const sameJobError = 'Exchange returned different terms for the original PrivatePAY job.'
const missingPricing = 'Exchange has not supplied an itemized quote for this original request. Recover the original private quote to check again.'
export const unresolvedPrivatePayJob = (job: JobPurchase) => !job.receiptId && !job.expired && !job.rejected
function field(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(sameJobError)
  return value
}
function createPath(service: JobService) {
  field(service.id, /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,235}$/)
  const external = /^external\.agent_[a-zA-Z0-9_-]{8,100}\.[a-zA-Z0-9_.:-]{1,120}$/.test(service.id)
  if (service.kind !== 'paid' || service.id === 'privatepay.x402' || external !== Boolean(service.seller) || service.id.startsWith('external.') !== external) {
    throw new Error('Choose a paid Exchange service or a registered seller listing.')
  }
  return external ? 'external/jobs' : 'jobs'
}
const jobPath = (job: JobPurchase) => `jobs/${field(job.jobId, jobPattern)}`
const resource = (job: JobPurchase) => `${privatePayRecordOrigin(job.origin)}/api/${jobPath(job)}/privatepay`
const originalRequestId = (job: JobPurchase, amount: string) => `pp_${digest({ resource: resource(job), providerId: job.serviceId, amount, nonce: null }).slice(0, 32)}`

function validateBuyerPricing(job: JobPurchase, value: unknown): BuyerPricing {
  const p = object(value)
  const { pricing_digest, ...terms } = p
  const units = /^(0|[1-9][0-9]{0,12})$/
  const subtotal = field(p.service_subtotal_base_units, units), platform = field(p.platform_fee_base_units, units)
  const processing = field(p.processing_fee_base_units, units), privatePay = field(p.privatepay_fee_base_units, units)
  const total = field(p.total_base_units, /^[1-9][0-9]{0,12}$/), treasury = field(p.treasury_base_units, units)
  usdcUnits(formatUsdc(total))
  if (p.version !== 1 || p.currency !== 'USDC' || p.network !== 'solana-mainnet-beta' || p.mint !== PRIVATEPAY_USDC ||
    p.job_id !== field(job.jobId, jobPattern) || p.request_id !== field(job.requestId, requestPattern) || p.request_id !== originalRequestId(job, total) ||
    p.quote_id !== field(job.quoteId, quotePattern) || p.payment_id !== field(job.paymentId, hashPattern) || p.service_id !== job.serviceId ||
    p.input_hash !== (job.serverInputHash ?? job.inputHash) || p.payer !== job.payer || typeof p.pay_to !== 'string' || address(p.pay_to) === job.payer ||
    p.challenge_hash !== field(job.challengeHash, hashPattern) || pricing_digest !== digest(terms) ||
    BigInt(subtotal) + BigInt(platform) + BigInt(processing) + BigInt(privatePay) !== BigInt(total) ||
    BigInt(treasury) !== (job.seller ? BigInt(platform) + BigInt(privatePay) : BigInt(total))) throw new Error(sameJobError)
  // V1 has exactly these required fields. An extra fee or unknown term needs a new review schema.
  if (Object.keys(p).length !== 20) throw new Error(sameJobError)
  return p as BuyerPricing
}

export const jobInputHash = (inputText: string) => digest(exchangeInput(inputText))
export function newPrivatePayJob(service: JobService, payer: string, inputText: string, origin: PrivatePayOrigin = PRIVATEPAY_ORIGIN): JobPurchase {
  createPath(service)
  return { origin, token: crypto.randomUUID(), serviceId: service.id, seller: !!service.seller, inputHash: jobInputHash(inputText),
    payer: address(payer), createdAt: Date.now(), submitted: false }
}
const storageKey = (scope: string, serviceId: string) => `pdao-exchange-privatepay:1:${encodeURIComponent(scope)}:${encodeURIComponent(serviceId)}`
export function loadPrivatePayJobs(storage: Storage, scope: string, service: JobService): JobPurchase[] {
  const raw = storage.getItem(storageKey(scope, service.id))
  if (raw === null) return []
  const items: unknown = JSON.parse(raw)
  if (!Array.isArray(items)) throw new Error('Saved PrivatePAY jobs could not be read.')
  for (const value of items) validateStoredJob(value, service)
  return items as JobPurchase[]
}
function validateStoredJob(value: unknown, service: JobService) {
  const item = object(value)
  privatePayRecordOrigin(item.origin)
  if (item.serviceId !== service.id || item.seller !== !!service.seller || typeof item.submitted !== 'boolean' ||
    !Number.isSafeInteger(item.createdAt) || (item.recovery !== undefined && item.recovery !== true)) throw new Error(sameJobError)
  field(item.token, uuid); field(item.inputHash, hashPattern); address(String(item.payer))
  if (item.jobId !== undefined) field(item.jobId, jobPattern)
  if (item.requestId !== undefined) field(item.requestId, requestPattern)
  if (item.paymentId !== undefined) field(item.paymentId, hashPattern)
  if (item.challengeHash !== undefined) field(item.challengeHash, hashPattern)
  if (item.quoteId !== undefined) field(item.quoteId, quotePattern)
  if (item.serverInputHash !== undefined) field(item.serverInputHash, hashPattern)
  const pricing = item.buyerPricing === undefined ? undefined : validateBuyerPricing(item as JobPurchase, item.buyerPricing)
  if (item.receiptId !== undefined) field(item.receiptId, receiptPattern)
  if (item.rejected !== undefined && (item.rejected !== true || item.jobId || item.requestId || item.paymentId || item.submitted || item.quote || item.recovery)) throw new Error(sameJobError)
  if (item.observeOnly !== undefined && (item.observeOnly !== true || !item.jobId)) throw new Error(sameJobError)
  if (item.expired !== undefined && (item.expired !== true || item.submitted || item.recovery || !item.jobId || !item.requestId)) throw new Error(sameJobError)
  if (item.quote) {
    const q = object(item.quote)
    field(q.hash, hashPattern); field(q.amount, /^[1-9][0-9]{0,12}$/); address(String(q.recipient))
    if (q.proofTermsHash !== undefined) field(q.proofTermsHash, hashPattern)
    if ((q.pricingDigest !== undefined && (!pricing || q.pricingDigest !== pricing.pricing_digest)) ||
      (pricing && (q.hash !== pricing.challenge_hash || q.amount !== pricing.total_base_units || q.recipient !== pricing.pay_to))) throw new Error(sameJobError)
    if (!Number.isSafeInteger(q.expiresAt) || !item.paymentId || !item.jobId ||
      item.requestId !== originalRequestId(item as JobPurchase, String(q.amount))) throw new Error(sameJobError)
  }
  if ((item.submitted && !item.quote) || (item.receiptId && !item.jobId)) throw new Error(sameJobError)
}
// Run under the same Web Lock for every tab and payer in this account/service.
export function storePrivatePayJob(storage: Storage, scope: string, service: JobService, previous: JobPurchase | undefined, next: JobPurchase) {
  const items = loadPrivatePayJobs(storage, scope, service)
  const existing = items.find(item => item.token === next.token)
  if (canonical(existing ?? null) !== canonical(previous ?? null) || (!previous && items.some(unresolvedPrivatePayJob))) {
    throw new Error('Another window updated this purchase. Reopen the original job.')
  }
  validateStoredJob(next, service)
  if (previous) {
    if (privatePayRecordOrigin(previous.origin) !== privatePayRecordOrigin(next.origin)) throw new Error(sameJobError)
    for (const key of ['token', 'createdAt', 'payer', 'inputHash', 'serverInputHash', 'jobId', 'requestId', 'paymentId', 'quoteId', 'challengeHash', 'receiptId'] as const) {
      if (previous[key] !== undefined && previous[key] !== next[key]) throw new Error(sameJobError)
    }
    if (previous.buyerPricing && previous.buyerPricing.pricing_digest !== next.buyerPricing?.pricing_digest) throw new Error(sameJobError)
    if (previous.submitted && (!next.submitted || canonical(previous.quote) !== canonical(next.quote) ||
      previous.buyerPricing?.pricing_digest !== next.buyerPricing?.pricing_digest)) throw new Error(sameJobError)
    const original = previous.quote
    if (original && (!next.quote || next.quote.hash !== original.hash || next.quote.amount !== original.amount ||
      next.quote.recipient !== original.recipient || next.quote.expiresAt > original.expiresAt ||
      (original.proofTermsHash && original.proofTermsHash !== next.quote.proofTermsHash) ||
      (original.pricingDigest && original.pricingDigest !== next.quote.pricingDigest))) throw new Error(sameJobError)
  }
  const key = storageKey(scope, service.id)
  const json = JSON.stringify([next, ...items.filter(item => item.token !== next.token)])
  storage.setItem(key, json)
  if (storage.getItem(key) !== json) throw new Error('The original purchase could not be saved.')
}

type JobResponse = { status: number; data: Record<string, unknown>; required: string | null }
function responseError(result: JobResponse): never {
  const code = typeof result.data.code === 'string' && /^[A-Z_0-9]{1,80}$/.test(result.data.code) ? result.data.code : ''
  const explanations: Record<string, string> = {
    JOB_CREATE_CONFLICT: 'This creation key is bound to different terms. Keep the original job and payer.',
    PRIVATEPAY_NOT_READY: 'Exchange reports that the PrivatePAY payment rail is unavailable.',
    PRIVATEPAY_PAYER_DELEGATION_REQUIRED: 'This payer needs shielded USDC delegation before a PrivatePAY checkout.',
    PRIVATEPAY_INSUFFICIENT_BALANCE: 'The payer has insufficient shielded USDC for this job.',
    PRIVATEPAY_PAYMENT_INVALID: 'Exchange rejected this payment proof. Check the original job.',
    PRIVATEPAY_SETTLEMENT_UNCONFIRMED: 'Exchange could not confirm settlement. Check the original job.',
    PRIVATEPAY_CHECKOUT_RECOVERY_REQUIRED: 'The original PrivatePAY checkout is uncertain. Do not create another payment; contact support with the saved job reference.',
  }
  throw new Error(explanations[code] ?? `Exchange PrivatePAY request failed (HTTP ${result.status}${code ? `, ${code}` : ''}). Keep the original request for recovery.`)
}
function identify(job: JobPurchase, result: JobResponse): JobPurchase {
  const jobId = field(result.data.job_id, jobPattern)
  const requestId = field(result.data.request_id, requestPattern)
  const challenge = result.status === 402 ? originalChallenge(result) : undefined
  const accept = challenge && object((challenge.body.accepts as unknown[])[0])
  const originalPayment = accept && field(object(accept.extra).paymentId, hashPattern)
  const rawPayment = result.data.payment_id ?? originalPayment
  const paymentId = rawPayment == null ? job.paymentId : field(rawPayment, hashPattern)
  if ((job.jobId && job.jobId !== jobId) || (job.requestId && job.requestId !== requestId) || (job.paymentId && job.paymentId !== paymentId) ||
    (originalPayment && originalPayment !== paymentId)) throw new Error(sameJobError)
  if (challenge && job.challengeHash && job.challengeHash !== challenge.hash) throw new Error(sameJobError)
  const next = { ...job, jobId, requestId, ...(paymentId ? { paymentId } : {}), ...(challenge ? { challengeHash: challenge.hash } : {}) }
  if (!challenge || !accept) return next
  const quote = result.data.quote === undefined ? undefined : object(result.data.quote)
  if (quote) next.quoteId = field(quote.quote_id, quotePattern)
  if (job.quoteId && quote?.quote_id !== job.quoteId) throw new Error(sameJobError)
  if (quote?.buyer_pricing === undefined) {
    if (job.buyerPricing) throw new Error(sameJobError)
    return next
  }
  const pricing = validateBuyerPricing(next, quote.buyer_pricing)
  checkPricingChallenge(pricing, accept, resource(next), challenge.body)
  if (job.buyerPricing && job.buyerPricing.pricing_digest !== pricing.pricing_digest) throw new Error(sameJobError)
  return { ...next, buyerPricing: pricing }
}
function checkPricingChallenge(pricing: BuyerPricing, accept: Record<string, unknown>, url: string, challenge: Record<string, unknown>) {
  const extra = object(accept.extra)
  if (accept.amount !== pricing.total_base_units || accept.payTo !== pricing.pay_to ||
    accept.asset !== pricing.mint || accept.network !== PRIVATEPAY_NETWORK || accept.scheme !== 'exact-magicblock' ||
    extra.payer !== pricing.payer || extra.merchantId !== pricing.pay_to || extra.paymentId !== pricing.payment_id ||
    object(challenge.resource).url !== url || extra.resource !== url) throw new Error(sameJobError)
}
function originalChallenge(result: JobResponse) {
  if (!result.required) throw new Error(sameJobError)
  const body = object(result.data.payment_required)
  const header: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(result.required)))
  if (canonical(header) !== canonical(body) || body.x402Version !== 2 || !Array.isArray(body.accepts) || body.accepts.length !== 1) throw new Error(sameJobError)
  return { body, hash: exchangeDigest(body) }
}
export class ExpiredPrivateJobQuote extends Error {
  constructor() { super('The original unsigned job quote expired. You can request a new quote.') }
}
export async function inspectJobChallenge(job: JobPurchase, merchant: string, result: JobResponse, scope: string, requestedAt: number): Promise<JobReview> {
  if (result.status !== 402 || result.data.job_id !== job.jobId || result.data.request_id !== job.requestId) throw new Error(sameJobError)
  const { body: challenge, hash } = originalChallenge(result)
  if ((job.challengeHash && job.challengeHash !== hash) || (job.quote && job.quote.hash !== hash)) throw new Error(sameJobError)
  const accept = object((challenge.accepts as unknown[])[0]), extra = object(accept.extra)
  createPath({ id: job.serviceId, title: '', kind: 'paid', ...(job.seller ? { seller: true } : {}) })
  // Job service IDs include the registered seller namespace. The standalone merchant form has a shorter provider-ID limit.
  const amount = field(accept.amount, /^[1-9][0-9]{0,12}$/)
  const intent = { resource: resource(job), providerId: job.serviceId, amount: usdcUnits(formatUsdc(amount)), recipient: address(merchant) }
  const requestId = originalRequestId(job, intent.amount)
  const paymentId = field(extra.paymentId, hashPattern)
  if (requestId !== job.requestId || paymentId !== job.paymentId || job.payer === merchant || object(challenge.resource).url !== intent.resource ||
    accept.scheme !== 'exact-magicblock' || accept.asset !== PRIVATEPAY_USDC || accept.network !== PRIVATEPAY_NETWORK || accept.payTo !== merchant ||
    extra.resource !== intent.resource || extra.payer !== job.payer || extra.merchantId !== merchant || extra.validator !== PRIVATEPAY_VALIDATOR ||
    extra.cluster !== 'mainnet-private' || extra.settlement !== 'ephemeral-rollup' || extra.paymentFlow !== 'upfront' || extra.assetTransferMethod !== 'delegated-spl' ||
    extra.pdao_benefits_selected === true || extra.pdao_required === true || extra.pdao_fee_base_units != null ||
    !Number.isSafeInteger(accept.maxTimeoutSeconds) || Number(accept.maxTimeoutSeconds) < 1 || Number(accept.maxTimeoutSeconds) > 86400 ||
    !Number.isSafeInteger(extra.lastValidBlockHeight) || Number(extra.lastValidBlockHeight) < 1 || typeof extra.transaction !== 'string' ||
    typeof extra.expiresAt !== 'string' || !Number.isFinite(Date.parse(extra.expiresAt)) || typeof extra.recentBlockhash !== 'string') throw new Error(sameJobError)
  const quote = result.data.quote === undefined ? undefined : object(result.data.quote)
  if ((result.data.payment_id !== undefined && result.data.payment_id !== paymentId) ||
    (quote && job.quoteId && quote.quote_id !== job.quoteId) ||
    (quote?.buyer_pricing !== undefined && canonical(quote.buyer_pricing) !== canonical(job.buyerPricing)) ||
    (job.quote && (job.quote.amount !== amount || job.quote.recipient !== merchant))) throw new Error(sameJobError)
  if (job.buyerPricing) checkPricingChallenge(validateBuyerPricing(job, job.buyerPricing), accept, intent.resource, challenge)
  const expiresAt = Math.min(Date.parse(extra.expiresAt), requestedAt + Number(accept.maxTimeoutSeconds) * 1000, job.quote?.expiresAt ?? Infinity)
  const payment: ReviewedPayment = { requestId, paymentId, expiresAt, challenge: structuredClone(challenge) as PaymentChallenge,
    signingRequest: { version: 'legacy', requiredSigners: [job.payer], transactionBase64: extra.transaction } }
  if (expiresAt <= Date.now()) throw new ExpiredPrivateJobQuote()
  const tx = await inspectPaymentTransaction(payment.challenge.accepts[0])
  if (tx.signatures.some(entry => entry.signature?.some(byte => byte !== 0))) throw new Error('An unsigned payer transaction was expected.')
  assertFresh(payment)
  const proofTermsHash = digest({ x402Version: challenge.x402Version, resource: challenge.resource, accepted: accept })
  if (job.quote?.proofTermsHash && job.quote.proofTermsHash !== proofTermsHash) throw new Error(sameJobError)
  return { hash, proofTermsHash, pricingDigest: job.buyerPricing?.pricing_digest, payment, attempt: { version: 1, origin: privatePayRecordOrigin(job.origin), owner: { accountScope: scope, payer: job.payer, walletId: job.payer }, intent,
    nonce: job.token, createdAt: job.createdAt, requestId, paymentId, reviewExpiresAt: expiresAt, submitted: false } }
}

export function createJobPrivatePayClient(fetcher: typeof fetch = fetch) {
  let preferredOrigin: PrivatePayOrigin = PRIVATEPAY_ORIGIN
  async function requestAt(origin: PrivatePayOrigin, path: string, signal: AbortSignal,
    post?: { body?: object; proof?: PaymentProof; readAuthorization?: string; idempotencyKey?: string }, timeoutMs = 30_000): Promise<JobResponse> {
    const headers = new Headers({ accept: 'application/json' })
    if (post?.readAuthorization) headers.set('Authorization', post.readAuthorization)
    if (post?.body) headers.set('content-type', 'application/json')
    if (post?.proof) headers.set('PAYMENT-SIGNATURE', encodeProof(post.proof))
    if (post?.idempotencyKey) headers.set('Idempotency-Key', post.idempotencyKey)
    const response = await fetcher(`${origin}/api/${path}`, { method: post ? 'POST' : 'GET', headers,
      body: post?.body && canonical(post.body), credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })
    const data: unknown = await response.json().catch(() => ({}))
    signal.throwIfAborted()
    return { status: response.status, data: object(data), required: response.headers.get('PAYMENT-REQUIRED') }
  }
  const privatePayAt = (origin: PrivatePayOrigin) => createPrivatePayClient(fetcher, undefined, 6_000, origin)
  async function capability(service: JobService, signal: AbortSignal, pinnedJob?: Pick<JobPurchase, 'origin'>) {
    const path = createPath(service)
    const external = path === 'external/jobs'
    const capabilityPath = external ? 'external/jobs/privatepay/idempotency' : 'jobs/privatepay/idempotency'
    const scope = external ? 'external_privatepay' : 'privatepay'
    let sawNotFound = false
    let sawUnauthorized = false
    let sawServerError = false
    let sawNetworkError = false
    let sawKeyedEndpoint = false
    const candidates = pinnedJob ? [privatePayRecordOrigin(pinnedJob.origin)] : PRIVATEPAY_ORIGINS
    for (const origin of candidates) {
      signal.throwIfAborted()
      try {
        const [railReady, keyed] = await Promise.all([
          privatePayAt(origin).railReady(signal),
          requestAt(origin, capabilityPath, signal, undefined, 6_000),
        ])
        sawKeyedEndpoint ||= keyed.status !== 404
        sawNotFound ||= keyed.status === 404
        sawUnauthorized ||= keyed.status === 401 || keyed.status === 403
        sawServerError ||= keyed.status >= 500
        if (railReady && keyed.status === 200 && keyed.data.version === 1 && keyed.data.scope === scope &&
          keyed.data.idempotency_key_format === 'uuidv4' && keyed.data.payer_scoped === true &&
          (!external || keyed.data.terms_hash_binding === true)) {
          preferredOrigin = origin
          return origin
        }
      } catch {
        signal.throwIfAborted()
        sawNetworkError = true
      }
    }
    if (sawNotFound && !sawKeyedEndpoint) {
      throw new Error('Private payments are being updated. Please try again shortly.')
    }
    if (sawUnauthorized) {
      throw new Error('Private payments could not be verified. Refresh the service list and try again.')
    }
    if (sawServerError || sawNetworkError) {
      throw new Error('Private payments are temporarily unavailable. Please try again shortly.')
    }
    throw new Error('Private payments are not ready for this service yet. Please try again shortly.')
  }
  return { capability, merchant: (signal: AbortSignal, origin: PrivatePayOrigin = preferredOrigin) => privatePayAt(origin).route(signal),
    async start(service: JobService, job: JobPurchase, inputText: string, signal: AbortSignal, expectedTermsHash?: string) {
      const input = exchangeInput(inputText)
      if (digest(input) !== job.inputHash || job.serviceId !== service.id || job.seller !== !!service.seller || job.submitted || job.recovery || job.observeOnly || !unresolvedPrivatePayJob(job)) throw new Error('Restore the original service input to recover this purchase.')
      const path = createPath(service)
      if (path === 'external/jobs' && (!expectedTermsHash || !hashPattern.test(expectedTermsHash))) {
        throw new Error('Review the registered seller terms before starting this PrivatePAY checkout.')
      }
      const origin = privatePayRecordOrigin(job.origin)
      const result = await requestAt(origin, path, signal, { body: { service_id: job.serviceId, input, payer: job.payer, payment_mode: 'privatepay',
        ...(path === 'external/jobs' ? { expected_terms_hash: expectedTermsHash } : {}) }, idempotencyKey: field(job.token, uuid) })
      // A validation rejection before checkout has no persisted request or payment challenge. Keep the reservation for ambiguous provider errors.
      if (!job.jobId && result.status === 400 && result.data.error === 'request_failed' && typeof result.data.message === 'string' &&
        !result.data.job_id && !result.data.request_id && !result.data.payment_id && !result.data.payment_required && !result.required &&
        result.data.provider_status == null && (result.data.code === undefined || result.data.code === 'PRIVATEPAY_INVALID_PAYMENT_ACCOUNTS')) {
        return { ...job, rejected: true as const }
      }
      if (result.status === 409 && result.data.code === 'PRIVATEPAY_CHECKOUT_RECOVERY_REQUIRED') return { ...identify(job, result), recovery: true as const }
      if (result.status === 410 && result.data.code === 'JOB_QUOTE_EXPIRED') return { ...identify(job, result), expired: true as const }
      if ([200, 202, 409].includes(result.status) && result.data.id === result.data.job_id && result.data.payment_mode === 'privatepay' &&
        ['running', 'completed', 'recovery_required', 'failed'].includes(String(result.data.status))) {
        const jobId = field(result.data.job_id, jobPattern)
        if (job.jobId && job.jobId !== jobId) throw new Error(sameJobError)
        return { ...job, jobId, observeOnly: true as const }
      }
      if (result.status === 202 && result.data.code === 'PRIVATEPAY_CHECKOUT_PENDING' && !result.data.request_id && !job.requestId) {
        return { ...job, jobId: field(result.data.job_id, jobPattern) }
      }
      if (result.status !== 402 && !(result.status === 202 && result.data.code === 'PRIVATEPAY_CHECKOUT_PENDING')) responseError(result)
      // Preserve the original input hash used by earlier Wallets for local replay.
      const inputDigest = exchangeDigest(input)
      if (job.serverInputHash && job.serverInputHash !== inputDigest) throw new Error(sameJobError)
      return identify(inputDigest === job.inputHash ? job : { ...job, serverInputHash: inputDigest }, result)
    },
    async review(job: JobPurchase, scope: string, signal: AbortSignal) {
      if (job.submitted || job.recovery || job.observeOnly || !unresolvedPrivatePayJob(job)) throw new Error('Check the original job before taking any payment action.')
      if (!job.buyerPricing) throw new Error(missingPricing)
      const origin = privatePayRecordOrigin(job.origin)
      const merchant = await privatePayAt(origin).route(signal)
      const requestedAt = Date.now()
      const result = await requestAt(origin, `${jobPath(job)}/privatepay/challenge`, signal, {})
      if (result.status === 410 && result.data.code === 'JOB_QUOTE_EXPIRED' && result.data.job_id === job.jobId && result.data.request_id === job.requestId) throw new ExpiredPrivateJobQuote()
      if (result.status === 202 && result.data.status === 'pending' && result.data.job_id === job.jobId &&
        (!result.data.request_id || result.data.request_id === job.requestId) && (!result.data.payment_id || result.data.payment_id === job.paymentId)) return
      if (result.status !== 402) responseError(result)
      const review = await inspectJobChallenge(job, merchant, result, scope, requestedAt)
      signal.throwIfAborted()
      return review
    },
    async observe(job: JobPurchase, signal: AbortSignal): Promise<JobObservation> {
      const origin = privatePayRecordOrigin(job.origin)
      const result = await requestAt(origin, jobPath(job), signal)
      if (result.status !== 200) responseError(result)
      const data = result.data, status = data.status
      if (data.id !== job.jobId || data.payment_mode !== 'privatepay' ||
        (data.service_id !== undefined && data.service_id !== job.serviceId) ||
        (status !== 'awaiting_payment' && status !== 'running' && status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'recovery_required')) throw new Error(sameJobError)
      if (status !== 'completed' || !data.receipt_id) return { status, paymentVerified: data.payment_status === 'verified' }
      const receiptId = field(data.receipt_id, receiptPattern)
      if (job.receiptId && receiptId !== job.receiptId) throw new Error(sameJobError)
      const receipt = await requestAt(origin, `receipts/${receiptId}`, signal)
      if (receipt.status !== 200 || receipt.data.receipt_id !== receiptId || receipt.data.payment_mode !== 'privatepay' ||
        receipt.data.status !== 'VERIFIED' || receipt.data.service !== 'privatepay.x402' || receipt.data.job_id !== null ||
        receipt.data.privacy_boundary !== 'payment_and_purchase_metadata_redacted_from_public_receipt') {
        return { status, paymentVerified: data.payment_status === 'verified' }
      }
      return { status, receiptId, paymentVerified: true }
    },
    async delivery(job: JobPurchase, receiptId: string, sign: (proof: PrivatePayJobResultProof, signal: AbortSignal) => Promise<Uint8Array>, signal: AbortSignal) {
      signal.throwIfAborted()
      if (!job.receiptId || receiptId !== job.receiptId || job.rejected || job.expired) {
        throw new Error('Check the original job receipt before reading the purchased service result.')
      }
      const proof = Object.freeze({ origin: privatePayRecordOrigin(job.origin), payer: job.payer, jobId: field(job.jobId, jobPattern), requestId: field(job.requestId, requestPattern),
        paymentId: field(job.paymentId, hashPattern), receiptId, issuedAt: Math.floor(Date.now() / 1000) })
      const message = privatePayJobResultMessage(proof)
      const signature = await sign(proof, signal)
      signal.throwIfAborted()
      if (!(signature instanceof Uint8Array) || signature.length !== 64 || !await verifyAsync(signature, message, bs58.decode(proof.payer), { zip215: false })) {
        throw new Error('The service result signature does not match the original buyer.')
      }
      signal.throwIfAborted()
      const { status, data } = await requestAt(privatePayRecordOrigin(job.origin), `${jobPath(job)}/privatepay/delivery`, signal, {
        body: { request_id: proof.requestId, payment_id: proof.paymentId, receipt_id: receiptId },
        readAuthorization: `PrivatePAY-Delivery ${proof.payer}.${proof.issuedAt}.${encodeBase64(signature)}`,
      })
      if (status === 401 || status === 403) throw new Error('The buyer authorization was declined or expired. Sign a new message to read the result.')
      if (status !== 200) throw new Error(`The service result is unavailable (HTTP ${status}). Your original receipt is saved.`)
      if (data.job_id !== proof.jobId ||
        data.request_id !== proof.requestId || data.payment_id !== proof.paymentId || data.receipt_id !== receiptId ||
        data.service_id !== job.serviceId || data.input_hash !== (job.serverInputHash ?? job.inputHash) ||
        !Object.hasOwn(data, 'result') || data.result_hash !== exchangeDigest(data.result)) throw new Error(sameJobError)
      return { result: data.result }
    },
    async submit(job: JobPurchase, proof: PaymentProof, signal: AbortSignal) {
      if (!job.submitted || job.expired || job.recovery || job.observeOnly || job.receiptId || !job.quote || proof.resource.url !== resource(job) || proof.accepted.extra.resource !== resource(job) ||
        proof.accepted.extra.payer !== job.payer || proof.accepted.payTo !== job.quote.recipient || proof.accepted.amount !== job.quote.amount ||
        proof.payload.paymentId !== job.paymentId || proof.accepted.extra.paymentId !== job.paymentId ||
        proof.x402Version !== 2 || digest({ x402Version: proof.x402Version, resource: proof.resource, accepted: proof.accepted }) !== job.quote.proofTermsHash) throw new Error(sameJobError)
      if (!job.buyerPricing || validateBuyerPricing(job, job.buyerPricing).pricing_digest !== job.quote.pricingDigest ||
        job.quote.hash !== job.buyerPricing.challenge_hash || proof.accepted.amount !== job.buyerPricing.total_base_units || proof.accepted.payTo !== job.buyerPricing.pay_to) throw new Error(sameJobError)
      const result = await requestAt(privatePayRecordOrigin(job.origin), `${jobPath(job)}/privatepay`, signal, { proof, body: { payer: job.payer } })
      if (result.data.job_id !== job.jobId) responseError(result)
      if (result.status === 202 && result.data.status === 'pending') return 'pending' as const
      if ((result.status === 200 && result.data.status === 'completed') || result.data.status === 'recovery_required') return 'observe' as const
      responseError(result)
    },
  }
}
