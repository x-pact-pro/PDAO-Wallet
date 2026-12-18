import { createHash } from 'node:crypto'
import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { privatePayJobResultMessage, type PrivatePayJobResultProof } from './privatepayClient'
import { LEGACY_PRIVATEPAY_ORIGIN, PREVIOUS_PRIVATEPAY_ORIGIN, type PrivatePayOrigin } from './exchangeOrigin'
import { blockhash } from '@solana/kit'
import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import { describe, expect, it, vi } from 'vitest'
import { createJobPrivatePayClient, ExpiredPrivateJobQuote, inspectJobChallenge, loadPrivatePayJobs, newPrivatePayJob, storePrivatePayJob, type JobPurchase, type JobService } from './exchangeJobPrivatePay'
import { canonical, PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR, type PaymentProof } from './privatepay'

const service: JobService = { id: 'verify.deep', title: 'Deep Verify', kind: 'paid' }
const payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
const merchant = '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL'
const signal = new AbortController().signal
const jobId = 'job_Fixture-01', paymentId = 'a'.repeat(64)
const resource = `${PRIVATEPAY_ORIGIN}/api/jobs/${jobId}/privatepay`
const requestId = `pp_${createHash('sha256').update(canonical({ resource, providerId: service.id, amount: '550000', nonce: null })).digest('hex').slice(0, 32)}`
const reserved = (origin: PrivatePayOrigin = PRIVATEPAY_ORIGIN) => newPrivatePayJob(service, payer, '{"fixture":true}', origin)
const bound = (): JobPurchase => ({ ...reserved(), jobId, requestId, paymentId })
const header = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
const seller: JobService = { id: 'external.agent_fixture_commerce.paid_read', title: 'Registered seller', seller: true, kind: 'paid' }
const quoteId = 'q_12345678-1234-4234-8234-123456789abc'
const expiredChallenge = () => ({
  x402Version: 2, resource: { url: resource }, accepts: [{ scheme: 'exact-magicblock', asset: PRIVATEPAY_USDC, network: PRIVATEPAY_NETWORK,
    payTo: merchant, amount: '550000', maxTimeoutSeconds: 300, extra: { resource, payer, paymentId, merchantId: merchant,
      validator: PRIVATEPAY_VALIDATOR, cluster: 'mainnet-private', settlement: 'ephemeral-rollup', paymentFlow: 'upfront',
      assetTransferMethod: 'delegated-spl', expiresAt: new Date(0).toISOString(), transaction: '', recentBlockhash: payer, lastValidBlockHeight: 1234 } }],
})
function wrap(challenge: ReturnType<typeof expiredChallenge>) {
  return { status: 402, data: { job_id: jobId, request_id: requestId, payment_required: challenge }, required: header(challenge) }
}
async function pricedCheckout(listing = service, origin: PrivatePayOrigin = PRIVATEPAY_ORIGIN, buyer = payer) {
  const challenge = expiredChallenge(), accept = challenge.accepts[0]!
  const resource = `${origin}/api/jobs/${jobId}/privatepay`
  challenge.resource.url = resource
  accept.extra.resource = resource
  accept.extra.payer = buyer
  const total = listing.seller ? '83500' : '550000'
  const id = `pp_${hash({ resource, providerId: listing.id, amount: total, nonce: null }).slice(0, 32)}`
  const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  const ata = async (owner: string) => (await PublicKey.findProgramAddress([new PublicKey(owner).toBytes(), token.toBytes(), new PublicKey(PRIVATEPAY_USDC).toBytes()],
    new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')))[0]
  const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(BigInt(total), 1)
  const tx = new Transaction({ feePayer: new PublicKey(buyer), blockhash: blockhash(accept.extra.recentBlockhash), lastValidBlockHeight: accept.extra.lastValidBlockHeight }).add(
    new TransactionInstruction({ programId: token, data, keys: [
      { pubkey: await ata(buyer), isSigner: false, isWritable: true }, { pubkey: await ata(merchant), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(buyer), isSigner: true, isWritable: false },
    ] }),
    new TransactionInstruction({ programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), keys: [], data: Buffer.from(`payment:${paymentId}`) }))
  accept.amount = total
  accept.extra.transaction = Buffer.from(await tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
  accept.extra.expiresAt = new Date(Date.now() + 120_000).toISOString()
  const terms = {
    version: 1, job_id: jobId, request_id: id, quote_id: quoteId, payment_id: paymentId, service_id: listing.id,
    input_hash: hash({ fixture: true }), payer: buyer, pay_to: merchant, currency: 'USDC', network: 'solana-mainnet-beta', mint: PRIVATEPAY_USDC,
    service_subtotal_base_units: listing.seller ? '30000' : '500000', platform_fee_base_units: listing.seller ? '3000' : '0',
    processing_fee_base_units: listing.seller ? '500' : '0', privatepay_fee_base_units: '50000', total_base_units: total,
    treasury_base_units: listing.seller ? '53000' : total, challenge_hash: hash(challenge),
  }
  return { challenge, terms, wire: { ...wrap(challenge).data, request_id: id, quote: { quote_id: quoteId, buyer_pricing: { ...terms, pricing_digest: hash(terms) } } } }
}
const keyedResponse = (body: object, challenge: unknown) => Response.json(body, { status: 402, headers: { 'PAYMENT-REQUIRED': header(challenge) } })
const audit = () => Response.json({ read_only: true, asset: PRIVATEPAY_USDC, merchant_pay_to_matches_treasury: true, treasury: merchant, privatepay_x402_pay_to: merchant })
function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return { get length() { return data.size }, clear: () => data.clear(), key: i => [...data.keys()][i] ?? null,
    getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v) }, removeItem: k => { data.delete(k) } }
}
describe('job-specific PrivatePAY', () => {
  const seed = new Uint8Array(32).fill(17)
  const receiptId = `rvr_${'b'.repeat(32)}`
  const delivered = async () => ({ ...bound(), payer: bs58.encode(await getPublicKeyAsync(seed)), receiptId })
  const authorize = (proof: PrivatePayJobResultProof) => signAsync(privatePayJobResultMessage(proof), seed)
  const deliveryBody = (job: JobPurchase, result: unknown) => ({
    job_id: job.jobId, receipt_id: job.receiptId, request_id: job.requestId, payment_id: job.paymentId,
    service_id: job.serviceId, input_hash: job.serverInputHash ?? job.inputHash, result_hash: hash(result), result,
  })
  it('reopens an untagged priced job and binds its original delivery signature to the legacy origin', async () => {
    const originalJob = await delivered()
    const { terms, wire, challenge } = await pricedCheckout(service, LEGACY_PRIVATEPAY_ORIGIN, originalJob.payer)
    const store = memoryStorage()
    const job = { ...originalJob, origin: undefined, requestId: terms.request_id, quoteId,
      challengeHash: terms.challenge_hash, buyerPricing: wire.quote.buyer_pricing }
    const key = `pdao-exchange-privatepay:1:guest:${service.id}`
    store.setItem(key, JSON.stringify([job]))
    const [saved] = loadPrivatePayJobs(store, 'guest', service)
    expect(saved?.origin).toBeUndefined()
    const review = await inspectJobChallenge(saved!, merchant, { status: 402, data: wire, required: header(challenge) }, 'guest', Date.now())
    expect(review.attempt.intent.resource).toBe(`${LEGACY_PRIVATEPAY_ORIGIN}/api/jobs/${jobId}/privatepay`)
    expect(() => storePrivatePayJob(store, 'guest', service, saved, { ...saved!, origin: PRIVATEPAY_ORIGIN })).toThrow()
    const read = vi.fn(async (url: RequestInfo | URL) => {
      expect(String(url)).toBe(`${LEGACY_PRIVATEPAY_ORIGIN}/api/jobs/${jobId}/privatepay/delivery`)
      return Response.json(deliveryBody(saved!, 'original result'))
    })
    await expect(createJobPrivatePayClient(read).delivery(saved!, receiptId, proof => {
      const original = ['PrivateDAO PrivatePAY job delivery v1', 'origin=https://agents.privatedao.org', `payer=${originalJob.payer}`,
        `job_id=${jobId}`, `receipt_id=${receiptId}`, `request_id=${terms.request_id}`, `payment_id=${paymentId}`, `issued_at=${proof.issuedAt}`].join('\n')
      expect(new TextDecoder().decode(privatePayJobResultMessage(proof))).toBe(original)
      return signAsync(new TextEncoder().encode(original), seed)
    }, signal)).resolves.toEqual({ result: 'original result' })
    expect(read).toHaveBeenCalledTimes(1)
    store.setItem(key, JSON.stringify([{ ...job, origin: 'https://elsewhere.example' }]))
    expect(() => loadPrivatePayJobs(store, 'guest', service)).toThrow('Unrecognized PrivatePAY origin')
  })
  it.each([{ result: { verification_status: 'VERIFIED' } }, { result: null }, { result: [] }])('reads the original service result with a buyer message', async ({ result }) => {
    const job = await delivered()
    const fetcher = vi.fn(async (url: RequestInfo | URL, options: RequestInit = {}) => {
      expect(String(url)).toBe(`${resource}/delivery`)
      expect(options).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
      expect(JSON.parse(String(options.body))).toEqual({ request_id: requestId, payment_id: paymentId, receipt_id: receiptId })
      const headers = new Headers(options.headers)
      expect(headers.get('authorization')).toMatch(new RegExp(`^PrivatePAY-Delivery ${job.payer}\\.\\d{10}\\.`))
      expect(headers.has('payment-signature')).toBe(false)
      return Response.json(deliveryBody(job, result))
    })
    await expect(createJobPrivatePayClient(fetcher).delivery(job, receiptId, authorize, signal)).resolves.toEqual({ result })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('preserves the receipt when the result cannot be bound to the original purchase', async () => {
    const job = await delivered(), original = deliveryBody(job, 'paid report')
    for (const key of Object.keys(original)) {
      const client = createJobPrivatePayClient(async () => Response.json({ ...original, [key]: 'changed' }))
      await expect(client.delivery(job, receiptId, authorize, signal)).rejects.toThrow(/different terms/)
    }
    for (const status of [401, 404, 409, 503]) {
      const client = createJobPrivatePayClient(async () => Response.json({}, { status }))
      await expect(client.delivery(job, receiptId, authorize, signal)).rejects.toThrow(/authorization|unavailable/)
    }
    expect(job.receiptId).toBe(receiptId)
  })
  it('only dispatches a delivery read for a current buyer signature and the saved original receipt', async () => {
    const job = await delivered(), fetcher = vi.fn<typeof fetch>(), sign = vi.fn(authorize)
    const client = createJobPrivatePayClient(fetcher)
    await expect(client.delivery(job, `rvr_${'0'.repeat(32)}`, sign, signal)).rejects.toThrow()
    await expect(client.delivery({ ...job, requestId: undefined }, receiptId, sign, signal)).rejects.toThrow()
    expect(sign).not.toHaveBeenCalled()
    await expect(client.delivery(job, receiptId, proof => authorize({ ...proof, receiptId: `rvr_${'1'.repeat(32)}` }), signal)).rejects.toThrow(/signature/)
    const controller = new AbortController()
    await expect(client.delivery(job, receiptId, proof => {
      controller.abort()
      return authorize(proof)
    }, controller.signal)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each([service, seller])('keeps the exact keyed $id breakdown through public review, delivery and reload', async listing => {
    const { challenge, terms, wire } = await pricedCheckout(listing)
    const receiptId = 'rvr_' + 'b'.repeat(32)
    const publicChallenge = { job_id: jobId, request_id: terms.request_id, payment_required: challenge }
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/route-audit')) return audit()
      if (path.endsWith('/challenge')) return keyedResponse(publicChallenge, challenge)
      if (path === `/api/jobs/${jobId}`) return Response.json({ id: jobId, payment_mode: 'privatepay', status: 'completed', receipt_id: receiptId })
      if (path === `/api/receipts/${receiptId}`) return Response.json({ receipt_id: receiptId, payment_mode: 'privatepay', service: 'privatepay.x402',
        job_id: null, status: 'VERIFIED', privacy_boundary: 'payment_and_purchase_metadata_redacted_from_public_receipt' })
      return keyedResponse(wire, challenge)
    })
    const store = memoryStorage(), client = createJobPrivatePayClient(fetcher)
    const posted = await client.start(listing, newPrivatePayJob(listing, payer, '{"fixture":true}'), '{"fixture":true}', signal,
      listing.seller ? 'c'.repeat(64) : undefined)
    expect(posted).toMatchObject({ jobId, requestId: terms.request_id, quoteId, paymentId, challengeHash: terms.challenge_hash, buyerPricing: wire.quote.buyer_pricing })
    storePrivatePayJob(store, 'guest', listing, undefined, posted)
    const [saved] = loadPrivatePayJobs(store, 'guest', listing)
    const review = await client.review(saved!, 'guest', signal)
    expect(review?.pricingDigest).toBe(wire.quote.buyer_pricing.pricing_digest)
    expect(review?.attempt.intent).toMatchObject({ amount: terms.total_base_units, recipient: terms.pay_to })
    const submitted = { ...posted, submitted: true, quote: { hash: review!.hash, proofTermsHash: review!.proofTermsHash, pricingDigest: review!.pricingDigest,
      amount: terms.total_base_units, recipient: merchant, expiresAt: review!.payment.expiresAt } }
    storePrivatePayJob(store, 'guest', listing, posted, submitted)
    expect((await client.observe(submitted, signal)).receiptId).toBe(receiptId)
    storePrivatePayJob(store, 'guest', listing, submitted, { ...submitted, receiptId })
    expect(loadPrivatePayJobs(store, 'guest', listing)[0]).toEqual({ ...submitted, receiptId })
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it.each([
    ['version', 2], ['job_id', 'job_Other'], ['request_id', `pp_${'f'.repeat(32)}`], ['quote_id', `q_${crypto.randomUUID()}`],
    ['input_hash', 'b'.repeat(64)], ['payment_id', 'c'.repeat(64)], ['payer', merchant], ['pay_to', PRIVATEPAY_VALIDATOR],
    ['service_id', seller.id], ['currency', 'SOL'], ['mint', merchant], ['network', 'solana-devnet'], ['challenge_hash', 'e'.repeat(64)],
    ['platform_fee_base_units', '00'], ['processing_fee_base_units', -1], ['service_subtotal_base_units', '499999'],
    ['total_base_units', '550001'], ['treasury_base_units', '50000'], ['additional_fee', '100'], ['pricing_digest', 'f'.repeat(64)],
  ])('rejects an invalid keyed %s even with a recomputed pricing digest', async (key, value) => {
    const { challenge, terms, wire } = await pricedCheckout()
    const replacement = { ...terms, [key]: value }
    const buyer_pricing = { ...replacement, pricing_digest: key === 'pricing_digest' ? value : hash(replacement) }
    const client = createJobPrivatePayClient(async () => keyedResponse({ ...wire, quote: { quote_id: quoteId, buyer_pricing } }, challenge))
    await expect(client.start(service, reserved(), '{"fixture":true}', signal)).rejects.toThrow()
  })

  it('rejects changed allocations with identical signed total, a new quote ID, and loss of the keyed breakdown on replay', async () => {
    const { wire, terms, challenge } = await pricedCheckout(seller)
    let body: object = wire
    const client = createJobPrivatePayClient(async () => keyedResponse(body, challenge))
    const job = await client.start(seller, newPrivatePayJob(seller, payer, '{"fixture":true}'), '{"fixture":true}', signal, 'c'.repeat(64))
    for (const changed of [
      { ...terms, service_subtotal_base_units: '29999', processing_fee_base_units: '501' },
      { ...terms, quote_id: `q_${crypto.randomUUID()}` }, { ...terms, treasury_base_units: '53500' },
    ]) {
      body = { ...wire, quote: { quote_id: changed.quote_id, buyer_pricing: { ...changed, pricing_digest: hash(changed) } } }
      await expect(client.start(seller, job, '{"fixture":true}', signal, 'c'.repeat(64))).rejects.toThrow('different terms')
    }
    body = { ...wire, quote: { quote_id: quoteId } }
    await expect(client.start(seller, job, '{"fixture":true}', signal, 'c'.repeat(64))).rejects.toThrow('different terms')
  })

  it('refuses a proof for a different saved request, amount, recipient or reviewed allocation before dispatch', async () => {
    const { wire, challenge } = await pricedCheckout()
    const keyed = createJobPrivatePayClient(async () => keyedResponse(wire, challenge))
    const saved = await keyed.start(service, reserved(), '{"fixture":true}', signal)
    const review = await inspectJobChallenge(saved, merchant, { status: 402, data: wire, required: header(challenge) }, 'guest', Date.now())
    const quote = { amount: review.attempt.intent.amount, recipient: merchant, hash: review.hash,
      proofTermsHash: review.proofTermsHash, pricingDigest: review.pricingDigest, expiresAt: review.payment.expiresAt }
    const proof: PaymentProof = { x402Version: 2, resource: review.payment.challenge.resource, accepted: review.payment.challenge.accepts[0],
      payload: { paymentId, transaction: 'fixture' } }
    const fetcher = vi.fn(async () => Response.json({ job_id: jobId, status: 'pending' }, { status: 202 }))
    const client = createJobPrivatePayClient(fetcher)
    const job = { ...saved, submitted: true, quote }
    for (const changed of [{ ...job, requestId: `pp_${'0'.repeat(32)}` }, { ...job, quoteId: `q_${crypto.randomUUID()}` },
      { ...job, quote: { ...quote, recipient: payer } }, { ...job, quote: { ...quote, amount: '550001' } },
      { ...job, quote: { ...quote, pricingDigest: 'a'.repeat(64) } }, { ...job, buyerPricing: undefined }]) {
      await expect(client.submit(changed, proof, signal)).rejects.toThrow()
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('leaves a paid legacy record recoverable by original job and receipt, and an unsigned total-only record without a signer review', async () => {
    const receiptId = 'rvr_' + 'c'.repeat(32), job = bound()
    const legacy = { ...job, submitted: true, quote: { hash: 'a'.repeat(64), recipient: merchant, amount: '550000', expiresAt: 1 } }
    const store = memoryStorage(); store.setItem(`pdao-exchange-privatepay:1:guest:${service.id}`, JSON.stringify([legacy]))
    const [saved] = loadPrivatePayJobs(store, 'guest', service)
    expect(saved).toEqual(legacy)
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith(`/jobs/${jobId}`) ?
      Response.json({ id: jobId, payment_mode: 'privatepay', status: 'completed', receipt_id: receiptId }) :
      Response.json({ receipt_id: receiptId, payment_mode: 'privatepay', status: 'VERIFIED', job_id: null, service: 'privatepay.x402',
        privacy_boundary: 'payment_and_purchase_metadata_redacted_from_public_receipt' }))
    const client = createJobPrivatePayClient(fetcher)
    await expect(client.review(job, 'guest', signal)).rejects.toThrow('itemized quote')
    await expect(client.review(saved!, 'guest', signal)).rejects.toThrow('original job')
    expect(fetcher).not.toHaveBeenCalled()
    expect((await client.observe(saved!, signal)).receiptId).toBe(receiptId)
    storePrivatePayJob(store, 'guest', service, saved, { ...legacy, receiptId })
    expect(loadPrivatePayJobs(store, 'guest', service)).toEqual([{ ...legacy, receiptId }])
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([`${PRIVATEPAY_ORIGIN}/api/jobs/${jobId}`, `${PRIVATEPAY_ORIGIN}/api/receipts/${receiptId}`])
  })
  it('checks the live rail and keyed v1 capability before first-party checkout', async () => {
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/api/jobs/privatepay/idempotency')
      ? Response.json({ version: 1, scope: 'privatepay', idempotency_key_format: 'uuidv4', payer_scoped: true })
      : String(url).endsWith('/api/external/jobs/privatepay/idempotency')
        ? Response.json({ version: 1, scope: 'external_privatepay', idempotency_key_format: 'uuidv4', payer_scoped: true, terms_hash_binding: true })
      : Response.json({
        status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
        privacy_rail: 'magicblock-private-ephemeral-rollup',
        supported_payment_networks: [PRIVATEPAY_NETWORK],
      }))
    const client = createJobPrivatePayClient(fetcher)
    await expect(client.capability(service, signal)).resolves.toBe(PRIVATEPAY_ORIGIN)
    await expect(client.capability(seller, signal)).resolves.toBe(PRIVATEPAY_ORIGIN)
    expect(fetcher).toHaveBeenCalledTimes(4)
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
      `${PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`, `${PRIVATEPAY_ORIGIN}/api/external/jobs/privatepay/idempotency`,
    ]))
    expect(() => newPrivatePayJob({ ...service, id: 'privatepay.x402' }, payer, '{}')).toThrow()
  })
  it('uses a healthy allowlisted endpoint when the primary endpoint has not deployed keyed v1', async () => {
    const status = { status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
      privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [PRIVATEPAY_NETWORK] }
    const keyed = { version: 1, scope: 'privatepay', idempotency_key_format: 'uuidv4', payer_scoped: true }
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url)
      if (value.startsWith(PRIVATEPAY_ORIGIN)) {
        if (value.endsWith('/api/privatepay/status')) return Response.json(status)
        return Response.json({ error: 'not_found' }, { status: 404 })
      }
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/privatepay/status`) return Response.json(status)
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`)
        return Response.json(keyed)
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs` && init?.method === 'POST')
        return Response.json({ error: 'request_failed', message: 'Invalid provider accounts.', code: 'PRIVATEPAY_INVALID_PAYMENT_ACCOUNTS' }, { status: 400 })
      throw new Error(`Unexpected PrivatePAY request: ${value}`)
    })
    const client = createJobPrivatePayClient(fetcher)
    const route = await client.capability(service, signal)
    expect(route).toBe(PREVIOUS_PRIVATEPAY_ORIGIN)
    const rejected = await client.start(service, reserved(route), '{"fixture":true}', signal)
    expect(rejected.rejected).toBe(true)
    expect(rejected.origin).toBe(PREVIOUS_PRIVATEPAY_ORIGIN)
    expect(fetcher.mock.calls.some(([url, init]) => String(url) === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs` && init?.method === 'POST')).toBe(true)
    expect(fetcher.mock.calls.some(([url, init]) => String(url) === `${PRIVATEPAY_ORIGIN}/api/jobs` && init?.method === 'POST')).toBe(false)
  })
  it('does not retry a payment-creating POST on another endpoint after an ambiguous network error', async () => {
    const status = { status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
      privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [PRIVATEPAY_NETWORK] }
    const keyed = { version: 1, scope: 'privatepay', idempotency_key_format: 'uuidv4', payer_scoped: true }
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url)
      if (value === `${PRIVATEPAY_ORIGIN}/api/privatepay/status` || value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/privatepay/status`)
        return Response.json(status)
      if (value === `${PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`) return Response.json({ error: 'not_found' }, { status: 404 })
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`) return Response.json(keyed)
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs` && init?.method === 'POST') throw new TypeError('network outcome is ambiguous')
      throw new Error(`Unexpected PrivatePAY request: ${value}`)
    })
    const client = createJobPrivatePayClient(fetcher)
    const route = await client.capability(service, signal)
    await expect(client.start(service, reserved(route), '{"fixture":true}', signal)).rejects.toThrow('network outcome is ambiguous')
    const writes = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(writes).toHaveLength(1)
    expect(String(writes[0]?.[0])).toBe(`${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs`)
  })
  it('keeps saved jobs pinned to their original endpoint when another capability check selects a different endpoint', async () => {
    const status = { status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
      privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [PRIVATEPAY_NETWORK] }
    const keyed = { version: 1, scope: 'privatepay', idempotency_key_format: 'uuidv4', payer_scoped: true }
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      const value = String(url)
      if (value.endsWith('/api/privatepay/status')) return Response.json(status)
      if (value.endsWith('/api/jobs/privatepay/idempotency')) return Response.json(keyed)
      if (value === `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs/${jobId}`)
        return Response.json({ id: jobId, payment_mode: 'privatepay', status: 'awaiting_payment' })
      throw new Error(`Unexpected PrivatePAY request: ${value}`)
    })
    const client = createJobPrivatePayClient(fetcher)
    const saved: JobPurchase = { ...bound(), origin: PREVIOUS_PRIVATEPAY_ORIGIN }
    await expect(client.capability(service, signal, saved)).resolves.toBe(PREVIOUS_PRIVATEPAY_ORIGIN)
    await expect(client.capability(service, signal)).resolves.toBe(PRIVATEPAY_ORIGIN)
    await expect(client.observe(saved, signal)).resolves.toEqual({ status: 'awaiting_payment', paymentVerified: false })
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/jobs/privatepay/idempotency'))
      .map(([url]) => String(url))).toEqual([
      `${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`,
      `${PRIVATEPAY_ORIGIN}/api/jobs/privatepay/idempotency`,
    ])
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toBe(`${PREVIOUS_PRIVATEPAY_ORIGIN}/api/jobs/${jobId}`)
  })
  it('fails closed after every allowlisted host misses the checkout capability with a non-technical message', async () => {
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/api/privatepay/status')
      ? Response.json({ status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
        privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [PRIVATEPAY_NETWORK] })
      : Response.json({ error: 'not_found' }, { status: 404 }))
    await expect(createJobPrivatePayClient(fetcher).capability(service, signal))
      .rejects.toThrow('Private payments are being updated. Please try again shortly.')
    expect(fetcher).toHaveBeenCalledTimes(6)
  })
  it('does not expose gateway status codes when checkout endpoints deny or fail', async () => {
    const status = { status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
      privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [PRIVATEPAY_NETWORK] }
    for (const [statusCode, expected] of [
      [403, 'Private payments could not be verified. Refresh the service list and try again.'],
      [503, 'Private payments are temporarily unavailable. Please try again shortly.'],
    ] as const) {
      const client = createJobPrivatePayClient(async url => String(url).endsWith('/api/privatepay/status')
        ? Response.json(status)
        : Response.json({ error: 'unavailable' }, { status: statusCode }))
      let error: unknown
      try { await client.capability(service, signal) } catch (cause) { error = cause }
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe(expected)
    }
  })
  it('reports a connection retry when capability hosts cannot be reached', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    await expect(createJobPrivatePayClient(fetcher).capability(service, signal))
      .rejects.toThrow('Private payments are temporarily unavailable. Please try again shortly.')
    expect(fetcher).toHaveBeenCalledTimes(6)
  })
  it('fails closed when the live PrivatePAY rail status is unavailable or incomplete', async () => {
    const client = createJobPrivatePayClient(async () => Response.json({
      status: 'enabled', protocol: 'x402-v2', enabled: true, operational: true,
      privacy_rail: 'magicblock-private-ephemeral-rollup', supported_payment_networks: [],
    }))
    await expect(client.capability(service, signal)).rejects.toThrow('Private payments are not ready for this service yet.')
  })
  it('recovers the same key/body and pins the body and header of the original 402', async () => {
    const challenge = expiredChallenge()
    const fetcher = vi.fn(async () => Response.json(wrap(challenge).data, { status: 402, headers: { 'PAYMENT-REQUIRED': header(challenge) } }))
    const job = reserved(), client = createJobPrivatePayClient(fetcher)
    const saved = await client.start(service, job, '{"fixture":true}', signal)
    expect(saved.challengeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(fetcher).toHaveBeenCalledWith(`${PRIVATEPAY_ORIGIN}/api/jobs`, expect.objectContaining({ method: 'POST', headers: new Headers({ accept: 'application/json', 'Content-Type': 'application/json', 'Idempotency-Key': job.token }),
      body: canonical({ service_id: service.id, input: { fixture: true }, payment_mode: 'privatepay', payer }) }))
    await expect(client.start(service, job, '{"fixture":false}', signal)).rejects.toThrow('original service input')
    challenge.accepts[0]!.extra.lastValidBlockHeight++
    await expect(inspectJobChallenge(saved, merchant, wrap(challenge), 'guest', Date.now())).rejects.toThrow('different terms')
    await expect(client.start(service, saved, '{"fixture":true}', signal)).rejects.toThrow('different terms')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it.each(['service', 'payer', 'resource', 'network', 'mint', 'merchant', 'amount', 'header'] as const)('rejects a changed %s before offering signing', async changed => {
    const challenge = expiredChallenge(), item = challenge.accepts[0]!, job = bound()
    if (changed === 'payer') item.extra.payer = merchant
    if (changed === 'resource') challenge.resource.url += '/other'
    if (changed === 'network') item.network = 'solana:devnet'
    if (changed === 'mint') item.asset = payer
    if (changed === 'merchant') item.payTo = payer
    if (changed === 'amount') item.amount = '550001'
    const wire = wrap(challenge)
    if (changed === 'header') wire.required = header({ x402Version: 2 })
    const target = changed === 'service' ? { ...job, serviceId: 'risk.score' } : job
    await expect(inspectJobChallenge(target, merchant, wire, 'guest', Date.now())).rejects.toThrow('different terms')
  })
  it('permits a new explicit reservation only after unsigned expiry while keeping the original record', async () => {
    const storage = memoryStorage(), job = bound(), second = reserved()
    storePrivatePayJob(storage, 'guest', service, undefined, job)
    expect(() => storePrivatePayJob(storage, 'guest', service, undefined, second)).toThrow('Another window')
    await expect(inspectJobChallenge(job, merchant, wrap(expiredChallenge()), 'guest', Date.now())).rejects.toBeInstanceOf(ExpiredPrivateJobQuote)
    const client = createJobPrivatePayClient(async () => Response.json({ job_id: jobId, request_id: requestId, code: 'JOB_QUOTE_EXPIRED' }, { status: 410 }))
    const expired = await client.start(service, job, '{"fixture":true}', signal)
    expect(expired.expired).toBe(true)
    storePrivatePayJob(storage, 'guest', service, job, expired)
    storePrivatePayJob(storage, 'guest', service, undefined, second)
    expect(loadPrivatePayJobs(storage, 'guest', service)).toEqual([second, expired])
    expect(() => storePrivatePayJob(storage, 'guest', service, job, job)).toThrow('Another window')
    expect(loadPrivatePayJobs(storage, 'other', service)).toEqual([])
    await expect(client.start(service, { ...job, submitted: true }, '{"fixture":true}', signal)).rejects.toThrow()
  })
  it('resumes an advanced keyed creation through the public original job, without requesting proof', async () => {
    const fetcher = vi.fn(async () => Response.json({ job_id: jobId, id: jobId, status: 'running', payment_mode: 'privatepay' }, { status: 202 }))
    const client = createJobPrivatePayClient(fetcher)
    const job = await client.start(service, reserved(), '{"fixture":true}', signal)
    expect(job).toMatchObject({ jobId, observeOnly: true })
    await expect(client.review(job, 'guest', signal)).rejects.toThrow('original job')
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('retains an unresolved provider 202 without a payment ID or a verified payment claim', async () => {
    const client = createJobPrivatePayClient(async () => Response.json({ code: 'PRIVATEPAY_CHECKOUT_PENDING', job_id: jobId, request_id: requestId }, { status: 202 }))
    const job = await client.start(service, reserved(), '{"fixture":true}', signal)
    expect(job).toMatchObject({ jobId, requestId, submitted: false })
    expect(job.paymentId).toBeUndefined()
  })
  it('releases a pre-job validation rejection so the buyer can correct the input but retains ambiguous provider failures', async () => {
    const reservedJob = reserved(), store = memoryStorage()
    const rejected = { error: 'request_failed', message: 'public GitHub repository URL is required' }
    const create = (data: object, status: number) => createJobPrivatePayClient(async () => Response.json(data, { status })).start(service, reservedJob, '{"fixture":true}', signal)
    storePrivatePayJob(store, 'guest', service, undefined, reservedJob)
    await expect(create({ ...rejected, code: 'PRIVATEPAY_CHECKOUT_REJECTED', provider_status: 400 }, 400)).rejects.toThrow()
    await expect(create(rejected, 502)).rejects.toThrow()
    expect(() => storePrivatePayJob(store, 'guest', service, undefined, reserved())).toThrow('Another window')
    const terminal = await create(rejected, 400)
    expect(terminal.rejected).toBe(true)
    storePrivatePayJob(store, 'guest', service, reservedJob, terminal)
    const corrected = newPrivatePayJob(service, payer, '{"fixture":"corrected"}')
    storePrivatePayJob(store, 'guest', service, undefined, corrected)
    expect(loadPrivatePayJobs(store, 'guest', service)).toEqual([corrected, terminal])
  })
  it('accepts only the verified redacted receipt linked by the original job', async () => {
    const receiptId = 'rvr_' + 'b'.repeat(32)
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith(`/jobs/${jobId}`) ?
      Response.json({ id: jobId, status: 'completed', payment_mode: 'privatepay', receipt_id: receiptId }) :
      Response.json({ receipt_id: 'rvr_' + 'c'.repeat(32), status: 'VERIFIED', payment_mode: 'privatepay', service: 'privatepay.x402', job_id: null }))
    const observation = await createJobPrivatePayClient(fetcher).observe(bound(), signal)
    expect(observation).toEqual({ status: 'completed', paymentVerified: false })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([`${PRIVATEPAY_ORIGIN}/api/jobs/${jobId}`, `${PRIVATEPAY_ORIGIN}/api/receipts/${receiptId}`])
  })
})
