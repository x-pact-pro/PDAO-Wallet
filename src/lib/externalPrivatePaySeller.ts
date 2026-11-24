import { PublicKey } from '@solana/web3.js'
import { createExchangePurchaseClient, ExchangeInputRejected, finishExchangeCreate, readExchangeCreate, readExchangePurchases, reserveExchangeCreate, saveExchangePurchase, withExchangePaymentLock } from './exchangePurchase'
import { address, object, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC } from './privatepay'
import { atomic, parseExternalLink, type SellerLink } from './externalPrivatePay'
import { privatePayRecordOrigin } from './exchangeOrigin'
import { createJobPrivatePayClient, inspectJobChallenge, loadPrivatePayJobs, newPrivatePayJob, storePrivatePayJob, unresolvedPrivatePayJob,
  type JobPurchase, type JobService } from './exchangeJobPrivatePay'

export type SellerOffer = SellerLink & { title: string; payout: string; owner: string; ata: string; hash: string; target: string;
  proceeds: string; platform: string; processing: string; privatePayFee: string; total: string; inputFields: string[]; source: Record<string, unknown> }

export async function readSellerOffer(link: SellerLink, treasury: string, signal: AbortSignal, fetcher = fetch): Promise<SellerOffer> {
  const original = parseExternalLink(link.url)
  if (original.rail !== 'exchange') throw new Error('Use a registered Exchange service link.')
  const url = new URL(original.url)
  const parsed = { ...original, url: PRIVATEPAY_ORIGIN + url.pathname + url.search }
  const response = await fetcher(parsed.url, { cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
  if (!response.ok) throw new Error(`Registered seller quote unavailable (HTTP ${response.status}).`)
  return validateSellerOffer(parsed, treasury, object(await response.json()))
}

async function validateSellerOffer(parsed: SellerLink, treasury: string, data: Record<string, unknown>): Promise<SellerOffer> {
  const price = object(data.pricing), seller = object(data.seller), receiver = object(data.treasury), route = object(data.checkout)
  const proceeds = atomic(price.seller_base_units), platform = atomic(price.platform_fee_base_units, true), processing = atomic(price.processing_fee_base_units, true), total = atomic(price.total_base_units)
  const protectedJob = parsed.mode === 'privatepay'
  const privatePayFee = protectedJob ? atomic(price.privatepay_fee_base_units, true) : '0'
  if (protectedJob) {
    const merchant = object(data.merchant)
    if (merchant.pay_to !== treasury || merchant.scheme !== 'exact-magicblock' || merchant.settlement !== 'ephemeral-rollup') {
      throw new Error('The protected checkout merchant differs from the collection treasury.')
    }
  }
  if (data.service_link !== parsed.url || data.service_id !== parsed.serviceId || seller.agent_id !== parsed.agentId || typeof data.title !== 'string' || !data.title || data.title.length > 256 ||
      data.network !== 'solana-mainnet-beta' || data.currency !== 'USDC' || data.mint !== PRIVATEPAY_USDC ||
      typeof data.target_network !== 'string' || !/^[a-z0-9][a-z0-9:-]{0,79}$/.test(data.target_network) ||
      !treasury || receiver.owner !== treasury || typeof receiver.token_account !== 'string' || typeof seller.payout_address !== 'string' ||
      seller.payout_address === treasury || !PublicKey.isOnCurve(new PublicKey(address(seller.payout_address)).toBytes()) ||
      typeof data.terms_hash !== 'string' || !/^[a-f0-9]{64}$/.test(data.terms_hash) || route.method !== 'POST' || route.path !== '/api/external/jobs' || route.payment_mode !== parsed.mode ||
      BigInt(total) !== BigInt(proceeds) + BigInt(platform) + BigInt(processing) + BigInt(privatePayFee)) throw new Error('The registered service returned inconsistent recipients, prices or checkout terms.')
  const [ata] = await PublicKey.findProgramAddress([new PublicKey(address(treasury)).toBytes(), new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBytes(),
    new PublicKey(PRIVATEPAY_USDC).toBytes()], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))
  if (ata.toBase58() !== receiver.token_account) throw new Error('The quoted treasury account does not belong to the configured treasury.')
  const fields = object(data.input_schema).properties
  return { ...parsed, title: data.title, payout: seller.payout_address, owner: treasury, ata: receiver.token_account, hash: data.terms_hash, target: data.target_network,
    proceeds, platform, processing, privatePayFee, total, inputFields: fields ? Object.keys(object(fields)) : [], source: data }
}

function sellerKey(scope: string, serviceId: string, payer: string) {
  return `pdao-external-seller:v1:${encodeURIComponent(scope)}:${serviceId}:${payer}`
}

export async function savedSellerOffer(link: SellerLink, treasury: string, scope: string, payer: string, storage: Storage) {
  const raw = storage.getItem(sellerKey(scope, link.serviceId, payer))
  if (raw !== null) {
    const saved = object(JSON.parse(raw))
    const source = object(saved.source)
    const original = parseExternalLink(String(source.service_link))
    if (original.rail !== 'exchange' || original.serviceId !== link.serviceId || original.mode !== link.mode) {
      throw new Error('Recover the original seller checkout using its original payment method.')
    }
    return validateSellerOffer(original, treasury, source)
  }
}

export async function createSellerHandoff(offer: SellerOffer, scope: string, payer: string, input: object, storage: Storage, signal: AbortSignal, fetcher = fetch) {
  if (address(payer) === offer.owner || payer === offer.payout) throw new Error('Choose a buyer wallet different from both the treasury and seller payout.')
  const service: JobService = { id: offer.serviceId, title: offer.title, seller: true, kind: 'paid' }
  return withExchangePaymentLock(`create:${scope}:${offer.serviceId}`, async () => {
    signal.throwIfAborted()
    const name = sellerKey(scope, offer.serviceId, payer)
    const raw = storage.getItem(name)
    const saved = raw === null ? undefined : object(JSON.parse(raw))
    const purchases = readExchangePurchases(storage, scope)
    if (saved && (object(saved.source).service_link !== offer.url || saved.hash !== offer.hash)) throw new Error('Recover the original seller link and reviewed terms first.')
    if (offer.mode === 'direct' && saved?.jobId) {
      const original = purchases.find(item => item.jobId === saved.jobId && item.serviceId === offer.serviceId && item.quotedPayer === payer)
      if (!original) throw new Error('The original Exchange job could not be restored. Check saved Exchange jobs.')
      return original
    }
    if (purchases.some(item => item.serviceId === offer.serviceId && (item.payment || (item.quote && item.quote.expiresAt > Date.now())))) {
      throw new Error('This service already has a saved purchase. Check the original job in Agent exchange.')
    }
    const previous = readExchangeCreate(storage, scope, offer.serviceId)
    if (offer.mode === 'privatepay') {
      if (previous) throw new Error('Recover the original direct Exchange request before starting a protected purchase.')
      return withExchangePaymentLock(`privatepay:${scope}:${offer.serviceId}`, () =>
        protectedSellerHandoff(offer, service, scope, payer, JSON.stringify(input), storage, name, saved, signal, fetcher))
    }
    if (loadPrivatePayJobs(storage, scope, service).some(unresolvedPrivatePayJob)) throw new Error('Recover the original protected seller job in Agent exchange.')
    if ((previous || saved) && previous?.token !== saved?.token) throw new Error('An original request already exists in Agent exchange. Recover it there.')
    // A generic marketplace replay omits expected_terms_hash. Reserve its slot with replay disabled there;
    // only this adapter can replay the keyed POST with all original link terms.
    const { attempt, replay } = reserveExchangeCreate(storage, scope, offer.serviceId, input, false, payer)
    const reservation = { ...saved, hash: offer.hash, token: attempt.token, source: offer.source }
    storage.setItem(name, JSON.stringify(reservation))
    // Keep the normal Wallet client’s quote parsing and custody-account checks. Bind its create to the reviewed resolver terms.
    const exchange = createExchangePurchaseClient(async (url, init) => {
      if (url === `${PRIVATEPAY_ORIGIN}/api/external/jobs/idempotency` && init?.method === 'GET') return fetcher(url, init)
      if (url !== `${PRIVATEPAY_ORIGIN}/api/external/jobs` || init?.method !== 'POST') throw new Error('Unexpected seller checkout route.')
      const response = await fetcher(url, { ...init, body: JSON.stringify({ service_id: offer.serviceId, input, payer, payment_mode: 'direct', expected_terms_hash: offer.hash }) })
      if (response.status === 409 && object(await response.clone().json()).code === 'SERVICE_LINK_TERMS_CHANGED') {
        finishExchangeCreate(storage, scope, offer.serviceId, attempt.token)
        storage.removeItem(name)
        throw new Error('The registered seller changed the terms. Review the link again for the new price.')
      }
      if (response.status === 201) {
        const intent = object(object(await response.clone().json()).payment_intent)
        if (intent.expected_terms_hash !== offer.hash || intent.expected_payer !== payer || intent.seller_agent_id !== offer.agentId ||
            `external.${offer.agentId}.${intent.seller_service_id}` !== offer.serviceId) throw new Error('The Exchange quote did not bind the reviewed service, payer and terms.')
      }
      return response
    })
    const result = await exchange.start(offer.serviceId, input, true, { ...attempt, idempotent: true }, signal).catch(error => {
      if (error instanceof ExchangeInputRejected && !replay) {
        finishExchangeCreate(storage, scope, offer.serviceId, attempt.token)
        storage.removeItem(name)
      }
      throw error
    })
    const purchase = result.purchase, quote = purchase.quote
    if (saved?.pendingJobId && saved.pendingJobId !== purchase.jobId) throw new Error('Exchange returned a different job for the original purchase.')
    if (quote && (quote.owner !== offer.owner || quote.tokenAccount !== offer.ata || quote.units !== offer.total || quote.target !== offer.target ||
        quote.seller?.payoutAddress !== offer.payout || quote.seller.proceeds !== offer.proceeds || quote.seller.platformFee !== offer.platform || quote.seller.processingFee !== offer.processing)) {
      throw new Error('The payable job differs from the fee breakdown or recipients you reviewed.')
    }
    signal.throwIfAborted()
    if (result.pending) {
      storage.setItem(name, JSON.stringify({ ...reservation, pendingJobId: purchase.jobId }))
      throw new Error('The original seller quote is pending. Recover it here with the same input and payer.')
    }
    const original = saveExchangePurchase(storage, scope, purchase)
    storage.setItem(name, JSON.stringify({ hash: offer.hash, jobId: original.jobId, source: offer.source }))
    finishExchangeCreate(storage, scope, offer.serviceId, attempt.token)
    return original
  })
}

async function protectedSellerHandoff(offer: SellerOffer, service: JobService, scope: string, payer: string, inputText: string, storage: Storage,
  name: string, saved: Record<string, unknown> | undefined, signal: AbortSignal, fetcher: typeof fetch) {
  signal.throwIfAborted()
  const jobs = loadPrivatePayJobs(storage, scope, service)
  const original = saved && jobs.find(job => job.token === saved.token && job.payer === payer)
  if (original?.jobId) return original
  if (jobs.some(item => item.token !== original?.token && unresolvedPrivatePayJob(item)) || saved?.adopted) throw new Error('Recover the existing PrivatePAY job in Agent exchange.')
  const draft = { ...newPrivatePayJob(service, payer, inputText), origin: saved ? privatePayRecordOrigin(saved.origin) : PRIVATEPAY_ORIGIN }
  if (original && privatePayRecordOrigin(original.origin) !== draft.origin) throw new Error('Recover the original protected seller purchase.')
  if (saved && (typeof saved.token !== 'string' || saved.inputHash !== draft.inputHash || !Number.isSafeInteger(saved.createdAt))) {
    throw new Error('Restore the original service input to recover this protected purchase.')
  }
  const reservation = saved ?? { origin: draft.origin, token: draft.token, inputHash: draft.inputHash, createdAt: draft.createdAt, hash: offer.hash, source: offer.source }
  const job: JobPurchase = { ...draft, token: String(reservation.token), createdAt: Number(reservation.createdAt),
    ...(saved?.jobId ? { jobId: String(saved.jobId), requestId: String(saved.requestId) } : {}) }
  const hold: JobPurchase = original ?? { ...draft, token: job.token, createdAt: job.createdAt, recovery: true }
  function releaseRejected() {
    storePrivatePayJob(storage, scope, service, hold, { ...draft, token: job.token, createdAt: job.createdAt, rejected: true })
    storage.removeItem(name)
  }
  let challenge: Parameters<typeof inspectJobChallenge>[2] | undefined
  const client = createJobPrivatePayClient(async (url, init) => {
    if (init?.method === 'GET') return fetcher(url, init)
    if (url !== `${PRIVATEPAY_ORIGIN}/api/external/jobs` || init?.method !== 'POST') throw new Error('Unexpected protected seller checkout route.')
    const response = await fetcher(url, { ...init, body: JSON.stringify({ ...object(JSON.parse(String(init.body))), expected_terms_hash: offer.hash }) })
    if (response.status === 409 && object(await response.clone().json()).code === 'SERVICE_LINK_TERMS_CHANGED') {
      releaseRejected()
      throw new Error('The registered seller changed the terms. Review the link again for the new price.')
    }
    if (response.status === 402) {
      const data = object(await response.clone().json()), quote = object(data.quote)
      if (quote.expected_terms_hash !== offer.hash || typeof quote.quote_id !== 'string' || !/^q_[a-f0-9-]{36}$/.test(quote.quote_id)) {
        throw new Error('The protected quote does not bind the reviewed seller terms.')
      }
      challenge = { status: 402, data, required: response.headers.get('PAYMENT-REQUIRED') }
    }
    return response
  })
  await client.capability(service, signal)
  if (await client.merchant(signal) !== offer.owner) throw new Error('The Exchange merchant route differs from the reviewed recipient.')
  signal.throwIfAborted()
  storage.setItem(name, JSON.stringify(reservation))
  if (!original) storePrivatePayJob(storage, scope, service, undefined, hold)
  const requestedAt = Date.now()
  const next = await client.start(service, job, inputText, signal)
  signal.throwIfAborted()
  if (next.rejected && !job.jobId) {
    releaseRejected()
    throw new Error('Exchange rejected the service input or payer before creating a checkout.')
  }
  let validated = next
  if (challenge) {
    const review = await inspectJobChallenge(next, offer.owner, challenge, scope, requestedAt)
    if (review.attempt.intent.amount !== offer.total) throw new Error('The protected challenge differs from the reviewed seller total.')
    validated = { ...next, quote: { hash: review.hash, proofTermsHash: review.proofTermsHash, amount: offer.total, recipient: offer.owner, expiresAt: review.payment.expiresAt } }
  } else if (!next.recovery && !next.observeOnly && !next.expired) {
    storage.setItem(name, JSON.stringify({ ...reservation, jobId: next.jobId, requestId: next.requestId }))
    throw new Error('The original protected checkout is pending. Recover it here with the same input and payer.')
  }
  signal.throwIfAborted()
  storePrivatePayJob(storage, scope, service, hold, validated)
  storage.setItem(name, JSON.stringify({ ...reservation, jobId: validated.jobId, adopted: true }))
  return validated
}
