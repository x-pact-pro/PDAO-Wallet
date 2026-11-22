import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { exchangeInput } from './exchangePurchase'
import { address, assertFresh, canonical, decodeBase64, encodeProof, formatUsdc, inspectPaymentTransaction, object, usdcUnits,
  PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR,
  type PaymentAttempt, type PaymentChallenge, type PaymentProof, type ReviewedPayment } from './privatepay'
import { createPrivatePayClient } from './privatepayClient'

export type JobService = { id: string; title: string; kind: 'free' | 'paid'; seller?: true }
export type JobPurchase = Readonly<{
  token: string; serviceId: string; seller: boolean; inputHash: string; payer: string; createdAt: number;
  jobId?: string; requestId?: string; paymentId?: string; challengeHash?: string; quote?: { hash: string; proofTermsHash?: string; amount: string; recipient: string; expiresAt: number };
  submitted: boolean; rejected?: true; recovery?: true; observeOnly?: true; expired?: true; receiptId?: string;
}>
export type JobObservation = { status: 'awaiting_payment' | 'running' | 'completed' | 'cancelled' | 'failed' | 'recovery_required'; receiptId?: string; paymentVerified: boolean }
export type JobReview = { attempt: PaymentAttempt; payment: ReviewedPayment; hash: string; proofTermsHash: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const jobPattern = /^job_[A-Za-z0-9-]{1,128}$/
const requestPattern = /^pp_[a-f0-9]{32}$/
const hashPattern = /^[a-f0-9]{64}$/
const receiptPattern = /^rvr_[a-f0-9]{32}$/
const digest = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(canonical(value))))
const sameJobError = 'Exchange returned different terms for the original PrivatePAY job.'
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
const resource = (job: JobPurchase) => `${PRIVATEPAY_ORIGIN}/api/${jobPath(job)}/privatepay`
export const jobInputHash = (inputText: string) => digest(exchangeInput(inputText))
export function newPrivatePayJob(service: JobService, payer: string, inputText: string): JobPurchase {
  createPath(service)
  return { token: crypto.randomUUID(), serviceId: service.id, seller: !!service.seller, inputHash: jobInputHash(inputText),
    payer: address(payer), createdAt: Date.now(), submitted: false }
}
const storageKey = (scope: string, serviceId: string) => `pdao-exchange-privatepay:1:${encodeURIComponent(scope)}:${encodeURIComponent(serviceId)}`
export function loadPrivatePayJobs(storage: Storage, scope: string, service: JobService): JobPurchase[] {
  const raw = storage.getItem(storageKey(scope, service.id))
  if (raw === null) return []
  const items: unknown = JSON.parse(raw)
  if (!Array.isArray(items)) throw new Error('Saved PrivatePAY jobs could not be read.')
  for (const value of items) {
    const item = object(value)
    if (item.serviceId !== service.id || item.seller !== !!service.seller || typeof item.submitted !== 'boolean' ||
      !Number.isSafeInteger(item.createdAt) || (item.recovery !== undefined && item.recovery !== true)) throw new Error(sameJobError)
    field(item.token, uuid); field(item.inputHash, hashPattern); address(String(item.payer))
    if (item.jobId !== undefined) field(item.jobId, jobPattern)
    if (item.requestId !== undefined) field(item.requestId, requestPattern)
    if (item.paymentId !== undefined) field(item.paymentId, hashPattern)
    if (item.challengeHash !== undefined) field(item.challengeHash, hashPattern)
    if (item.receiptId !== undefined) field(item.receiptId, receiptPattern)
    if (item.rejected !== undefined && (item.rejected !== true || item.jobId || item.requestId || item.paymentId || item.submitted || item.quote || item.recovery)) throw new Error(sameJobError)
    if (item.observeOnly !== undefined && (item.observeOnly !== true || !item.jobId)) throw new Error(sameJobError)
    if (item.expired !== undefined && (item.expired !== true || item.submitted || item.recovery || !item.jobId || !item.requestId)) throw new Error(sameJobError)
    if (item.quote) {
      const q = object(item.quote)
      field(q.hash, hashPattern); field(q.amount, /^[1-9][0-9]{0,12}$/); address(String(q.recipient))
      if (q.proofTermsHash !== undefined) field(q.proofTermsHash, hashPattern)
      if (!Number.isSafeInteger(q.expiresAt) || !item.paymentId || !item.requestId || !item.jobId) throw new Error(sameJobError)
    }
    if ((item.submitted && !item.quote) || (item.receiptId && !item.jobId)) throw new Error(sameJobError)
  }
  return items as JobPurchase[]
}
// Run under the same Web Lock for every tab and payer in this account/service.
export function storePrivatePayJob(storage: Storage, scope: string, service: JobService, previous: JobPurchase | undefined, next: JobPurchase) {
  const items = loadPrivatePayJobs(storage, scope, service)
  const existing = items.find(item => item.token === next.token)
  if (canonical(existing ?? null) !== canonical(previous ?? null) || (!previous && items.some(unresolvedPrivatePayJob))) {
    throw new Error('Another window updated this purchase. Reopen the original job.')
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
  }
  throw new Error(explanations[code] ?? `Exchange PrivatePAY request failed (HTTP ${result.status}${code ? `, ${code}` : ''}). Keep the original request for recovery.`)
}
function identify(job: JobPurchase, result: JobResponse): JobPurchase {
  const jobId = field(result.data.job_id, jobPattern)
  const requestId = field(result.data.request_id, requestPattern)
  const challenge = result.status === 402 ? originalChallenge(result) : undefined
  const rawPayment = result.data.payment_id ?? (challenge && object(object((challenge.body.accepts as unknown[])[0]).extra).paymentId)
  const paymentId = rawPayment == null ? job.paymentId : field(rawPayment, hashPattern)
  if ((job.jobId && job.jobId !== jobId) || (job.requestId && job.requestId !== requestId) || (job.paymentId && job.paymentId !== paymentId)) throw new Error(sameJobError)
  if (challenge && job.challengeHash && job.challengeHash !== challenge.hash) throw new Error(sameJobError)
  return { ...job, jobId, requestId, ...(paymentId ? { paymentId } : {}), ...(challenge ? { challengeHash: challenge.hash } : {}) }
}
function originalChallenge(result: JobResponse) {
  if (!result.required) throw new Error(sameJobError)
  const body = object(result.data.payment_required)
  const header: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(result.required)))
  if (canonical(header) !== canonical(body) || body.x402Version !== 2 || !Array.isArray(body.accepts) || body.accepts.length !== 1) throw new Error(sameJobError)
  return { body, hash: digest(body) }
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
  const requestId = `pp_${digest({ resource: intent.resource, providerId: intent.providerId, amount: intent.amount, nonce: null }).slice(0, 32)}`
  const paymentId = field(extra.paymentId, hashPattern)
  if (requestId !== job.requestId || paymentId !== job.paymentId || job.payer === merchant || object(challenge.resource).url !== intent.resource ||
    accept.scheme !== 'exact-magicblock' || accept.asset !== PRIVATEPAY_USDC || accept.network !== PRIVATEPAY_NETWORK || accept.payTo !== merchant ||
    extra.resource !== intent.resource || extra.payer !== job.payer || extra.merchantId !== merchant || extra.validator !== PRIVATEPAY_VALIDATOR ||
    extra.cluster !== 'mainnet-private' || extra.settlement !== 'ephemeral-rollup' || extra.paymentFlow !== 'upfront' || extra.assetTransferMethod !== 'delegated-spl' ||
    extra.pdao_benefits_selected === true || extra.pdao_required === true || extra.pdao_fee_base_units != null ||
    !Number.isSafeInteger(accept.maxTimeoutSeconds) || Number(accept.maxTimeoutSeconds) < 1 || Number(accept.maxTimeoutSeconds) > 86400 ||
    !Number.isSafeInteger(extra.lastValidBlockHeight) || Number(extra.lastValidBlockHeight) < 1 || typeof extra.transaction !== 'string' ||
    typeof extra.expiresAt !== 'string' || !Number.isFinite(Date.parse(extra.expiresAt)) || typeof extra.recentBlockhash !== 'string') throw new Error(sameJobError)
  const expiresAt = Math.min(Date.parse(extra.expiresAt), requestedAt + Number(accept.maxTimeoutSeconds) * 1000, job.quote?.expiresAt ?? Infinity)
  const payment: ReviewedPayment = { requestId, paymentId, expiresAt, challenge: structuredClone(challenge) as PaymentChallenge,
    signingRequest: { version: 'legacy', requiredSigners: [job.payer], transactionBase64: extra.transaction } }
  if (expiresAt <= Date.now()) throw new ExpiredPrivateJobQuote()
  const tx = await inspectPaymentTransaction(payment.challenge.accepts[0])
  if (tx.signatures.some(entry => entry.signature?.some(byte => byte !== 0))) throw new Error('An unsigned payer transaction was expected.')
  assertFresh(payment)
  const proofTermsHash = digest({ x402Version: challenge.x402Version, resource: challenge.resource, accepted: accept })
  return { hash, proofTermsHash, payment, attempt: { version: 1, owner: { accountScope: scope, payer: job.payer, walletId: job.payer }, intent,
    nonce: job.token, createdAt: job.createdAt, requestId, paymentId, reviewExpiresAt: expiresAt, submitted: false } }
}

export function createJobPrivatePayClient(fetcher: typeof fetch = fetch) {
  const privatePay = createPrivatePayClient(fetcher)
  async function request(path: string, signal: AbortSignal, post?: { body?: object; key?: string; proof?: PaymentProof }): Promise<JobResponse> {
    const headers = new Headers({ accept: 'application/json' })
    if (post?.body) headers.set('content-type', 'application/json')
    if (post?.key) headers.set('Idempotency-Key', field(post.key, uuid))
    if (post?.proof) headers.set('PAYMENT-SIGNATURE', encodeProof(post.proof))
    const response = await fetcher(`${PRIVATEPAY_ORIGIN}/api/${path}`, { method: post ? 'POST' : 'GET', headers,
      body: post?.body && canonical(post.body), credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
    const data: unknown = await response.json().catch(() => ({}))
    signal.throwIfAborted()
    return { status: response.status, data: object(data), required: response.headers.get('PAYMENT-REQUIRED') }
  }
  async function capability(service: JobService, signal: AbortSignal) {
    const result = await request(`${createPath(service)}/privatepay/idempotency`, signal)
    const expected = service.seller ? 'external_privatepay' : 'privatepay'
    if (result.status !== 200 || result.data.version !== 1 || result.data.scope !== expected) {
      throw new Error(`Hosted ${service.seller ? 'seller' : 'first-party'} checkout has not confirmed keyed PrivatePAY v1 (HTTP ${result.status}).`)
    }
    if (!await privatePay.railReady(signal)) throw new Error('Exchange reports that the PrivatePAY rail is unavailable.')
  }
  return { capability, merchant: privatePay.route,
    async start(service: JobService, job: JobPurchase, inputText: string, signal: AbortSignal) {
      const input = exchangeInput(inputText)
      if (digest(input) !== job.inputHash || job.serviceId !== service.id || job.seller !== !!service.seller || job.submitted || job.recovery || job.observeOnly || !unresolvedPrivatePayJob(job)) throw new Error('Restore the original service input to recover this purchase.')
      const result = await request(createPath(service), signal, { key: job.token, body: { service_id: job.serviceId, input, payer: job.payer, payment_mode: 'privatepay' } })
      // A keyed validation rejection has no job or checkout. Provider and ambiguous errors keep the reservation.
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
      if (result.status !== 402 && !(result.status === 202 && result.data.code === 'PRIVATEPAY_CHECKOUT_PENDING')) responseError(result)
      return identify(job, result)
    },
    async review(job: JobPurchase, scope: string, signal: AbortSignal) {
      if (job.submitted || job.recovery || job.observeOnly || !unresolvedPrivatePayJob(job)) throw new Error('Check the original job before taking any payment action.')
      const merchant = await privatePay.route(signal)
      const requestedAt = Date.now()
      const result = await request(`${jobPath(job)}/privatepay/challenge`, signal, {})
      if (result.status === 410 && result.data.code === 'JOB_QUOTE_EXPIRED' && result.data.job_id === job.jobId && result.data.request_id === job.requestId) throw new ExpiredPrivateJobQuote()
      if (result.status === 202 && result.data.status === 'pending' && result.data.job_id === job.jobId &&
        (!result.data.request_id || result.data.request_id === job.requestId) && (!result.data.payment_id || result.data.payment_id === job.paymentId)) return
      if (result.status !== 402) responseError(result)
      const review = await inspectJobChallenge(job, merchant, result, scope, requestedAt)
      signal.throwIfAborted()
      return review
    },
    async observe(job: JobPurchase, signal: AbortSignal): Promise<JobObservation> {
      const result = await request(jobPath(job), signal)
      if (result.status !== 200) responseError(result)
      const data = result.data, status = data.status
      if (data.id !== job.jobId || data.payment_mode !== 'privatepay' ||
        (data.service_id !== undefined && data.service_id !== job.serviceId) ||
        (status !== 'awaiting_payment' && status !== 'running' && status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'recovery_required')) throw new Error(sameJobError)
      if (status !== 'completed' || !data.receipt_id) return { status, paymentVerified: data.payment_status === 'verified' }
      const receiptId = field(data.receipt_id, receiptPattern)
      if (job.receiptId && receiptId !== job.receiptId) throw new Error(sameJobError)
      const receipt = await request(`receipts/${receiptId}`, signal)
      if (receipt.status !== 200 || receipt.data.receipt_id !== receiptId || receipt.data.payment_mode !== 'privatepay' ||
        receipt.data.status !== 'VERIFIED' || receipt.data.service !== 'privatepay.x402' || receipt.data.job_id !== null ||
        receipt.data.privacy_boundary !== 'payment_and_purchase_metadata_redacted_from_public_receipt') {
        return { status, paymentVerified: data.payment_status === 'verified' }
      }
      return { status, receiptId, paymentVerified: true }
    },
    async submit(job: JobPurchase, proof: PaymentProof, signal: AbortSignal) {
      if (!job.submitted || job.expired || job.recovery || job.observeOnly || job.receiptId || !job.quote || proof.resource.url !== resource(job) || proof.accepted.extra.resource !== resource(job) ||
        proof.accepted.extra.payer !== job.payer || proof.accepted.payTo !== job.quote.recipient || proof.accepted.amount !== job.quote.amount ||
        proof.payload.paymentId !== job.paymentId || proof.accepted.extra.paymentId !== job.paymentId ||
        proof.x402Version !== 2 || digest({ x402Version: proof.x402Version, resource: proof.resource, accepted: proof.accepted }) !== job.quote.proofTermsHash) throw new Error(sameJobError)
      const result = await request(`${jobPath(job)}/privatepay`, signal, { proof, body: { payer: job.payer } })
      if (result.data.job_id !== job.jobId) responseError(result)
      if (result.status === 202 && result.data.status === 'pending') return 'pending' as const
      if ((result.status === 200 && result.data.status === 'completed') || result.data.status === 'recovery_required') return 'observe' as const
      responseError(result)
    },
  }
}
