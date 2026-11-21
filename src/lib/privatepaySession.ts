import {
  address, assertFresh, canonical, expectedRequestId, object, paymentIntent, reviewChallenge, signPayment,
} from './privatepay.ts'
import type { PaymentAttempt, PaymentIntent, PaymentOwner, PaymentProof, ReviewedPayment } from './privatepay.ts'
import type { PaymentObservation, PrivatePayClient } from './privatepayClient.ts'
import type { PreparedSolanaTransaction } from './walletVault.ts'

export type PaymentState = {
  attempt?: PaymentAttempt
  review?: ReviewedPayment
  stage: 'idle' | 'challenge' | 'review' | 'verification_pending' | 'verified' | 'pending' | 'paid' | 'failed' | 'expired'
  busy: boolean
  error: string
  reference?: string
  retryAt?: number
}
type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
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
  const storageKey = `pdao-privatepay:v1:${encodeURIComponent(canonical(owner))}`
  const listeners = new Set<() => void>()
  let disposed = false
  let controller: AbortController | undefined
  let proof: PaymentProof | undefined // Never persisted or logged.
  let state: PaymentState = { stage: 'idle', busy: false, error: '' }

  try {
    const saved = storage.getItem(storageKey)
    if (saved) {
      if (saved.length > 8192) throw new Error('Oversized payment recovery record.')
      const record = object(JSON.parse(saved))
      const attempt = object(record.attempt) as PaymentAttempt
      if (attempt.version !== 1 || canonical(attempt.owner) !== canonical(owner)
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(attempt.nonce) || !Number.isFinite(attempt.createdAt)
        || typeof attempt.submitted !== 'boolean'
        || (attempt.paymentId != null && !/^[a-f0-9]{64}$/.test(attempt.paymentId))
        || (attempt.requestId != null && !/^pp_[a-f0-9]{32}$/.test(attempt.requestId))
        || (attempt.reviewExpiresAt != null && !Number.isFinite(attempt.reviewExpiresAt))) throw new Error('Invalid payment recovery record.')
      attempt.intent = paymentIntent(attempt.intent)
      address(attempt.owner.payer)
      // Persisted claims cannot establish payment success; always observe again.
      state = { stage: attempt.submitted ? 'pending' : 'challenge', attempt, busy: false, error: '' }
    }
  } catch {
    state = { stage: 'pending', busy: false, error: 'Payment recovery storage could not be read safely. Reconcile the original payment before starting another.' }
  }

  const current = () => !disposed && options.isCurrent()
  const guard = () => { if (!current()) throw new Error('The payment account changed. Return to the original account to recover this attempt.') }
  const publish = (next: PaymentState, persist = false) => {
    guard()
    if (persist && next.attempt) {
      // Explicit allowlist: no unsigned/signed transaction, proof, token, or vault secret.
      const a = next.attempt
      storage.setItem(storageKey, JSON.stringify({ attempt: {
        version: 1, owner: a.owner, intent: a.intent, nonce: a.nonce, createdAt: a.createdAt,
        requestId: a.requestId, paymentId: a.paymentId, reviewExpiresAt: a.reviewExpiresAt, submitted: a.submitted,
      } }))
    }
    state = next
    for (const listener of listeners) listener()
  }
  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (!current() || state.busy) return
    controller = new AbortController()
    publish({ ...state, busy: true, error: '' })
    try { await work(controller.signal) }
    catch (error) {
      if (current()) publish({ ...state, error: error instanceof Error ? error.message : 'PrivatePAY is unavailable. The original attempt is retained.' })
    } finally {
      if (current()) publish({ ...state, busy: false })
    }
  }
  const observe = (result: PaymentObservation, statusRead = false) => {
    const attempt = state.attempt && statusRead && ['pending', 'paid'].includes(result.status)
      ? { ...state.attempt, submitted: true } : state.attempt
    const stage = result.status === 'paid' || result.status === 'failed' || result.status === 'expired'
      ? result.status : attempt?.submitted ? 'pending' : state.stage
    publish({
      ...state, attempt, stage, reference: result.reference,
      retryAt: result.retryAfterSeconds ? now() + result.retryAfterSeconds * 1000 : undefined,
      error: result.status === 'unknown' ? 'The payment outcome is not confirmed. Check this attempt’s status before making another payment.' : '',
    }, statusRead)
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    async requestQuote(input: PaymentIntent) {
      return run(async signal => {
        if (state.stage === 'pending' || state.attempt?.submitted) throw new Error('Read the existing payment status before starting another payment.')
        const intent = paymentIntent(input)
        address(owner.payer)
        if (owner.payer === intent.recipient) throw new Error('Select a paying wallet different from the merchant wallet.')
        if (state.attempt && canonical(state.attempt.intent) !== canonical(intent)) throw new Error('Start a new payment explicitly before changing the approved terms.')
        let attempt: PaymentAttempt = state.attempt ?? {
          version: 1, owner: { ...owner }, intent, nonce: (options.nonce ?? (() => crypto.randomUUID()))(),
          createdAt: now(), submitted: false,
        }
        publish({ ...state, attempt, stage: 'challenge', review: undefined }, true)
        if (now() < (state.retryAt ?? 0)) throw new Error('Wait for the provider’s retry interval before resuming this checkout.')
        const recipient = await client.route(signal)
        guard()
        if (recipient !== intent.recipient) throw new Error('The selected recipient differs from this service’s merchant. No payment was prepared.')
        const requestedAt = now()
        const result = await client.challenge(attempt, signal)
        guard()
        if (result.body.payment_id != null) {
          if (typeof result.body.payment_id !== 'string' || !/^[a-f0-9]{64}$/.test(result.body.payment_id)) throw new Error('Invalid checkout reference.')
          attempt = { ...attempt, paymentId: result.body.payment_id, requestId: await expectedRequestId(attempt) }
          guard()
          publish({ ...state, attempt }, true)
        }
        if (result.status === 202 || result.body.status === 'pending') {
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
        publish({ ...state, attempt, review, stage: 'review', retryAt: undefined }, true)
      })
    },
    async signAndVerify(signer: (prepared: PreparedSolanaTransaction) => Promise<string>) {
      return run(async signal => {
        if (!state.review || !state.attempt || state.attempt.submitted) throw new Error('Request and review this payment before signing.')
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
        publish({ ...state, attempt, stage: 'pending' }, true)
        const result = await client.submit(attempt, proof, signal)
        guard()
        proof = undefined
        observe(result)
      })
    },
    async readStatus() {
      return run(async signal => {
        if (!state.attempt) throw new Error('No original payment reference is available. Reconcile it with the provider.')
        if (now() < (state.retryAt ?? 0)) throw new Error('Wait for the provider’s retry interval before checking again.')
        const result = await client.readStatus(state.attempt, signal)
        guard()
        observe(result, true)
      })
    },
    reset() {
      guard()
      if (state.busy || (state.stage === 'pending' && !state.attempt)
        || (state.attempt?.submitted && !['paid', 'failed', 'expired'].includes(state.stage))) {
        throw new Error('The original payment is unresolved. Check its status before starting another.')
      }
      storage.removeItem(storageKey)
      proof = undefined
      publish({ stage: 'idle', busy: false, error: '' })
    },
    dispose() {
      disposed = true
      controller?.abort()
      proof = undefined
      listeners.clear()
    },
  }
}
