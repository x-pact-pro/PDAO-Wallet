import {
  PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, address, canonical, decodeBase64, encodeBase64, encodeProof, expectedRequestId, object, paymentBody, paymentIntent, reviewServiceQuote,
} from './privatepay.ts'
import type { PaymentAttempt, PaymentIntent, PaymentOwner, PaymentProof } from './privatepay.ts'
import { privatePayCheckoutOrigin, privatePayRecordOrigin, type PrivatePayOrigin } from './exchangeOrigin.ts'
import { verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import type { ConnectedExternalWallet } from './externalWallets.ts'

export type PaymentObservation = {
  status: 'created' | 'pending' | 'paid' | 'failed' | 'expired' | 'unknown'
  reference?: string
  retryAfterSeconds?: number
}
export type Verification = { status: 'valid' | 'pending' | 'rejected' | 'unknown'; retryAfterSeconds?: number }
export type PaymentHttpResponse = { status: number; body: Record<string, unknown>; paymentRequired: string | null; paymentResponse: string | null; retryAfterSeconds?: number }
export type PaymentStatusReader = (attempt: PaymentAttempt, signal: AbortSignal) => Promise<PaymentObservation>

const retryDelay = (body: Record<string, unknown>, header: string | null): number | undefined => {
  const value = Number(header ?? body.retry_after_seconds ?? body.retryAfterSeconds)
  return Number.isFinite(value) && value > 0 ? Math.min(300, Math.max(1, Math.ceil(value))) : undefined
}
function safeReference(value: unknown): string | undefined {
  return typeof value === 'string' && /^privatepay:[a-f0-9]{32}$/.test(value) ? value : undefined
}
function matchOptional(body: Record<string, unknown>, attempt: PaymentAttempt) {
  for (const [key, expected] of [['request_id', attempt.requestId], ['payment_id', attempt.paymentId], ['payer', attempt.owner.payer]]) {
    if (body[key!] != null && body[key!] !== expected) throw new Error('The payment response belongs to a different attempt.')
  }
}

// Bound both response headers and body. A user's time in a signing prompt is separate.
async function requestJson(fetchImpl: typeof fetch, url: URL | string, init: RequestInit, signal: AbortSignal, timeoutMs = 30_000) {
  signal.throwIfAborted()
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('PrivatePAY timed out. Check the original attempt before making another payment.')), timeoutMs)
  try {
    const response = await fetchImpl(url, { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal })
    const body = object(await response.json())
    controller.signal.throwIfAborted()
    return { response, body }
  } catch (error) {
    controller.signal.throwIfAborted()
    if (error instanceof SyntaxError) throw new Error('The provider returned an unreadable response. The original attempt is retained.')
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

export const PRIVATEPAY_STATUS_ENDPOINT = `${PRIVATEPAY_ORIGIN}/api/privatepay/x402/status`
export type PrivatePayStatusProof = Readonly<{ origin: PrivatePayOrigin; payer: string; requestId: string; paymentId: string; issuedAt: number }>
export type PrivatePayStatusSigner = (proof: PrivatePayStatusProof, signal: AbortSignal) => Promise<Uint8Array>

export function privatePayStatusMessage(proof: PrivatePayStatusProof): Uint8Array {
  if (address(proof.payer) !== proof.payer || !/^pp_[a-f0-9]{32}$/.test(proof.requestId)
    || !/^[a-f0-9]{64}$/.test(proof.paymentId) || !/^\d{10}$/.test(String(proof.issuedAt))) {
    throw new Error('Invalid payer or purchase reference for this status read.')
  }
  return new TextEncoder().encode(['PrivateDAO PrivatePAY status v1', `origin=${privatePayRecordOrigin(proof.origin)}`, `payer=${proof.payer}`,
    `request_id=${proof.requestId}`, `payment_id=${proof.paymentId}`, `issued_at=${proof.issuedAt}`].join('\n'))
}

export type PrivatePayJobResultProof = PrivatePayStatusProof & Readonly<{ jobId: string; receiptId: string }>

export function privatePayJobResultMessage(proof: PrivatePayJobResultProof): Uint8Array {
  if (address(proof.payer) !== proof.payer || !/^job_[A-Za-z0-9-]{1,80}$/.test(proof.jobId)
    || !/^pp_[a-f0-9]{32}$/.test(proof.requestId) || !/^[a-f0-9]{64}$/.test(proof.paymentId)
    || !/^rvr_[a-f0-9]{32}$/.test(proof.receiptId) || !Number.isSafeInteger(proof.issuedAt) || !/^\d{10}$/.test(String(proof.issuedAt))) {
    throw new Error('This purchase is missing its original service result references.')
  }
  return new TextEncoder().encode(['PrivateDAO PrivatePAY job delivery v1', `origin=${privatePayRecordOrigin(proof.origin)}`, `payer=${proof.payer}`,
    `job_id=${proof.jobId}`, `receipt_id=${proof.receiptId}`, `request_id=${proof.requestId}`, `payment_id=${proof.paymentId}`,
    `issued_at=${proof.issuedAt}`].join('\n'))
}

export function signExternalPrivatePayJobResult(connected: Extract<ConnectedExternalWallet, { chain: 'solana' }>, proof: PrivatePayJobResultProof) {
  return signExternalReadMessage(connected, proof.payer, privatePayJobResultMessage(proof))
}

export async function signExternalPrivatePayStatus(connected: Extract<ConnectedExternalWallet, { chain: 'solana' }>, proof: PrivatePayStatusProof): Promise<Uint8Array> {
  return signExternalReadMessage(connected, proof.payer, privatePayStatusMessage(proof))
}

async function signExternalReadMessage(connected: Extract<ConnectedExternalWallet, { chain: 'solana' }>, payer: string, message: Uint8Array): Promise<Uint8Array> {
  const feature = (connected.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  const currentAccount = () => connected.wallet.accounts.find(account => account.address === payer
    && bs58.encode(new Uint8Array(account.publicKey)) === payer && account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignMessage))
  const account = currentAccount()
  if (connected.address !== payer || connected.account.address !== payer || !connected.wallet.chains.includes('solana:mainnet')
    || (connected.solanaChain && connected.solanaChain !== 'solana:mainnet') || !account || !feature?.signMessage) {
    throw new Error('Connect the original payer with a wallet that supports signing status messages.')
  }
  const [result, extra] = await feature.signMessage({ account, message: message.slice() })
  if (!currentAccount() || extra || !result || result.signedMessage?.length !== message.length
    || !message.every((byte, i) => byte === result.signedMessage[i]) || (result.signatureType && result.signatureType !== 'ed25519')) {
    throw new Error('The wallet changed the payer or the signed read message.')
  }
  return result.signature.slice()
}

export function createPrivatePayStatusReader(endpoint: string, sign: PrivatePayStatusSigner, fetchImpl: typeof fetch = fetch): PaymentStatusReader {
  const url = new URL(endpoint)
  if (url.href !== PRIVATEPAY_STATUS_ENDPOINT) throw new Error('Use the Exchange service checkout status endpoint.')
  return async (attempt, signal) => {
    const query = new URL(url)
    if (!attempt.paymentId || !attempt.requestId) throw new Error('This checkout has no recoverable payment reference yet.')
    if (attempt.requestId !== await expectedRequestId(attempt)) throw new Error('The stored request does not match the original purchase terms.')
    query.searchParams.set('payment_id', attempt.paymentId)
    query.searchParams.set('request_id', attempt.requestId)
    const proof = Object.freeze({ origin: privatePayRecordOrigin(attempt.origin), payer: attempt.owner.payer, requestId: attempt.requestId, paymentId: attempt.paymentId, issuedAt: Math.floor(Date.now() / 1000) })
    const message = privatePayStatusMessage(proof)
    signal.throwIfAborted()
    const signature = await sign(proof, signal)
    if (!(signature instanceof Uint8Array) || signature.length !== 64 || !await verifyAsync(signature, message, bs58.decode(proof.payer), { zip215: false })) {
      throw new Error('The status signature does not match the original payer.')
    }
    signal.throwIfAborted()
    const { response, body } = await requestJson(fetchImpl, query, {
      method: 'GET', headers: { accept: 'application/json', authorization: `PrivatePAY-Status ${proof.payer}.${proof.issuedAt}.${encodeBase64(signature)}` },
    }, signal)
    if (response.status === 401 || response.status === 403) {
      throw new Error('Payer authorization was declined or expired. Sign a new status message to check again.')
    }
    if (response.status === 404 || response.status === 501) throw new Error('A matching Exchange checkout is unavailable. The original attempt is retained.')
    if (![200, 202].includes(response.status)) throw new Error(`Payment status is unavailable (HTTP ${response.status}). The original attempt is retained.`)
    const expected = {
      version: 1, read_only: true, request_id: attempt.requestId, payment_id: attempt.paymentId,
      payer: attempt.owner.payer, resource: attempt.intent.resource, provider_id: attempt.intent.providerId,
      amount_base_units: attempt.intent.amount, asset: PRIVATEPAY_USDC, network: PRIVATEPAY_NETWORK,
      payTo: attempt.intent.recipient,
    }
    if (Object.entries(expected).some(([key, value]) => body[key] !== value)) throw new Error('The status response does not match the original payment.')
    if (!['created', 'pending', 'paid', 'failed', 'expired'].includes(String(body.status))) throw new Error('The provider returned an unknown payment state.')
    if (response.status === 202 && body.status !== 'pending') throw new Error('The pending response contains a conflicting payment state.')
    const reference = safeReference(body.reference)
    if (body.status === 'paid' && !reference) throw new Error('The paid status lacks a valid private receipt reference.')
    if (body.status !== 'paid' && body.reference != null) throw new Error('The receipt and reported payment state disagree.')
    return {
      status: body.status as PaymentObservation['status'], reference,
      retryAfterSeconds: retryDelay(body, response.headers.get('retry-after')),
    }
  }
}

export function createPrivatePayClient(fetchImpl: typeof fetch = fetch, statusReader?: PaymentStatusReader, timeoutMs = 30_000,
  apiOrigin: PrivatePayOrigin = PRIVATEPAY_ORIGIN) {
  async function request(path: string, body: unknown, signal: AbortSignal, proof?: PaymentProof): Promise<PaymentHttpResponse> {
    const { response, body: result } = await requestJson(fetchImpl, `${apiOrigin}/api/privatepay/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        ...(proof ? { 'PAYMENT-SIGNATURE': encodeProof(proof) } : {}),
      },
      body: JSON.stringify(body),
    }, signal, timeoutMs)
    return {
      status: response.status, body: result, paymentRequired: response.headers.get('PAYMENT-REQUIRED'),
      paymentResponse: response.headers.get('PAYMENT-RESPONSE'), retryAfterSeconds: retryDelay(result, response.headers.get('retry-after')),
    }
  }
  return {
    async railReady(signal: AbortSignal) {
      const { response, body } = await requestJson(fetchImpl, `${apiOrigin}/api/privatepay/status`, { method: 'GET' }, signal, timeoutMs)
      return response.ok && body.status === 'enabled' && body.protocol === 'x402-v2'
        && body.enabled === true && body.operational === true
        && body.privacy_rail === 'magicblock-private-ephemeral-rollup'
        && Array.isArray(body.supported_payment_networks) && body.supported_payment_networks.includes(PRIVATEPAY_NETWORK)
    },
    async route(signal: AbortSignal): Promise<string> {
      const { response, body: value } = await requestJson(fetchImpl, `${apiOrigin}/api/privatepay/route-audit`, {
        method: 'GET', headers: { accept: 'application/json' },
      }, signal, timeoutMs)
      if (!response.ok || value.read_only !== true || value.asset !== PRIVATEPAY_USDC
        || value.merchant_pay_to_matches_treasury !== true || value.privatepay_x402_pay_to !== value.treasury
        || typeof value.treasury !== 'string') throw new Error('The service merchant destination could not be verified.')
      return value.treasury
    },
    async quote(owner: PaymentOwner, input: PaymentIntent, signal: AbortSignal) {
      const intent = paymentIntent(input)
      address(owner.payer)
      if (owner.payer === intent.recipient) throw new Error('Select a paying wallet different from the merchant wallet.')
      const attempt: PaymentAttempt = { version: 1, origin: privatePayCheckoutOrigin(intent.resource), owner, intent, nonce: crypto.randomUUID(), createdAt: Date.now(), submitted: false }
      const result = await request('x402/requirements', paymentBody(attempt), signal)
      if (result.status !== 200) throw new Error(`Service quote unavailable (HTTP ${result.status}).`)
      return reviewServiceQuote(attempt, result.body, attempt.createdAt)
    },
    challenge: (attempt: PaymentAttempt, signal: AbortSignal) => request('x402', paymentBody(attempt), signal),
    async verify(attempt: PaymentAttempt, proof: PaymentProof, signal: AbortSignal): Promise<Verification> {
      const result = await request('x402/verify', {
        x402Version: 2, request_id: attempt.requestId, paymentPayload: proof, paymentRequirements: proof.accepted,
      }, signal)
      matchOptional(result.body, attempt)
      if (result.status === 202 || result.body.status === 'pending' || result.body.provider_status === 202) {
        return { status: 'pending', retryAfterSeconds: result.retryAfterSeconds ?? 2 }
      }
      if ([400, 401, 403, 422].includes(result.status) || result.body.status === 'rejected' || result.body.isValid === false) return { status: 'rejected' }
      if (result.status === 200 && result.body.operation === 'verify' && result.body.status === 'valid' && result.body.isValid === true
        && result.body.request_id === attempt.requestId && result.body.payment_id === attempt.paymentId) return { status: 'valid' }
      return { status: 'unknown', retryAfterSeconds: result.retryAfterSeconds ?? 2 }
    },
    async submit(attempt: PaymentAttempt, proof: PaymentProof, signal: AbortSignal): Promise<PaymentObservation> {
      const result = await request('x402', paymentBody(attempt), signal, proof)
      matchOptional(result.body, attempt)
      if (result.status === 200 && result.body.status === 'paid') {
        const receipt = object(result.body.payment_response)
        const reference = safeReference(receipt.transaction)
        if (!attempt.paymentId || result.body.payment_id !== attempt.paymentId || result.body.request_id !== attempt.requestId
          || object(receipt.extensions).request_id !== attempt.requestId || receipt.success !== true
          || receipt.network !== PRIVATEPAY_NETWORK || !reference) throw new Error('Settlement returned an incomplete or mismatched receipt.')
        if (result.paymentResponse && canonical(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(result.paymentResponse)))) !== canonical(receipt)) {
          throw new Error('The settlement receipt header and body disagree. Check this payment’s status.')
        }
        return { status: 'paid', reference }
      }
      if (result.status === 202 || result.body.status === 'pending' || result.status >= 500) {
        return { status: 'pending', retryAfterSeconds: result.retryAfterSeconds ?? 2 }
      }
      // A failed transport/public wrapper does not prove no payment was accepted.
      return { status: 'unknown', retryAfterSeconds: result.retryAfterSeconds }
    },
    async readStatus(attempt: PaymentAttempt, signal: AbortSignal) {
      if (!statusReader) throw new Error('An authorized Exchange payment-status reader is not connected. The original payment is retained; no settlement was resubmitted.')
      return statusReader(structuredClone(attempt), signal)
    },
    assertProof(attempt: PaymentAttempt, proof: PaymentProof) {
      if (proof.payload.paymentId !== attempt.paymentId || proof.accepted.extra.paymentId !== attempt.paymentId
        || proof.accepted.extra.payer !== attempt.owner.payer || proof.accepted.payTo !== attempt.intent.recipient
        || proof.accepted.amount !== attempt.intent.amount || proof.resource.url !== attempt.intent.resource
        || canonical(proof.resource.url) !== canonical(proof.accepted.extra.resource)) {
        throw new Error('The signed proof does not belong to this payment attempt.')
      }
    },
  }
}
export type PrivatePayClient = ReturnType<typeof createPrivatePayClient>
