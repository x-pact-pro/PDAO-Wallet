import { PublicKey } from '@solana/web3.js'
import bs58 from 'bs58'
import { isWalletConnectPayEntryLink } from './paymentEntryIntent'
import { address, decodeBase64, encodeBase64, inspectPaymentTransaction, object, PRIVATEPAY_NETWORK, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR, type PaymentAccept } from './privatepay'
import { PRIVATEPAY_ORIGINS } from './exchangeOrigin'
import type { PreparedSolanaTransaction } from './walletVault'

const magic = 'https://payments.magicblock.app'
const magicPrefix = `${magic}/v1/payment-links/`
const sellerPrefixes = PRIVATEPAY_ORIGINS.map(origin => `${origin}/api/registry/services/`)
const hex = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
export type MerchantLink = { rail: 'magicblock'; url: string; merchant: string; id: string }
export type SellerLink = { rail: 'exchange'; url: string; serviceId: string; agentId: string; mode: 'direct' | 'privatepay' }
export type ExternalLink = MerchantLink | SellerLink | { rail: 'walletconnect'; url: string }

export function parseExternalLink(url: string): ExternalLink {
  if (url.length > 500 || /[\s\\#]/.test(url)) throw new Error('Enter a complete merchant payment link without extra parameters.')
  if (isWalletConnectPayEntryLink(url)) return { rail: 'walletconnect', url }
  if (url.startsWith(magicPrefix)) {
    const parts = url.slice(magicPrefix.length).split('/')
    if (parts.length === 2 && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(parts[0]) && hex.test(parts[1]) &&
        PublicKey.isOnCurve(new PublicKey(address(parts[0])).toBytes())) {
      return { rail: 'magicblock', url, merchant: parts[0], id: parts[1] }
    }
  }
  const sellerPrefix = sellerPrefixes.find(prefix => url.startsWith(prefix))
  if (sellerPrefix) {
    const suffix = '?payment_mode=privatepay'
    const mode = url.endsWith(suffix) ? 'privatepay' : 'direct'
    const encoded = url.slice(sellerPrefix.length, mode === 'privatepay' ? -suffix.length : undefined)
    const serviceId = decodeURIComponent(encoded)
    const match = /^external\.(agent_[A-Za-z0-9_-]{8,100})\.[A-Za-z0-9_.:-]{1,120}$/.exec(serviceId)
    if (match && (encoded === serviceId || encoded === encodeURIComponent(serviceId))) {
      return { rail: 'exchange', url: sellerPrefix + encodeURIComponent(serviceId) + (mode === 'privatepay' ? suffix : ''), serviceId, agentId: match[1], mode }
    }
  }
  throw new Error('Use a MagicBlock public offer, a registered Agent Exchange service link, or a WalletConnect Pay merchant link.')
}

export function atomic(value: unknown, zero = false): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || (!zero && value === '0') || BigInt(value) > 18446744073709551615n) {
    throw new Error('Invalid quoted USDC amount.')
  }
  return value
}

async function digest(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

export type MerchantOffer = MerchantLink & { amount: string; expiresInSeconds: number; description?: string; resource?: string; requestHash?: string }
export type MerchantCheckout = { offer: MerchantOffer; payer: string; id: string; reference: string; token: string }
export type MerchantStatus = { status: 'created' | 'pending' | 'paid' | 'expired' | 'failed'; expiresAt: number; signature?: string }
export type MerchantReview = { checkout: MerchantCheckout; accept: PaymentAccept; expiresAt: number }
export type MerchantSignature = { wire: string; signature: string; wireHash: string }

function publicText(value: unknown, limit: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.length > limit || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)) throw new Error('Invalid merchant offer metadata.')
  return value
}

// Resource is merchant-supplied order metadata. It is only compared as text.
export async function readMerchantOffer(link: MerchantLink, signal: AbortSignal, fetcher = fetch): Promise<MerchantOffer> {
  const parsed = parseExternalLink(link.url)
  if (parsed.rail !== 'magicblock') throw new Error('Invalid MagicBlock link.')
  const value = await magicRequest(`/v1/payment-links/${parsed.merchant}/${parsed.id}`, signal, fetcher)
  if (value.id !== parsed.id || value.merchantId !== parsed.merchant || value.recipient !== parsed.merchant || value.cluster !== 'mainnet-private' ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || !Number.isInteger(value.expiresInSeconds) ||
      Number(value.expiresInSeconds) < 60 || Number(value.expiresInSeconds) > 86400 ||
      typeof value.externalReference !== 'string' || value.externalReference.length > 128 || !value.externalReference ||
      await digest(`link:${JSON.stringify([parsed.merchant, value.externalReference])}`) !== parsed.id ||
      (value.requestHash !== undefined && (typeof value.requestHash !== 'string' || !hex.test(value.requestHash)))) {
    throw new Error('The merchant, offer ID or private Mainnet network differs from the link.')
  }
  const resource = publicText(value.resource, 2048)
  if (resource && !['http:', 'https:'].includes(new URL(resource).protocol)) throw new Error('Invalid merchant resource metadata.')
  return { ...parsed, amount: atomic(value.amount), expiresInSeconds: Number(value.expiresInSeconds),
    description: publicText(value.description, 256), resource, requestHash: value.requestHash as string | undefined }
}

async function magicRequest(path: string, signal: AbortSignal, fetcher: typeof fetch, method = 'GET', headers: Record<string, string> = {}, body?: object) {
  const response = await fetcher(magic + path, { method, headers: { accept: 'application/json', ...headers, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body), cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) })
  if (!response.ok) throw new Error(`MagicBlock returned HTTP ${response.status}. Check the original offer or checkout.`)
  return object(await response.json())
}

function checkStatus(checkout: MerchantCheckout, value: Record<string, unknown>, expectedSignature?: string): MerchantStatus {
  const { offer, id } = checkout
  if (!hex.test(id) || value.id !== id || value.payer !== checkout.payer || value.recipient !== offer.merchant || value.merchantId !== offer.merchant ||
      value.externalReference !== checkout.reference || value.amount !== offer.amount || value.resource !== (offer.resource ?? `${magic}/v1/payments/${id}`) ||
      value.description !== offer.description || value.requestHash !== offer.requestHash || value.mint !== PRIVATEPAY_USDC ||
      value.cluster !== 'mainnet-private' || value.settlement !== 'ephemeral-rollup') throw new Error('The checkout terms differ from the original merchant offer and payer.')
  const status = value.status
  const expiresAt = typeof value.expiresAt === 'string' ? Date.parse(value.expiresAt) : NaN
  if (!Number.isFinite(expiresAt) || !['created', 'pending', 'paid', 'expired', 'failed'].includes(String(status))) throw new Error('Invalid MagicBlock payment status.')
  const signature = value.signature
  if ((status === 'created' || status === 'expired') && signature !== undefined) throw new Error('Unexpected signature on an unsubmitted merchant payment.')
  if ((status === 'pending' || status === 'paid' || status === 'failed') && (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) ||
      bs58.decode(signature).length !== 64 || (expectedSignature && signature !== expectedSignature))) throw new Error('The provider receipt does not match the original signature.')
  return { status: status as MerchantStatus['status'], expiresAt, signature: signature as string | undefined }
}

async function merchantIdentity(link: MerchantLink, payer: string, key: string) {
  const hash = await digest(JSON.stringify([payer, key]))
  const reference = `link:${link.id}:${hash.slice(0, 32)}`
  return { reference, id: await digest(`payment:${JSON.stringify([link.merchant, reference])}`) }
}

export async function openMerchantCheckout(offer: MerchantOffer, payer: string, key: string, signal: AbortSignal, fetcher = fetch) {
  const link = parseExternalLink(offer.url)
  if (link.rail !== 'magicblock' || link.id !== offer.id || link.merchant !== offer.merchant || address(payer) === offer.merchant ||
      !PublicKey.isOnCurve(new PublicKey(payer).toBytes()) || !uuid.test(key)) {
    throw new Error('Choose a signing wallet different from the original merchant.')
  }
  const { reference, id } = await merchantIdentity(link, payer, key)
  const result = await magicRequest(`/v1/payment-links/${link.merchant}/${link.id}/checkouts`, signal, fetcher, 'POST', { 'Idempotency-Key': key }, { payer })
  if (result.checkoutUrl !== `${magic}/v1/payments/${id}` || typeof result.accessToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.accessToken)) {
    throw new Error('The provider returned an unexpected checkout identity.')
  }
  const checkout = { offer, payer, reference, id, token: result.accessToken }
  return { checkout, observation: checkStatus(checkout, object(result.payment)) }
}

function originalRequest(checkout: MerchantCheckout, suffix: '' | '/prepare' | '/settle', signal: AbortSignal, fetcher: typeof fetch, body?: object) {
  if (!hex.test(checkout.id)) throw new Error('Invalid original payment ID.')
  return magicRequest(`/v1/payments/${checkout.id}${suffix}`, signal, fetcher, suffix ? 'POST' : 'GET', { Authorization: `Bearer ${checkout.token}` }, body)
}

export async function merchantStatus(checkout: MerchantCheckout, signature: string | undefined, signal: AbortSignal, fetcher = fetch) {
  return checkStatus(checkout, await originalRequest(checkout, '', signal, fetcher), signature)
}

export async function prepareMerchantPayment(checkout: MerchantCheckout, signal: AbortSignal, fetcher = fetch): Promise<MerchantReview> {
  const value = await originalRequest(checkout, '/prepare', signal, fetcher)
  const { status, expiresAt } = checkStatus(checkout, object(value.payment))
  const fees = object(value.fees)
  if (status !== 'created' || expiresAt <= Date.now() || value.validator !== PRIVATEPAY_VALIDATOR || fees.tokens !== '0' || fees.lamports !== '0' ||
      typeof value.transactionBase64 !== 'string' || typeof value.recentBlockhash !== 'string' || !Number.isSafeInteger(value.lastValidBlockHeight) || Number(value.lastValidBlockHeight) < 1) {
    throw new Error('MagicBlock could not prepare a current zero-fee payment on the supported validator.')
  }
  // Adapt the provider's native preparation to the Wallet's existing exact SPL transfer + memo inspector.
  const accept: PaymentAccept = { scheme: 'exact-magicblock', network: PRIVATEPAY_NETWORK, asset: PRIVATEPAY_USDC, amount: checkout.offer.amount,
    payTo: checkout.offer.merchant, maxTimeoutSeconds: Math.ceil((expiresAt - Date.now()) / 1000), extra: {
      paymentId: checkout.id, merchantId: checkout.offer.merchant, payer: checkout.payer, resource: String(object(value.payment).resource),
      cluster: 'mainnet-private', settlement: 'ephemeral-rollup', validator: PRIVATEPAY_VALIDATOR, assetTransferMethod: 'delegated-spl', paymentFlow: 'upfront',
      expiresAt: new Date(expiresAt).toISOString(), transaction: value.transactionBase64, recentBlockhash: address(value.recentBlockhash), lastValidBlockHeight: Number(value.lastValidBlockHeight),
    } }
  const tx = await inspectPaymentTransaction(accept)
  if (tx.signatures.some(s => s.signature) || encodeBase64(await tx.serialize({ requireAllSignatures: false })) !== value.transactionBase64) throw new Error('Expected one canonical unsigned merchant payment.')
  return { checkout, accept, expiresAt }
}

export async function signMerchantPayment(review: MerchantReview, sign: (prepared: PreparedSolanaTransaction) => Promise<string>, signal: AbortSignal): Promise<MerchantSignature> {
  const { accept, checkout, expiresAt } = review
  const fresh = () => { signal.throwIfAborted(); if (Date.now() >= expiresAt) throw new Error('The original checkout has expired.') }
  fresh()
  const original = encodeBase64((await inspectPaymentTransaction(accept)).serializeMessage())
  fresh()
  const wire = await sign({ transactionBase64: accept.extra.transaction, requiredSigners: [checkout.payer], version: 'legacy' })
  fresh()
  const tx = await inspectPaymentTransaction(accept, wire)
  if (!tx.signature || encodeBase64(tx.serializeMessage()) !== original || !await tx.verifySignatures(true)) throw new Error('The signer returned a different or invalid payment.')
  if (encodeBase64(await tx.serialize()) !== wire) throw new Error('Expected the canonical signed merchant payment.')
  return { wire, signature: bs58.encode(tx.signature), wireHash: await digest(wire) }
}

/** Restore the original single-signature wire from MagicBlock's immutable preparation. No signer or replacement blockhash. */
export async function restoreMerchantSignature(review: MerchantReview, signature: string, wireHash: string): Promise<MerchantSignature> {
  const bytes = decodeBase64(review.accept.extra.transaction, 1644)
  const originalSignature = bs58.decode(signature)
  // Canonical Solana legacy encoding: compact signature count, 64 bytes per signer, then the message.
  if (bytes[0] !== 1 || bytes.length <= 65 || bytes.subarray(1, 65).some(Boolean) || originalSignature.length !== 64) {
    throw new Error('The original merchant transaction could not be restored.')
  }
  bytes.set(originalSignature, 1)
  const wire = encodeBase64(bytes)
  if (await digest(wire) !== wireHash) throw new Error('The prepared transaction differs from the original signed bytes.')
  const tx = await inspectPaymentTransaction(review.accept, wire)
  if (!await tx.verifySignatures(true)) throw new Error('The original payment signature could not be verified.')
  return { signature, wireHash, wire }
}

export function canRetryMerchant(status: MerchantStatus, saved: MerchantReservation, signerId?: string) {
  return status.status === 'created' && !status.signature && status.expiresAt > Date.now() &&
    Boolean(signerId && saved.signerId === signerId && saved.signature && saved.wireHash)
}

export async function submitMerchantPayment(review: MerchantReview, signed: MerchantSignature, signal: AbortSignal, fetcher = fetch) {
  const original = await restoreMerchantSignature(review, signed.signature, signed.wireHash)
  if (original.wire !== signed.wire) throw new Error('The submitted bytes differ from the original signed payment.')
  signal.throwIfAborted()
  if (Date.now() >= review.expiresAt) throw new Error('The original checkout has expired.')
  const value = await originalRequest(review.checkout, '/settle', signal, fetcher, { transactionBase64: original.wire })
  return checkStatus(review.checkout, value, signed.signature)
}

type MerchantReservation = { key: string; signature?: string; wireHash?: string; signerId?: string }
// One purchase across records sharing an address. A retry is also bound to the original selected signer.
export function merchantRecordKey(scope: string, payer: string, url = '') {
  return `pdao-magicblock-link:v1:${encodeURIComponent(scope)}:${address(payer)}:${url}`
}
function merchantReservation(value: unknown): MerchantReservation {
  const data = object(value)
  if (typeof data.key !== 'string' || !uuid.test(data.key) || (data.signature !== undefined && (typeof data.signature !== 'string' ||
      !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(data.signature) || bs58.decode(data.signature).length !== 64)) ||
      (data.wireHash !== undefined && (typeof data.wireHash !== 'string' || !hex.test(data.wireHash) || !data.signature)) ||
      (data.signerId !== undefined && typeof data.signerId !== 'string')) throw new Error('The saved original purchase needs recovery on this device.')
  return { key: data.key, signature: data.signature as string | undefined, wireHash: data.wireHash as string | undefined, signerId: data.signerId as string | undefined }
}

function merchantHistory(storage: Storage, name: string): MerchantReservation[] {
  const raw = storage.getItem(name)
  if (raw === null) return []
  const data = object(JSON.parse(raw))
  if (data.version === undefined) return [merchantReservation(data)]
  if (data.version !== 2 || !Array.isArray(data.purchases) || !data.purchases.length) throw new Error('Invalid saved merchant purchase history.')
  const purchases = data.purchases.map(merchantReservation)
  if (new Set(purchases.map(row => row.key)).size !== purchases.length) throw new Error('Duplicate saved merchant purchase.')
  return purchases
}

function writeMerchantHistory(storage: Storage, name: string, purchases: MerchantReservation[]) {
  // The active reservation and all prior capabilities change in one atomic storage write under the offer lock.
  storage.setItem(name, JSON.stringify({ version: 2, purchases }))
}

export function reserveMerchant(storage: Storage, name: string, originalKey?: string): MerchantReservation {
  const purchases = merchantHistory(storage, name)
  if (originalKey) {
    const original = purchases.find(row => row.key === originalKey)
    if (!original) throw new Error('The original merchant purchase could not be recovered on this device.')
    return original
  }
  const active = purchases.at(-1)
  if (active) return active
  const first = { key: crypto.randomUUID() }
  writeMerchantHistory(storage, name, [first])
  return first
}

export function terminalMerchantStatus(status: MerchantStatus) {
  return status.status === 'expired' || status.status === 'failed' || status.status === 'paid'
}

export function isCurrentMerchantPurchase(storage: Storage, name: string, key: string) {
  return merchantHistory(storage, name).at(-1)?.key === key
}

export function startNextMerchantPurchase(storage: Storage, name: string, originalKey: string, status: MerchantStatus) {
  const purchases = merchantHistory(storage, name)
  if (purchases.at(-1)?.key !== originalKey) throw new Error('A later purchase already exists. Open it from the original checkouts.')
  if (!terminalMerchantStatus(status)) throw new Error('The provider has not confirmed a terminal result for this purchase.')
  const next = { key: crypto.randomUUID() }
  writeMerchantHistory(storage, name, [...purchases, next])
  return next
}

export function recordMerchantDispatch(storage: Storage, name: string, key: string, signed: MerchantSignature, signerId: string) {
  const purchases = merchantHistory(storage, name)
  const current = purchases.at(-1)
  if (!current || current.key !== key || current.signature) throw new Error('Check the original payment status before submitting again.')
  writeMerchantHistory(storage, name, [...purchases.slice(0, -1), { key, signerId, signature: signed.signature, wireHash: signed.wireHash }])
}

export type SavedMerchantPurchase = { url: string; id: string; key: string; latest: boolean }

export async function savedMerchantPurchases(storage: Storage, scope: string, payer: string): Promise<SavedMerchantPurchase[]> {
  const prefix = merchantRecordKey(scope, payer)
  const entries: Promise<SavedMerchantPurchase>[] = []
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i)
    if (!name?.startsWith(prefix)) continue
    const link = parseExternalLink(name.slice(prefix.length))
    if (link.rail !== 'magicblock') continue
    const records = merchantHistory(storage, name)
    for (const [index, { key }] of records.entries()) {
      entries.push(merchantIdentity(link, payer, key).then(({ id }) => ({ url: link.url, id, key, latest: index === records.length - 1 })))
    }
  }
  return Promise.all(entries)
}
