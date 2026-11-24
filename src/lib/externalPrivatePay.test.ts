import { createHash } from 'node:crypto'
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { blockhash } from '@solana/kit'
import { describe, expect, it, vi } from 'vitest'
import { canRetryMerchant, isCurrentMerchantPurchase, merchantRecordKey, merchantStatus, openMerchantCheckout, parseExternalLink, prepareMerchantPayment,
  readMerchantOffer, recordMerchantDispatch, reserveMerchant, restoreMerchantSignature, savedMerchantPurchases, signMerchantPayment, startNextMerchantPurchase,
  submitMerchantPayment, type MerchantStatus } from './externalPrivatePay'
import { createSellerHandoff, readSellerOffer, savedSellerOffer } from './externalPrivatePaySeller'
import { readExchangeCreate, readExchangePurchases } from './exchangePurchase'
import { canonical, PRIVATEPAY_NETWORK, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR } from './privatepay'
import { loadPrivatePayJobs } from './exchangeJobPrivatePay'

const magic = 'https://payments.magicblock.app', exchange = 'https://agent.pdaowallet.com'
const signal = new AbortController().signal
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const response = (value: unknown, status = 200) => Response.json(value, { status })
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ata = async (owner: PublicKey) => (await PublicKey.findProgramAddress([owner.toBytes(), token.toBytes(), new PublicKey(PRIVATEPAY_USDC).toBytes()], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')))[0]
const wallet = (n: number) => Keypair.fromSeed(new Uint8Array(32).fill(n))
function memory(): Storage {
  const data = new Map<string, string>()
  return { get length() { return data.size }, key: (i: number) => [...data.keys()][i] ?? null, getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k), clear: () => data.clear() }
}

async function fixture() {
  const buyer = await wallet(1), seller = await wallet(2), treasury = await wallet(3)
  const payer = buyer.publicKey.toBase58(), merchant = seller.publicKey.toBase58(), owner = treasury.publicKey.toBase58()
  const id = digest(`link:${JSON.stringify([merchant, 'coffee'])}`), resource = 'https://untrusted.example/item'
  const offer = { id, merchantId: merchant, recipient: merchant, externalReference: 'coffee', amount: '1250000',
    cluster: 'mainnet-private', resource, createdAt: new Date().toISOString(), expiresInSeconds: 60 }
  const link = parseExternalLink(`${magic}/v1/payment-links/${merchant}/${id}`)
  if (link.rail !== 'magicblock') throw Error('fixture')
  const storage = memory(), name = merchantRecordKey('guest', payer, link.url), key = reserveMerchant(storage, name).key
  const reference = `link:${id}:${digest(JSON.stringify([payer, key])).slice(0, 32)}`, paymentId = digest(`payment:${JSON.stringify([merchant, reference])}`)
  const payment = { ...offer, id: paymentId, externalReference: reference, payer, mint: PRIVATEPAY_USDC, status: 'created', settlement: 'ephemeral-rollup', expiresAt: new Date(Date.now() + 60000).toISOString() }
  const checkout = { payment, checkoutUrl: `${magic}/v1/payments/${paymentId}`, accessToken: 'a'.repeat(43) }
  const txData = Buffer.alloc(9); txData[0] = 3; txData.writeBigUInt64LE(1250000n, 1)
  const tx = new Transaction({ feePayer: buyer.publicKey, recentBlockhash: blockhash(owner) }).add({ programId: token,
    keys: [{ pubkey: await ata(buyer.publicKey), isSigner: false, isWritable: true }, { pubkey: await ata(seller.publicKey), isSigner: false, isWritable: true },
      { pubkey: buyer.publicKey, isSigner: true, isWritable: false }], data: txData }, { programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
    keys: [], data: Buffer.from('payment:' + paymentId) })
  const prepare = { payment, validator: PRIVATEPAY_VALIDATOR, transactionBase64: Buffer.from(await tx.serialize({ requireAllSignatures: false })).toString('base64'),
    recentBlockhash: owner, lastValidBlockHeight: 123, fees: { lamports: '0', tokens: '0' } }
  return { buyer, payer, merchant, owner, treasury, offer, link, checkout, prepare, storage, name, key }
}

describe('external service links', () => {
  it.each(['paid', 'expired', 'failed'] as const)('preserves an older %s order by payment ID when the same payer buys again', async status => {
    const f = await fixture()
    const old = { key: f.key, ...(status !== 'expired' && { signature: '1'.repeat(64) }) }
    f.storage.setItem(f.name, JSON.stringify(old)) // Previously shipped flat record, possibly without signerId/wireHash.
    const rows = () => savedMerchantPurchases(f.storage, 'guest', f.payer)
    expect(await rows()).toEqual([{ url: f.link.url, id: f.checkout.payment.id, key: f.key, latest: true }])
    const next = startNextMerchantPurchase(f.storage, f.name, f.key, { status, expiresAt: 0, signature: old.signature })
    expect(reserveMerchant(f.storage, f.name)).toMatchObject(next)
    expect(reserveMerchant(f.storage, f.name, f.key)).toMatchObject(old)
    const [first, second] = await rows()
    expect(first).toMatchObject({ latest: false, id: f.checkout.payment.id })
    const reference = `link:${f.offer.id}:${digest(JSON.stringify([f.payer, next.key])).slice(0, 32)}`
    expect(second).toEqual({ latest: true, key: next.key, url: f.link.url, id: digest(`payment:${JSON.stringify([f.merchant, reference])}`) })
    expect(second.id).not.toBe(first.id)
    expect(await savedMerchantPurchases(f.storage, 'other-account', f.payer)).toEqual([])
  })
  it('persists one successor through a lost create response and rejects stale-tab rotation or dispatch', async () => {
    const f = await fixture()
    const status: MerchantStatus = { status: 'expired', expiresAt: 0 }
    const signed = { signature: '1'.repeat(64), wireHash: 'b'.repeat(64), wire: 'must never persist' }
    const original = f.storage.getItem(f.name)
    for (const state of ['created', 'pending'] as const) {
      expect(() => startNextMerchantPurchase(f.storage, f.name, f.key, { status: state, expiresAt: 0 })).toThrow('terminal')
      expect(f.storage.getItem(f.name)).toBe(original)
    }
    const next = startNextMerchantPurchase(f.storage, f.name, f.key, status)
    const offer = await readMerchantOffer(f.link, signal, async () => response(f.offer))
    for (let i = 0; i < 2; i++) {
      await expect(openMerchantCheckout(offer, f.payer, reserveMerchant(f.storage, f.name).key, signal, async (_url, init) => {
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(next.key)
        throw Error('lost create response')
      })).rejects.toThrow('lost create response')
    }
    expect(isCurrentMerchantPurchase(f.storage, f.name, f.key)).toBe(false)
    expect(() => startNextMerchantPurchase(f.storage, f.name, f.key, status)).toThrow('later purchase')
    expect(() => recordMerchantDispatch(f.storage, f.name, f.key, signed, 'vault:stale')).toThrow('original payment')
    recordMerchantDispatch(f.storage, f.name, next.key, signed, 'vault:selected')
    expect(() => recordMerchantDispatch(f.storage, f.name, next.key, signed, 'vault:other')).toThrow('original payment')
    expect(reserveMerchant(f.storage, f.name, next.key)).toMatchObject({ signerId: 'vault:selected', signature: signed.signature })
    expect(reserveMerchant(f.storage, f.name, f.key).signature).toBeUndefined()
    expect(f.storage.getItem(f.name)).not.toContain(signed.wire)
  })
  it('restricts continuation and merchant requests to canonical addresses', async () => {
    const { link } = await fixture()
    expect(parseExternalLink('https://pay.walletconnect.com/pay_coffee').rail).toBe('walletconnect')
    for (const url of [link.url + '/checkouts', link.url + '?key=x', link.url + '#payload', link.url.replace('https:', 'http:'),
      link.url.replace('payments.', 'payments.evil.'), link.url.replace('payments.', 'user@payments.'), link.url.replace('/v1/', '/redirect/../v1/'),
      link.url.replace('magicblock.app', 'magicblock.app:443'), 'https://127.0.0.1/offer', 'https://pay.walletconnect.com/pay_id?return=x', 'https://pay.walletconnect.com.evil/pay_id']) {
      expect(() => parseExternalLink(url)).toThrow()
    }
  })
  it('checks the offer, opens the original checkout, signs its wire once and recovers a lost settlement response', async () => {
    const f = await fixture(), submitted: string[] = []
    let finalSignature: string | undefined
    const fetcher: typeof fetch = async (url, init) => {
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' })
      const headers = new Headers(init?.headers)
      if (url === f.link.url) { expect(headers.has('Authorization')).toBe(false); return response(f.offer) }
      if (url === f.link.url + '/checkouts') {
        expect(headers.get('Idempotency-Key')).toBe(f.key); expect(headers.has('Authorization')).toBe(false)
        expect(JSON.parse(String(init?.body))).toEqual({ payer: f.payer }); return response(f.checkout)
      }
      expect(headers.get('Authorization')).toBe('Bearer ' + f.checkout.accessToken)
      if (url === f.checkout.checkoutUrl + '/prepare') return response(f.prepare)
      if (url === f.checkout.checkoutUrl + '/settle') { submitted.push(JSON.parse(String(init?.body)).transactionBase64); throw Error('lost ACK') }
      expect(url).toBe(f.checkout.checkoutUrl); return response({ ...f.checkout.payment, status: 'paid', signature: finalSignature })
    }
    const offer = await readMerchantOffer(f.link, signal, fetcher)
    const first = await openMerchantCheckout(offer, f.payer, f.key, signal, fetcher), review = await prepareMerchantPayment(first.checkout, signal, fetcher)
    const signed = await signMerchantPayment(review, async prepared => {
      const tx = Transaction.from(Buffer.from(prepared.transactionBase64, 'base64')); await tx.partialSign(f.buyer)
      return Buffer.from(await tx.serialize()).toString('base64')
    }, signal)
    expect(submitted).toHaveLength(0); finalSignature = signed.signature
    f.storage.setItem(f.name, JSON.stringify({ key: f.key, signature: signed.signature }))
    await expect(submitMerchantPayment(review, signed, signal, fetcher)).rejects.toThrow('lost ACK')
    const saved = reserveMerchant(f.storage, f.name), reopened = await openMerchantCheckout(offer, f.payer, saved.key, signal, fetcher)
    expect(reopened.checkout.id).toBe(first.checkout.id)
    expect(await merchantStatus(reopened.checkout, saved.signature, signal, fetcher)).toMatchObject({ status: 'paid', signature: signed.signature })
    expect(submitted).toEqual([signed.wire]); expect(f.storage.getItem(f.name)).not.toContain(f.checkout.accessToken)
  })
  it('rejects substituted recipients, altered amounts, foreign checkout URLs, fees, validator changes and mismatched wires', async () => {
    const f = await fixture()
    for (const override of [{ recipient: f.owner }, { id: '0'.repeat(64) }, { cluster: 'mainnet' }, { amount: '1.25' },
      { createdAt: null }, { expiresInSeconds: 0 }, { resource: 'file:///path' }]) {
      await expect(readMerchantOffer(f.link, signal, async () => response({ ...f.offer, ...override }))).rejects.toThrow()
    }
    const offer = await readMerchantOffer(f.link, signal, async () => response(f.offer))
    await expect(openMerchantCheckout(offer, f.merchant, f.key, signal, async () => { throw Error('Unexpected call') })).rejects.toThrow('different')
    for (const override of [{ checkoutUrl: 'https://untrusted.example/status' }, { payment: { ...f.checkout.payment, amount: '1' } }, { payment: { ...f.checkout.payment, externalReference: 'wrong' } }]) {
      await expect(openMerchantCheckout(offer, f.payer, f.key, signal, async () => response({ ...f.checkout, ...override }))).rejects.toThrow()
    }
    const { checkout } = await openMerchantCheckout(offer, f.payer, f.key, signal, async () => response(f.checkout))
    for (const override of [{ fees: { tokens: '1', lamports: '0' } }, { fees: { tokens: '0', lamports: '8' } }, { validator: f.owner }, { recentBlockhash: f.payer }]) {
      await expect(prepareMerchantPayment(checkout, signal, async () => response({ ...f.prepare, ...override }))).rejects.toThrow()
    }
    await expect(merchantStatus(checkout, undefined, signal, async () => response({ ...f.checkout.payment, status: 'paid' }))).rejects.toThrow()
  })
  it('restores only the exact signed bytes after reopening with the original vault and a fresh created status', async () => {
    const f = await fixture()
    const offer = await readMerchantOffer(f.link, signal, async () => response(f.offer))
    const open = () => openMerchantCheckout(offer, f.payer, reserveMerchant(f.storage, f.name).key, signal, async () => response(f.checkout))
    const { checkout } = await open()
    const prepare = () => prepareMerchantPayment(checkout, signal, async () => response(f.prepare))
    const signed = await signMerchantPayment(await prepare(), async prepared => {
      const tx = Transaction.from(Buffer.from(prepared.transactionBase64, 'base64'))
      await tx.partialSign(f.buyer)
      return Buffer.from(await tx.serialize()).toString('base64')
    }, signal)
    f.storage.setItem(f.name, JSON.stringify({ key: f.key, signerId: 'vault:first', signature: signed.signature, wireHash: signed.wireHash }))
    const saved = reserveMerchant(f.storage, f.name), reopened = await open()
    expect(reopened.checkout.id).toBe(checkout.id)
    const status = await merchantStatus(checkout, saved.signature, signal, async () => response(f.checkout.payment))
    expect(canRetryMerchant(status, saved, 'vault:second')).toBe(false)
    expect(canRetryMerchant(status, saved, 'vault:first')).toBe(true)
    for (const state of ['pending', 'paid', 'expired', 'failed'] as const) expect(canRetryMerchant({ ...status, status: state }, saved, 'vault:first')).toBe(false)
    expect(canRetryMerchant({ ...status, signature: signed.signature }, saved, 'vault:first')).toBe(false)
    expect(canRetryMerchant({ ...status, expiresAt: 0 }, saved, 'vault:first')).toBe(false)
    const review = await prepare()
    const recovered = await restoreMerchantSignature(review, saved.signature!, saved.wireHash!)
    expect(recovered).toEqual(signed)
    expect(f.storage.getItem(f.name)).not.toContain(signed.wire)
    await expect(restoreMerchantSignature(review, signed.signature, '0'.repeat(64))).rejects.toThrow('differs')
    const tx = Transaction.from(Buffer.from(f.prepare.transactionBase64, 'base64'))
    tx.recentBlockhash = blockhash(f.payer)
    const changed = await prepareMerchantPayment(checkout, signal, async () => response({ ...f.prepare, recentBlockhash: f.payer,
      transactionBase64: Buffer.from(await tx.serialize({ requireAllSignatures: false })).toString('base64') }))
    await expect(restoreMerchantSignature(changed, signed.signature, signed.wireHash)).rejects.toThrow('differs')
    const dispatched: string[] = []
    for (const original of [signed, recovered]) {
      await submitMerchantPayment(review, original, signal, async (_url, init) => {
        dispatched.push(JSON.parse(String(init?.body)).transactionBase64)
        return response({ ...f.checkout.payment, signature: original.signature, status: 'pending' }, 202)
      })
    }
    expect(dispatched).toEqual([signed.wire, signed.wire])
  })
})

async function sellerFixture() {
  const f = await fixture(), agentId = 'agent_123456789', service = 'reports.v1:read', serviceId = `external.${agentId}.${service}`
  const url = `${exchange}/api/registry/services/${encodeURIComponent(serviceId)}`, link = parseExternalLink(url)
  if (link.rail !== 'exchange') throw Error('fixture')
  const hash = 'b'.repeat(64), treasuryAta = (await ata(f.treasury.publicKey)).toBase58(), target = 'solana-mainnet-beta'
  const source = { service_id: serviceId, service_link: url, title: 'Report', terms_hash: hash, network: target, currency: 'USDC', mint: PRIVATEPAY_USDC, target_network: target,
    treasury: { owner: f.owner, token_account: treasuryAta }, seller: { payout_address: f.merchant, agent_id: agentId }, input_schema: { properties: { query: {} } },
    checkout: { method: 'POST', path: '/api/external/jobs', payment_mode: 'direct' }, pricing: { total_base_units: '1150000', seller_base_units: '1000000', platform_fee_base_units: '100000', processing_fee_base_units: '50000' } }
  const jobId = 'job_11111111-1111-4111-8111-111111111111', expiresAt = Date.now() + 60000, amount = (base_units: string) => ({ base_units })
  const intent = { jobId, quoteId: 'q_22222222-2222-4222-8222-222222222222', expected_terms_hash: hash, expected_payer: f.payer, seller_agent_id: agentId, seller_service_id: service,
    amount: '1.150000', amountBaseUnits: '1150000', asset: 'USDC', decimals: 6, mint: PRIVATEPAY_USDC, settlement_route: 'solana-direct',
    treasuryOwner: f.owner, treasuryTokenAccount: treasuryAta, network: target, target_network: target, expiresAtEpochMs: expiresAt, expiresAtUtc: new Date(expiresAt).toISOString(), paymentReference: `PDAOJOB:${jobId}`,
    seller_payout: { asset: 'USDC', network: target, address: f.merchant }, commerce_pricing: { currency: 'USDC', decimals: 6, service_base: amount('1000000'), platform_fee: amount('100000'),
      processing_fee: amount('50000'), total: amount('1150000'), magicblock_fee: amount('0'), private_dao_commission: amount('0') } }
  return { ...f, source, link, jobId, intent, quoted: { job_id: jobId, status: 'awaiting_payment', seller: { agent_id: agentId }, payment_intent: intent } }
}

it('opens legacy seller links on the canonical host while recovering the exact saved seller terms', async () => {
  const f = await sellerFixture()
  const oldUrl = f.link.url.replace(exchange, 'https://agents.privatedao.org')
  const original = parseExternalLink(oldUrl)
  if (original.rail !== 'exchange') throw Error('fixture')
  const fetcher = vi.fn(async (url: RequestInfo | URL) => {
    expect(url).toBe(f.link.url)
    return response(f.source)
  })
  expect((await readSellerOffer(original, f.owner, signal, fetcher)).url).toBe(f.link.url)
  const key = `pdao-external-seller:v1:guest:${f.link.serviceId}:${f.payer}`
  const saved = { ...f.source, service_link: oldUrl }
  f.storage.setItem(key, JSON.stringify({ source: saved, hash: saved.terms_hash }))
  expect((await savedSellerOffer(f.link, f.owner, 'guest', f.payer, f.storage))?.source).toEqual(saved)
  expect(fetcher).toHaveBeenCalledTimes(1)
  for (const host of ['agent.pdaowallet.com.evil.example', 'agents.pdaowallet.com@evil.example', 'agents.privatedao.org@evil.example']) {
    f.storage.setItem(key, JSON.stringify({ source: { ...saved, service_link: oldUrl.replace('agents.privatedao.org', host) } }))
    await expect(savedSellerOffer(f.link, f.owner, 'guest', f.payer, f.storage)).rejects.toThrow()
  }
})

it('uses the same terms, buyer and key after a seller response is lost and hands the checked original job to managed checkout', async () => {
  const f = await sellerFixture(), input = { query: 'fixture' }, posts: string[] = []
  const fetcher: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe('error')
    if (url === f.link.url) return response(f.source)
    if (url === `${exchange}/api/external/jobs/idempotency`) return response({ scope: 'external_direct', version: 1 })
    expect(url).toBe(`${exchange}/api/external/jobs`)
    posts.push(new Headers(init?.headers).get('Idempotency-Key')!)
    expect(JSON.parse(String(init?.body))).toEqual({ input, payer: f.payer, service_id: f.link.serviceId, payment_mode: 'direct', expected_terms_hash: f.source.terms_hash })
    if (posts.length === 1) throw Error('interrupted')
    return response(f.quoted, 201)
  }
  const offer = await readSellerOffer(f.link, f.owner, signal, fetcher)
  await expect(createSellerHandoff(offer, 'guest', f.payer, input, f.storage, signal, fetcher)).rejects.toThrow('interrupted')
  expect(readExchangeCreate(f.storage, 'guest', f.link.serviceId)).toMatchObject({ token: posts[0], idempotent: false })
  const saved = await savedSellerOffer(f.link, f.owner, 'guest', f.payer, f.storage)
  const result = await createSellerHandoff(saved!, 'guest', f.payer, input, f.storage, signal, fetcher)
  expect(result.quote).toMatchObject({ seller: { proceeds: '1000000', platformFee: '100000', processingFee: '50000', payoutAddress: f.merchant } })
  expect(result.jobId).toBe(f.jobId); expect(readExchangePurchases(f.storage, 'guest')).toEqual([result]); expect(posts[1]).toBe(posts[0])
  await createSellerHandoff(offer, 'guest', f.payer, input, f.storage, signal, fetcher); expect(posts).toHaveLength(2)
})

it('rejects substituted seller recipients, inconsistent totals, unauthorized routes and unbound quotes', async () => {
  const f = await sellerFixture()
  for (const delta of [{ treasury: { owner: f.owner, token_account: f.merchant } }, { seller: { ...f.source.seller, payout_address: f.owner } },
    { pricing: { ...f.source.pricing, total_base_units: '1000000' } }, { checkout: { ...f.source.checkout, path: 'https://untrusted.example' } }]) {
    await expect(readSellerOffer(f.link, f.owner, signal, async () => response({ ...f.source, ...delta }))).rejects.toThrow()
  }
  const offer = await readSellerOffer(f.link, f.owner, signal, async () => response(f.source))
  for (const delta of [{ expected_terms_hash: 'a'.repeat(64) }, { expected_payer: f.merchant }, { seller_service_id: 'switched' }, { seller_payout: { ...f.intent.seller_payout, address: f.payer } }]) {
    const storage = memory()
    await expect(createSellerHandoff(offer, 'guest', f.payer, {}, storage, signal, async url => String(url).endsWith('idempotency') ? response({ scope: 'external_direct', version: 1 })
      : response({ ...f.quoted, payment_intent: { ...f.intent, ...delta } }, 201))).rejects.toThrow()
    expect(readExchangePurchases(storage, 'guest')).toEqual([])
  }
})

it('opens the same protected seller job after a pending response and hands its verified, itemized challenge to managed PrivatePAY', async () => {
  const f = await sellerFixture(), url = `${f.link.url}?payment_mode=privatepay`, link = parseExternalLink(url)
  if (link.rail !== 'exchange') throw Error('fixture')
  const source = { ...f.source, service_link: url, terms_hash: 'c'.repeat(64),
    merchant: { pay_to: f.owner, scheme: 'exact-magicblock', settlement: 'ephemeral-rollup' }, checkout: { ...f.source.checkout, payment_mode: 'privatepay' },
    pricing: { ...f.source.pricing, total_base_units: '1250000', privatepay_fee_base_units: '100000' } }
  const read = (data: object) => readSellerOffer(link, f.owner, signal, async () => response(data))
  await expect(read({ ...source, merchant: { ...source.merchant, pay_to: f.merchant } })).rejects.toThrow()
  await expect(read({ ...source, pricing: { ...source.pricing, privatepay_fee_base_units: '0' } })).rejects.toThrow()
  const offer = await read(source)
  const resource = `${exchange}/api/jobs/${f.jobId}/privatepay`
  const requestId = `pp_${digest(canonical({ resource, providerId: link.serviceId, amount: offer.total, nonce: null })).slice(0, 32)}`
  const tx = Transaction.from(Buffer.from(f.prepare.transactionBase64, 'base64'))
  tx.instructions[0]!.keys[1]!.pubkey = await ata(f.treasury.publicKey)
  const transaction = Buffer.from(await tx.serialize({ requireAllSignatures: false })).toString('base64')
  const requirement = { x402Version: 2, resource: { url: resource }, accepts: [{ scheme: 'exact-magicblock', asset: PRIVATEPAY_USDC, network: PRIVATEPAY_NETWORK,
    payTo: f.owner, amount: offer.total, maxTimeoutSeconds: 60, extra: { resource, payer: f.payer, paymentId: f.checkout.payment.id, merchantId: f.owner,
      validator: PRIVATEPAY_VALIDATOR, cluster: 'mainnet-private', settlement: 'ephemeral-rollup', paymentFlow: 'upfront', assetTransferMethod: 'delegated-spl',
      expiresAt: f.checkout.payment.expiresAt, transaction, recentBlockhash: f.prepare.recentBlockhash, lastValidBlockHeight: 123 } }] }
  const keys: string[] = [], input = { query: 'fixture' }
  const fetcher: typeof fetch = async (url, init) => {
    if (url === `${exchange}/api/external/jobs/privatepay/idempotency`) return response({ version: 1, scope: 'external_privatepay' })
    if (url === `${exchange}/api/privatepay/status`) return response({ enabled: true, operational: true })
    if (url === `${exchange}/api/privatepay/route-audit`) return response({ read_only: true, asset: PRIVATEPAY_USDC, merchant_pay_to_matches_treasury: true, treasury: f.owner, privatepay_x402_pay_to: f.owner })
    expect(url).toBe(`${exchange}/api/external/jobs`)
    expect(JSON.parse(String(init?.body))).toEqual({ service_id: link.serviceId, payer: f.payer, payment_mode: 'privatepay', input, expected_terms_hash: offer.hash })
    keys.push(new Headers(init?.headers).get('Idempotency-Key')!)
    const ids = { job_id: f.jobId, request_id: requestId }
    if (keys.length === 1) return response({ ...ids, code: 'PRIVATEPAY_CHECKOUT_PENDING' }, 202)
    return Response.json({ ...ids, quote: { quote_id: f.intent.quoteId, expected_terms_hash: offer.hash }, payment_required: requirement },
      { status: 402, headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(requirement)).toString('base64') } })
  }
  const start = (body = input) => createSellerHandoff(offer, 'guest', f.payer, body, f.storage, signal, fetcher)
  await expect(start()).rejects.toThrow('pending')
  const service = { id: link.serviceId, kind: 'paid', title: offer.title, seller: true } as const
  expect(loadPrivatePayJobs(f.storage, 'guest', service)).toMatchObject([{ token: keys[0], recovery: true, submitted: false }])
  await expect(start({ query: 'changed' })).rejects.toThrow('original service input')
  const original = await start()
  expect(original).toMatchObject({ jobId: f.jobId, requestId, payer: f.payer, quote: { recipient: f.owner, amount: offer.total }, submitted: false })
  expect(loadPrivatePayJobs(f.storage, 'guest', service)).toEqual([original])
  expect(await start()).toEqual(original)
  expect(keys).toEqual([keys[0], keys[0]])
})

it('retains an ambiguous seller creation and releases the key only after a definite stale-terms rejection', async () => {
  const f = await sellerFixture(), keys: string[] = []
  const offer = await readSellerOffer(f.link, f.owner, signal, async () => response(f.source))
  const run = () => createSellerHandoff(offer, 'guest', f.payer, {}, f.storage, signal, async (url, init) => {
    if (String(url).endsWith('/idempotency')) return response({ scope: 'external_direct', version: 1 })
    keys.push(new Headers(init?.headers).get('Idempotency-Key')!)
    if (keys.length === 1) throw Error('lost reply')
    if (keys.length === 2) return response({ code: 'SERVICE_LINK_TERMS_CHANGED' }, 409)
    return response(f.quoted, 201)
  })
  await expect(run()).rejects.toThrow('lost reply')
  await expect(run()).rejects.toThrow('changed the terms')
  expect(await savedSellerOffer(f.link, f.owner, 'guest', f.payer, f.storage)).toBeUndefined()
  expect((await run()).jobId).toBe(f.jobId)
  expect(keys[1]).toBe(keys[0]); expect(keys[2]).not.toBe(keys[1])
})
