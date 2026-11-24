import {
  address, assertFresh, canonical, expectedRequestId, object, paymentIntent, reviewChallenge, signPayment,
} from './privatepay.ts'
import type { PaymentAttempt, PaymentIntent, PaymentOwner, PaymentProof, ReviewedPayment, ServiceQuote } from './privatepay.ts'
import { CheckoutChanged, recoveryKey, type RecoveryStorage } from './privatepayRecovery.ts'
import { privatePayCheckoutOrigin, privatePayRecordOrigin } from './exchangeOrigin.ts'
import type { PaymentObservation, PrivatePayClient } from './privatepayClient.ts'
import type { PreparedSolanaTransaction } from './walletVault.ts'

export type PaymentState = {
  attempt?: PaymentAttempt
  review?: ReviewedPayment
  stage: 'idle' | 'challenge' | 'review' | 'verification_pending' | 'verified' | 'pending' | 'paid' | 'failed' | 'expired'
  busy: boolean
  error: string
  reference?: string
  receiptVerified?: boolean
  retryAt?: number
}
type SessionOptions = {
  owner: PaymentOwner
  client: PrivatePayClient
  storage: RecoveryStorage
  isCurrent: () => boolean
  now?: () => number
  nonce?: () => string
}

/** Local account scoping is a UI/privacy boundary, never server authorization. */
export function createPrivatePaySession(options: SessionOptions) {
  const { client, storage, owner } = options
  const now = options.now ?? Date.now
  const storageKey = recoveryKey(owner)
  const listeners = new Set<() => void>()
  let disposed = false
  let controller: AbortController | undefined
  let proof: PaymentProof | undefined // Never persisted or logged.
  let recoveryCleanupError: Error | undefined
  let recoveryReady: Promise<void> = Promise.resolve()
  let state: PaymentState = { stage: 'idle', busy: false, error: '' }

  function restore() {
    state = { stage: 'idle', busy: false, error: '' }
    try {
      const saved = storage.getItem(storageKey)
      if (saved) {
        if (saved.length > 8192) throw new Error('Oversized payment recovery record.')
        const record = object(JSON.parse(saved))
        const attempt = object(record.attempt) as PaymentAttempt
        if (attempt.version !== 1 || recoveryKey(attempt.owner) !== storageKey
          || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(attempt.nonce) || !Number.isFinite(attempt.createdAt)
          || typeof attempt.submitted !== 'boolean'
          || (attempt.paymentId != null && !/^[a-f0-9]{64}$/.test(attempt.paymentId))
          || (attempt.requestId != null && !/^pp_[a-f0-9]{32}$/.test(attempt.requestId))
          || (attempt.reviewExpiresAt != null && !Number.isFinite(attempt.reviewExpiresAt))
          || (attempt.settlementReference != null && !/^privatepay:[a-f0-9]{32}$/.test(attempt.settlementReference))
          || (attempt.submitted && (!attempt.requestId || !attempt.paymentId))) throw new Error('Invalid payment recovery record.')
        attempt.intent = paymentIntent(attempt.intent)
        attempt.origin = privatePayRecordOrigin(attempt.origin)
        address(attempt.owner.payer)
        attempt.owner = { ...owner }
        // An expired checkout that never crossed the signing/submission
        // boundary is not a payment recovery case. Remove it during startup so
        // reopening or hard-refreshing Payments starts with a fresh checkout.
        if (!attempt.submitted && attempt.reviewExpiresAt != null && now() >= attempt.reviewExpiresAt) {
          const removed = storage.removeItem(storageKey)
          if (removed instanceof Promise) {
            recoveryReady = removed.catch(error => {
              recoveryCleanupError = error instanceof Error ? error : new Error('The expired checkout could not be cleared.')
            })
          }
          return
        }
        // Persisted claims cannot establish payment success; always observe again.
        state = { stage: attempt.submitted ? 'pending' : 'challenge', attempt, busy: false, error: '' }
      }
    } catch {
      state = { stage: 'pending', busy: false, error: 'Payment recovery storage could not be read safely. Reconcile the original payment before starting another.' }
    }
  }
  restore()

  const current = () => !disposed && options.isCurrent()
  const guard = () => { if (!current()) throw new Error('The payment account changed. Return to the original account to recover this attempt.') }
  const publish = (next: PaymentState) => {
    guard()
    state = next
    for (const listener of listeners) listener()
  }
  const save = async (next: PaymentState) => {
    guard()
    if (next.attempt) {
      // Explicit allowlist: no unsigned/signed transaction, proof, token, or vault secret.
      const a = next.attempt
      await storage.setItem(storageKey, JSON.stringify({ attempt: {
        version: 1, origin: a.origin, owner: a.owner, intent: a.intent, nonce: a.nonce, createdAt: a.createdAt,
        requestId: a.requestId, paymentId: a.paymentId, reviewExpiresAt: a.reviewExpiresAt, submitted: a.submitted, settlementReference: a.settlementReference,
      } }))
    }
    publish(next)
  }
  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (!current() || state.busy) return
    await recoveryReady
    if (!current()) return
    if (recoveryCleanupError) {
      publish({ ...state, error: recoveryCleanupError.message })
      return
    }
    controller = new AbortController()
    publish({ ...state, busy: true, error: '' })
    try { await work(controller.signal) }
    catch (error) {
      if (current() && error instanceof CheckoutChanged) { proof = undefined; restore() }
      if (current()) publish({ ...state, error: error instanceof Error ? error.message : 'PrivatePAY is unavailable. The original attempt is retained.' })
    } finally {
      if (current()) publish({ ...state, busy: false })
    }
  }
  const observe = async (result: PaymentObservation, statusRead = false) => {
    let attempt = state.attempt
    if (attempt?.settlementReference && (result.status !== 'paid' || attempt.settlementReference !== result.reference)) {
      publish({ ...state, stage: 'pending', receiptVerified: false, reference: undefined,
        error: 'The status and the original settlement receipt disagree. Retain this checkout and check it again.' })
      return
    }
    if (attempt && (result.status === 'paid' || (statusRead && result.status === 'pending'))) {
      attempt = { ...attempt, submitted: true, settlementReference: result.reference }
    }
    const stage = result.status === 'paid' || result.status === 'failed' || result.status === 'expired'
      ? result.status : attempt?.submitted ? 'pending' : state.stage
    await save({
      ...state, attempt, stage, reference: result.reference,
      receiptVerified: result.status === 'paid' && statusRead,
      retryAt: result.retryAfterSeconds ? now() + result.retryAfterSeconds * 1000 : undefined,
      error: result.status === 'unknown' ? 'The payment outcome is not confirmed. Check this attempt’s status before making another payment.' : '',
    })
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    async requestQuote(input: PaymentIntent, quote?: ServiceQuote) {
      return run(async signal => {
        if (state.stage === 'pending' || state.attempt?.submitted) throw new Error('Read the existing payment status before starting another payment.')
        const intent = paymentIntent(input)
        if (quote && (canonical(quote.intent) !== canonical(intent) || canonical(quote.owner) !== canonical(owner)
          || now() >= quote.expiresAt || (state.attempt && state.attempt.nonce !== quote.nonce))) throw new Error('Request a new quote for this payer and these terms.')
        address(owner.payer)
        if (owner.payer === intent.recipient) throw new Error('Select a paying wallet different from the merchant wallet.')
        if (state.attempt && canonical(state.attempt.intent) !== canonical(intent)) throw new Error('Start a new payment explicitly before changing the approved terms.')
        let attempt: PaymentAttempt = state.attempt ?? {
          version: 1, origin: privatePayCheckoutOrigin(intent.resource), owner: { ...owner }, intent, nonce: quote?.nonce ?? (options.nonce ?? (() => crypto.randomUUID()))(),
          createdAt: now(), submitted: false, reviewExpiresAt: quote?.expiresAt,
        }
        await save({ ...state, attempt, stage: 'challenge', review: undefined })
        if (now() < (state.retryAt ?? 0)) throw new Error('Wait for the provider’s retry interval before resuming this checkout.')
        const recipient = await client.route(signal)
        guard()
        if (recipient !== intent.recipient) throw new Error('The selected recipient differs from this service’s merchant. No payment was prepared.')
        const requestedAt = now()
        const result = await client.challenge(attempt, signal)
        guard()
        const requestId = await expectedRequestId(attempt)
        if (result.status === 409 && result.body.code === 'PRIVATEPAY_CHECKOUT_ALREADY_PAID' && attempt.paymentId) {
          await save({ ...state, stage: 'pending', attempt: { ...attempt, requestId, submitted: true },
            error: 'The provider reports this checkout was already paid. Sign a status message to verify its receipt.' })
          return
        }
        if (result.body.request_id != null && result.body.request_id !== requestId) throw new Error('The checkout belongs to another request.')
        if (attempt.paymentId && result.body.payment_id != null && result.body.payment_id !== attempt.paymentId) {
          throw new Error('The checkout ID changed. Check the original attempt before opening another.')
        }
        if (result.status === 202 && result.body.status === 'pending') {
          if (result.body.request_id !== requestId || (result.body.payment_id != null && (typeof result.body.payment_id !== 'string'
            || !/^[a-f0-9]{64}$/.test(result.body.payment_id)))) throw new Error('Pending checkout references do not match this purchase.')
          attempt = { ...attempt, requestId, paymentId: result.body.payment_id as string | undefined ?? attempt.paymentId }
          await save({ ...state, attempt })
          publish({ ...state, retryAt: now() + (result.retryAfterSeconds ?? 2) * 1000 })
          return
        }
        if (result.status !== 402 || result.body.error !== 'payment_required') {
          throw new Error(`Payment challenge unavailable (HTTP ${result.status}). Retry the same purchase after checking its status.`)
        }
        const review = await reviewChallenge(attempt, result.body, result.paymentRequired, requestedAt, now())
        guard()
        proof = undefined
        attempt = { ...attempt, requestId: review.requestId, paymentId: review.paymentId, reviewExpiresAt: review.expiresAt }
        await save({ ...state, attempt, review, stage: 'review', retryAt: undefined })
      })
    },
    async signAndVerify(signer: (prepared: PreparedSolanaTransaction) => Promise<string>) {
      return run(async signal => {
        if (!state.review || !state.attempt || state.attempt.submitted || !['review', 'verification_pending'].includes(state.stage)) throw new Error('Request and review this payment before signing.')
        if (now() < (state.retryAt ?? 0)) throw new Error('Wait for the provider’s retry interval before verifying again.')
        if (!proof) proof = await signPayment(state.attempt, state.review, signer, current, now)
        guard()
        assertFresh(state.review, now())
        client.assertProof(state.attempt, proof)
        publish({ ...state, stage: 'verification_pending' })
        const result = await client.verify(state.attempt, proof, signal)
        guard()
        publish({
          ...state, stage: result.status === 'valid' ? 'verified' : 'verification_pending',
          retryAt: result.retryAfterSeconds ? now() + result.retryAfterSeconds * 1000 : undefined,
          error: result.status === 'rejected' ? 'The provider rejected verification. No settlement was requested.'
            : result.status === 'unknown' ? 'Verification is not confirmed. Retrying verification reuses the same signed proof and cannot settle it.' : '',
        })
      })
    },
    async submit() {
      return run(async signal => {
        if (!state.attempt || !state.review || !proof || state.stage !== 'verified' || state.attempt.submitted) {
          throw new Error('This payment must pass verification before you confirm settlement.')
        }
        assertFresh(state.review, now())
        client.assertProof(state.attempt, proof)
        const attempt = { ...state.attempt, submitted: true }
        // Commit recovery metadata before crossing the settlement boundary.
        await save({ ...state, attempt, stage: 'pending' })
        const signed = proof
        proof = undefined
        const result = await client.submit(attempt, signed, signal)
        guard()
        await observe(result)
      })
    },
    async readStatus() {
      return run(async signal => {
        if (!state.attempt) throw new Error('No original payment reference is available. Reconcile it with the provider.')
        if (now() < (state.retryAt ?? 0)) throw new Error('Wait for the provider’s retry interval before checking again.')
        const result = await client.readStatus(state.attempt, signal)
        guard()
        await observe(result, true)
      })
    },
    reset() {
      guard()
      if (state.busy || (state.stage === 'pending' && !state.attempt)
        || (state.attempt?.submitted && !(['failed', 'expired'].includes(state.stage) || state.receiptVerified))) {
        throw new Error('The original payment is unresolved. Check its status before starting another.')
      }
      const finish = () => { proof = undefined; publish({ stage: 'idle', busy: false, error: '' }) }
      const removed = storage.removeItem(storageKey)
      if (removed instanceof Promise) {
        publish({ ...state, busy: true })
        return removed.then(finish).catch(error => {
          if (current()) {
            if (error instanceof CheckoutChanged) { proof = undefined; restore() }
            publish({ ...state, busy: false, error: error.message })
          }
        })
      }
      finish()
    },
    dispose() {
      disposed = true
      controller?.abort()
      proof = undefined
      listeners.clear()
    },
  }
}
