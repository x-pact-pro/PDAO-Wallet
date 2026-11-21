import {
  PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, address, canonical, encodeBase64, encodeProof, object, paymentBody,
} from './privatepay.ts'
import type { PaymentAttempt, PaymentProof } from './privatepay.ts'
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
export type PaymentHttpResponse = { status: number; body: Record<string, unknown>; paymentRequired: string | null; retryAfterSeconds?: number }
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

export const PRIVATEPAY_STATUS_ENDPOINT = `${PRIVATEPAY_ORIGIN}/api/privatepay/x402/status`
export type PrivatePayStatusProof = Readonly<{ payer: string; requestId: string; paymentId: string; issuedAt: number }>
export type PrivatePayStatusSigner = (proof: PrivatePayStatusProof, signal: AbortSignal) => Promise<Uint8Array>

export function privatePayStatusMessage(proof: PrivatePayStatusProof): Uint8Array {
  if (address(proof.payer) !== proof.payer || !/^pp_[a-f0-9]{32}$/.test(proof.requestId)
    || !/^[a-f0-9]{64}$/.test(proof.paymentId) || !/^\d{10}$/.test(String(proof.issuedAt))) {
    throw new Error('Invalid payer or purchase reference for this status read.')
  }
  return new TextEncoder().encode(['PrivateDAO PrivatePAY status v1', `origin=${PRIVATEPAY_ORIGIN}`, `payer=${proof.payer}`,
    `request_id=${proof.requestId}`, `payment_id=${proof.paymentId}`, `issued_at=${proof.issuedAt}`].join('\n'))
}

export async function signExternalPrivatePayStatus(connected: Extract<ConnectedExternalWallet, { chain: 'solana' }>, proof: PrivatePayStatusProof): Promise<Uint8Array> {
  const message = privatePayStatusMessage(proof)
  const feature = (connected.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  const currentAccount = () => connected.wallet.accounts.find(account => account.address === proof.payer
    && bs58.encode(new Uint8Array(account.publicKey)) === proof.payer && account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignMessage))
  const account = currentAccount()
  if (connected.address !== proof.payer || connected.account.address !== proof.payer || !connected.wallet.chains.includes('solana:mainnet')
    || (connected.solanaChain && connected.solanaChain !== 'solana:mainnet') || !account || !feature?.signMessage) {
    throw new Error('Connect the original payer with a wallet that supports signing status messages.')
  }
  const [result, extra] = await feature.signMessage({ account, message: message.slice() })
  if (!currentAccount() || extra || !result || result.signedMessage?.length !== message.length
    || !message.every((byte, i) => byte === result.signedMessage[i]) || (result.signatureType && result.signatureType !== 'ed25519')) {
    throw new Error('The wallet changed the payer or the signed status message.')
  }
  return result.signature.slice()
}

export function createPrivatePayStatusReader(endpoint: string, sign: PrivatePayStatusSigner, fetchImpl: typeof fetch = fetch): PaymentStatusReader {
  const url = new URL(endpoint)
  if (url.href !== PRIVATEPAY_STATUS_ENDPOINT) throw new Error('Use the Exchange service checkout status endpoint.')
  return async (attempt, signal) => {
    const query = new URL(url)
    if (!attempt.paymentId || !attempt.requestId) throw new Error('This checkout has no recoverable payment reference yet.')
    query.searchParams.set('payment_id', attempt.paymentId)
    query.searchParams.set('request_id', attempt.requestId)
    const proof = Object.freeze({ payer: attempt.owner.payer, requestId: attempt.requestId, paymentId: attempt.paymentId, issuedAt: Math.floor(Date.now() / 1000) })
    const message = privatePayStatusMessage(proof)
    signal.throwIfAborted()
    const signature = await sign(proof, signal)
    if (!(signature instanceof Uint8Array) || signature.length !== 64 || !await verifyAsync(signature, message, bs58.decode(proof.payer), { zip215: false })) {
      throw new Error('The status signature does not match the original payer.')
    }
    signal.throwIfAborted()
    const response = await fetchImpl(query, {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { accept: 'application/json', authorization: `PrivatePAY-Status ${proof.payer}.${proof.issuedAt}.${encodeBase64(signature)}` }, signal,
    })
    if (response.status === 401 || response.status === 403) {
      throw new Error('Payer authorization was declined or expired. Sign a new status message to check again.')
    }
    if (response.status === 404 || response.status === 501) throw new Error('A matching Exchange checkout is unavailable. The original attempt is retained.')
    if (![200, 202].includes(response.status)) throw new Error(`Payment status is unavailable (HTTP ${response.status}). The original attempt is retained.`)
    const body = object(await response.json())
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
    return {
      status: body.status as PaymentObservation['status'], reference,
      retryAfterSeconds: retryDelay(body, response.headers.get('retry-after')),
    }
  }
}

export function createPrivatePayClient(fetchImpl: typeof fetch = fetch, statusReader?: PaymentStatusReader) {
  async function request(path: string, body: unknown, signal: AbortSignal, proof?: PaymentProof): Promise<PaymentHttpResponse> {
    const response = await fetchImpl(`${PRIVATEPAY_ORIGIN}/api/privatepay/${path}`, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        ...(proof ? { 'PAYMENT-SIGNATURE': encodeProof(proof) } : {}),
      },
      body: JSON.stringify(body),
    })
    const result = object(await response.json())
    return {
      status: response.status, body: result, paymentRequired: response.headers.get('PAYMENT-REQUIRED'),
      retryAfterSeconds: retryDelay(result, response.headers.get('retry-after')),
    }
  }
  return {
    async route(signal: AbortSignal): Promise<string> {
      const response = await fetchImpl(`${PRIVATEPAY_ORIGIN}/api/privatepay/route-audit`, {
        method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', headers: { accept: 'application/json' }, signal,
      })
      const value = object(await response.json())
      if (!response.ok || value.read_only !== true || value.asset !== PRIVATEPAY_USDC
        || value.merchant_pay_to_matches_treasury !== true || value.privatepay_x402_pay_to !== value.treasury
        || typeof value.treasury !== 'string') throw new Error('The service merchant destination could not be verified.')
      return value.treasury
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
      if (result.status >= 200 && result.status < 300 && result.body.isValid === true) return { status: 'valid' }
      if ([400, 401, 403, 422].includes(result.status) || result.body.status === 'rejected') return { status: 'rejected' }
      return { status: 'unknown', retryAfterSeconds: result.retryAfterSeconds ?? 2 }
    },
    async submit(attempt: PaymentAttempt, proof: PaymentProof, signal: AbortSignal): Promise<PaymentObservation> {
      const result = await request('x402', paymentBody(attempt), signal, proof)
      matchOptional(result.body, attempt)
      if (result.status === 200 && result.body.status === 'paid') {
        const receipt = object(result.body.payment_response)
        const reference = safeReference(receipt.transaction)
        if (result.body.request_id !== attempt.requestId || receipt.success !== true
          || receipt.network !== PRIVATEPAY_NETWORK || !reference) throw new Error('Settlement returned an incomplete or mismatched receipt.')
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
