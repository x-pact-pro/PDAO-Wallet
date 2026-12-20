import { createHash } from 'node:crypto'
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from '@solana/web3.js'
import bs58 from 'bs58'
import { describe, expect, it, vi } from 'vitest'
import { decodeBase64, encodeBase64, PRIVATEPAY_USDC } from './privatepay'
import {
  checkExchangeSignature, createExchangePaymentRpc, createExchangePurchaseClient, exchangeInput, finishExchangeCreate,
  readExchangeCreate, readExchangePurchases, reserveExchangeCreate, saveExchangePurchase, supportsSellerCheckout,
} from './exchangePurchase'

const jobId = 'job_5dd0ee13-6f55-4ca7-a9d8-ddc3fd8ffc7b'
const receiptId = 'rvr_d52f7a7e53d4811efd83a77e83f38c26'
const service = 'risk.score'
const exchange = 'https://agents.pdaowallet.com/api'
const rpcUrl = 'https://solana-rpc.publicnode.com'
const network = 'solana-mainnet-beta'
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const signal = new AbortController().signal

async function fixture() {
  const payer = await Keypair.fromSeed(new Uint8Array(32).fill(51))
  const ownerKey = (await Keypair.fromSeed(new Uint8Array(32).fill(52))).publicKey
  const sourceTokenAccount = (await Keypair.fromSeed(new Uint8Array(32).fill(53))).publicKey.toBase58()
  const [destination] = await PublicKey.findProgramAddress([
    ownerKey.toBytes(), new PublicKey(tokenProgram).toBytes(), new PublicKey(PRIVATEPAY_USDC).toBytes(),
  ], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))
  const expiresAtEpochMs = Date.now() + 120_000
  const payment_intent = {
    jobId, amount: '0.345678', amountBaseUnits: '345678', asset: 'USDC', decimals: 6, mint: PRIVATEPAY_USDC,
    recipient: ownerKey.toBase58(), treasuryOwner: ownerKey.toBase58(), treasuryTokenAccount: destination.toBase58(),
    network, target_network: 'base-mainnet', expiresAtEpochMs, expiresAtUtc: new Date(expiresAtEpochMs).toISOString(),
    paymentReference: `PDAOJOB:${jobId}`, payer: payer.publicKey.toBase58(),
  }
  const build = {
    ...payment_intent, sourceTokenAccount, lastValidBlockHeight: 777, distribution: null,
    recentBlockhash: bs58.encode(new Uint8Array(32).fill(54)), expiresAt: payment_intent.expiresAtUtc,
  }
  return { payer, payment_intent, build }
}

function storageFixture() {
  const data = new Map<string, string>()
  return {
    get length() { return data.size }, key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null, removeItem: (key: string) => { data.delete(key) },
    setItem: (key: string, value: string) => { data.set(key, value) }, clear: () => data.clear(),
  }
}

describe('customer Exchange checkout', () => {
  it('routes authenticated payment status through the protected Alchemy RPC adapter', async () => {
    const request = vi.fn(async (method: string, params: unknown[]) => {
      expect(method).toBe('getSignatureStatuses')
      expect(params).toEqual([[bs58.encode(new Uint8Array(64).fill(7))], { searchTransactionHistory: true }])
      return { value: [{ confirmationStatus: 'finalized', err: null }] }
    })
    const rpc = createExchangePaymentRpc(fetch, { request } as never)
    await expect(rpc.status(bs58.encode(new Uint8Array(64).fill(7)), signal)).resolves.toBe('finalized')
    expect(request).toHaveBeenCalledOnce()
  })

  it('saves one request before a dropped quote and replays the same payer, input and key in the same account', async () => {
    const f = await fixture()
    const storage = storageFixture()
    const input = { network: 'base-mainnet', subject: 'reviewed input' }
    const { attempt } = reserveExchangeCreate(storage, 'guest', service, input, true, f.payment_intent.payer)
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(`${exchange}/jobs`)
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(attempt.token)
      expect(JSON.parse(String(init?.body))).toEqual({ service_id: service, input, payment_mode: 'direct', payer: f.payment_intent.payer })
      expect(readExchangeCreate(storage, 'guest', service)?.token).toBe(attempt.token)
      if (fetcher.mock.calls.length === 1) throw new Error('interrupted')
      return Response.json({ error: 'payment_required', payment_intent: f.payment_intent }, { status: 402 })
    })
    const api = createExchangePurchaseClient(fetcher)
    await expect(api.start(service, input, true, attempt, signal)).rejects.toThrow('interrupted')
    expect(readExchangeCreate(storage, 'different-owner', service)).toBeUndefined()
    expect(() => reserveExchangeCreate(storage, 'guest', service, { network }, true, f.payment_intent.payer)).toThrow('original service input')
    const retry = reserveExchangeCreate(storage, 'guest', service, { subject: 'reviewed input', network: 'base-mainnet' }, true, f.payment_intent.payer)
    expect(retry.replay).toBe(true)
    const result = await api.start(service, input, true, retry.attempt, signal)
    expect(result.purchase).toMatchObject({ serviceId: service, jobId, quotedPayer: f.payment_intent.payer,
      quote: { units: '345678', target: 'base-mainnet', owner: f.payment_intent.treasuryOwner, tokenAccount: f.payment_intent.treasuryTokenAccount } })
    saveExchangePurchase(storage, 'guest', result.purchase)
    finishExchangeCreate(storage, 'guest', service, attempt.token)
    expect(readExchangePurchases(storage, 'guest')).toEqual([result.purchase])
    expect(readExchangeCreate(storage, 'guest', service)).toBeUndefined()
    expect(readExchangePurchases(storage, 'different-owner')).toEqual([])
  })

  it('does not send a key to an older endpoint and handles free delivery without a payer', async () => {
    const store = storageFixture()
    const { attempt } = reserveExchangeCreate(store, 'guest', 'verify.basic', {}, false)
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (url === `${exchange}/jobs/idempotency`) return Response.json({ error: 'not_found' }, { status: 404 })
      expect(new Headers(init?.headers).has('idempotency-key')).toBe(false)
      expect(JSON.parse(String(init?.body))).toEqual({ service_id: 'verify.basic', input: {}, payment_mode: 'direct' })
      return Response.json({ job_id: jobId, status: 'completed', result: { valid: true } })
    })
    const api = createExchangePurchaseClient(fetcher)
    expect(await api.idempotency(signal)).toBe(false)
    const result = await api.start('verify.basic', {}, false, attempt, signal)
    expect(result.job.result).toEqual({ valid: true })
    expect(result.purchase.quote).toBeUndefined()
    for (const bad of ['[]', '1', 'null', '{']) expect(() => exchangeInput(bad)).toThrow('JSON object')
  })

  it('accepts the published seller recovery capability and validates the complete quote before saving it', async () => {
    const { payment_intent } = await fixture()
    const sellerService = 'external.agent_12345678.read'
    const sellerAgent = 'agent_12345678'
    const payout = (await Keypair.fromSeed(new Uint8Array(32).fill(61))).publicKey.toBase58()
    const keyToken = '6ba7b812-9dad-41d1-80b4-00c04fd430c8'
    const paymentIntent = {
      ...payment_intent,
      quoteId: 'q_6ba7b812-9dad-41d1-80b4-00c04fd430c8',
      asset: 'USDC', decimals: 6, recipient: payment_intent.treasuryOwner,
      settlement_route: 'solana-direct', seller_agent_id: sellerAgent,
      seller_payout: { address: payout, asset: 'USDC', network },
      commerce_pricing: {
        currency: 'USDC', decimals: 6,
        service_base: { base_units: '300000' }, platform_fee: { base_units: '30000' },
        processing_fee: { base_units: '15678' }, total: { base_units: payment_intent.amountBaseUnits },
        private_dao_commission: { base_units: '0' }, magicblock_fee: { base_units: '0' },
      },
      expiresAtEpochMs: payment_intent.expiresAtEpochMs,
    }
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (url === `${exchange}/external/jobs/idempotency`) {
        return Response.json({ version: 1, scope: 'external_direct', idempotency_key_format: 'uuidv4' })
      }
      expect(url).toBe(`${exchange}/external/jobs`)
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(keyToken)
      expect(JSON.parse(String(init?.body))).toEqual({
        service_id: sellerService, input: { subject: 'reviewed seller input' }, payment_mode: 'direct', payer: payment_intent.payer,
      })
      return Response.json({ job_id: payment_intent.jobId, status: 'awaiting_payment',
        seller: { agent_id: sellerAgent, name: 'Fixture seller' }, payment_intent: paymentIntent }, { status: 201 })
    })
    const api = createExchangePurchaseClient(fetcher)
    expect(await api.idempotency(signal, true)).toBe(true)
    const result = await api.start(sellerService, { subject: 'reviewed seller input' }, true,
      { token: keyToken, inputHash: '0'.repeat(64), payer: payment_intent.payer, idempotent: true }, signal)
    expect(result.purchase).toMatchObject({ serviceId: sellerService, jobId: payment_intent.jobId,
      quote: { units: payment_intent.amountBaseUnits, seller: { agentId: sellerAgent, proceeds: '300000', platformFee: '30000', processingFee: '15678', payoutAddress: payout } } })
    expect(result.job.status).toBe('awaiting_payment')
  })

  it('tracks an in-progress or expired original job and refuses an unrelated USDC recipient', async () => {
    const { payment_intent, build } = await fixture()
    const { attempt } = reserveExchangeCreate(storageFixture(), 'guest', service, {}, true, payment_intent.payer)
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ job_id: jobId, status: 'running', payment_status: 'verified' }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ job_id: jobId, code: 'JOB_QUOTE_EXPIRED' }, { status: 410 }))
      .mockResolvedValueOnce(Response.json({ payment_intent: { ...payment_intent, treasuryTokenAccount: build.sourceTokenAccount } }, { status: 402 }))
    const client = createExchangePurchaseClient(fetcher)
    await expect(client.start(service, {}, true, attempt, signal)).resolves.toMatchObject({
      pending: true, purchase: { jobId }, job: { status: 'running', paymentVerified: true },
    })
    await expect(client.start(service, {}, true, attempt, signal)).resolves.toMatchObject({ expired: true, purchase: { jobId } })
    await expect(client.start(service, {}, true, attempt, signal)).rejects.toThrow('does not belong to the quoted treasury')
  })

  it('checks the job, recipient, amount, signed message and exact one-send RPC wire', async () => {
    const { payer, payment_intent, build } = await fixture()
    const store = storageFixture()
    const { attempt } = reserveExchangeCreate(store, 'guest', service, {}, true, build.payer)
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (url === `${exchange}/jobs`) return Response.json({ payment_intent }, { status: 402 })
      if (url === `${exchange}/jobs/${jobId}/payment-intent`) return Response.json({ status: 'awaiting_payment', paymentIntent: payment_intent })
      expect(url).toBe(`${exchange}/jobs/${jobId}/payment-transaction`)
      expect(JSON.parse(String(init?.body))).toEqual({ payer: build.payer })
      return Response.json(build)
    })
    const api = createExchangePurchaseClient(fetcher)
    const { purchase } = await api.start(service, {}, true, attempt, signal)
    const built = await api.build(purchase.quote!, build.payer, signal)
    let savedSignature = ''
    const networkFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(rpcUrl)
      const { method, params } = JSON.parse(String(init?.body))
      const results: Record<string, unknown> = {
        getAccountInfo: { value: { owner: tokenProgram, data: { parsed: { info: {
          mint: PRIVATEPAY_USDC, owner: build.payer, state: 'initialized', tokenAmount: { amount: '555654' },
        } } } } },
        getFeeForMessage: { value: 5000 }, getMinimumBalanceForRentExemption: 2039280,
        isBlockhashValid: { value: true }, getSignatureStatuses: { value: [{ confirmationStatus: 'finalized', err: null }] },
      }
      if (method === 'sendTransaction') {
        expect(params[1].maxRetries).toBe(0)
        expect(readExchangePurchases(store, 'guest')[0].payment?.signature).toBe(savedSignature)
        throw new Error('lost acknowledgement')
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: results[method] })
    })
    const rpc = createExchangePaymentRpc(networkFetch)
    const review = await rpc.review(built, signal)
    expect(review).toMatchObject({ feeLamports: 5000, rentLamports: 2039280, payer: build.payer })
    const tx = Transaction.from(decodeBase64(review.prepared.transactionBase64))
    expect(tx.instructions.at(1)?.data).toEqual(Uint8Array.of(12, 78, 70, 5, 0, 0, 0, 0, 0, 6))
    expect(new TextDecoder().decode(tx.instructions.at(2)?.data)).toBe(`PDAOJOB:${jobId}`)
    await tx.partialSign(payer)
    const signed = encodeBase64(await tx.serialize())
    await rpc.isCurrent(review, signal)
    savedSignature = checkExchangeSignature(review, signed)
    expect(() => checkExchangeSignature({ ...review, message: new Uint8Array(3) }, signed)).toThrow('changed')

    const walletAdjusted = Transaction.from(decodeBase64(review.prepared.transactionBase64))
    walletAdjusted.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }))
    await walletAdjusted.partialSign(payer)
    const walletSigned = encodeBase64(await walletAdjusted.serialize())
    const adjustedReview = await rpc.reviewWalletAdjustment(review, walletSigned, signal)
    expect(adjustedReview).toMatchObject({ walletAdjusted: true, feeLamports: 5000, blockhash: review.blockhash })
    const updated = Transaction.from(decodeBase64(adjustedReview.prepared.transactionBase64))
    expect(updated.instructions[0].programId).toEqual(ComputeBudgetProgram.programId)
    expect(updated.signatures[0].signature).toBeNull()
    await updated.partialSign(payer)
    expect(checkExchangeSignature(adjustedReview, encodeBase64(await updated.serialize()))).toBeTruthy()

    const changedPayment = Transaction.from(decodeBase64(review.prepared.transactionBase64))
    changedPayment.instructions[1].data = Uint8Array.of(12, 1, 0, 0, 0, 0, 0, 0, 0, 6)
    await changedPayment.partialSign(payer)
    await expect(rpc.reviewWalletAdjustment(review, encodeBase64(await changedPayment.serialize()), signal))
      .rejects.toThrow('changed the payment instructions')
    saveExchangePurchase(store, 'guest', { ...purchase, payment: { payer: build.payer, signature: savedSignature, stage: 'submitted' } })
    await expect(rpc.submit(signed, savedSignature, signal)).rejects.toThrow('lost acknowledgement')
    expect(await rpc.status(savedSignature, signal)).toBe('finalized')
    expect(networkFetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).method === 'sendTransaction')).toHaveLength(1)
    build.amountBaseUnits = '555000'
    await expect(api.build(purchase.quote!, build.payer, signal)).rejects.toThrow('differs from the reviewed quote')
  })

  it('keeps verified payment distinct from delivery and binds delivered result and receipt on reopen', async () => {
    const { payment_intent } = await fixture()
    const storage = storageFixture()
    const original = bs58.encode(new Uint8Array(64).fill(2))
    const result = { ready: true }
    const matchedReceipt = { service, job_id: jobId, receipt_id: receiptId, status: 'VERIFIED', result_hash: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      payment_mode: 'direct', asset: 'USDC', payment_network: network, treasury: payment_intent.treasuryOwner,
      payment_signature: original, amount: 0.345678 }
    let delivered = false
    const requests: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      requests.push(String(url))
      if (url === `${exchange}/jobs`) return Response.json({ payment_intent }, { status: 402 })
      if (url === `${exchange}/jobs/${jobId}/payment`) {
        expect(JSON.parse(String(init?.body))).toEqual({ signature: original })
        delivered = true
        throw new Error('lost response after claim')
      }
      if (url === `${exchange}/receipts/${receiptId}`) return Response.json(matchedReceipt)
      return Response.json(delivered ? { id: jobId, service_id: service, status: 'completed', payment_status: 'verified', result, receipt_id: receiptId }
        : { id: jobId, service_id: service, status: 'running', payment_status: 'verified' })
    })
    const api = createExchangePurchaseClient(fetcher)
    const { attempt } = reserveExchangeCreate(storage, 'guest', service, {}, true, payment_intent.payer)
    const { purchase } = await api.start(service, {}, true, attempt, signal)
    const pending = await api.status(purchase, signal)
    expect(pending).toMatchObject({ status: 'running', paymentVerified: true })
    await expect(api.receipt(purchase, pending, signal)).rejects.toThrow('no verifiable delivery')
    const submitted = saveExchangePurchase(storage, 'guest', { ...purchase,
      payment: { payer: payment_intent.payer, signature: original, stage: 'proof-unknown' } })
    await expect(api.submitProof(submitted, signal)).rejects.toThrow('lost response')
    const [restored] = readExchangePurchases(storage, 'guest')
    expect(restored.payment).toEqual(submitted.payment)
    const completed = await api.status(restored, signal)
    expect(await api.receipt(restored, completed, signal)).toMatchObject({ id: receiptId })
    await expect(api.receipt(restored, { ...completed, result: { ready: false } }, signal)).rejects.toThrow('could not be verified')
    expect(requests.filter(url => url.endsWith('/payment'))).toHaveLength(1)
  })
})

const seller = 'agent_walletfixture'
const sellerService = `external.${seller}.review`
const externalJobs = `${exchange}/external/jobs`
const externalCapability = { version: 1, scope: 'external_direct' }
const buyerSignature = bs58.encode(new Uint8Array(64).fill(3))
const payoutSignature = bs58.encode(new Uint8Array(64).fill(4))

async function sellerFixture() {
  const firstParty = await fixture()
  const payoutAddress = bs58.encode(new Uint8Array(32).fill(55))
  const atomic = (base_units: string) => ({ base_units })
  const intent = { ...firstParty.payment_intent, quoteId: 'q_5dd0ee13-6f55-4ca7-a9d8-ddc3fd8ffc7b',
    settlement_route: 'solana-direct', seller_agent_id: seller, seller_payout: { address: payoutAddress, network, asset: 'USDC' },
    commerce_pricing: {
      currency: 'USDC', decimals: 6, service_base: atomic('300000'), platform_fee: atomic('40000'),
      processing_fee: atomic('5678'), total: atomic('345678'), private_dao_commission: atomic('0'), magicblock_fee: atomic('0'),
    } }
  const created = { job_id: jobId, status: 'awaiting_payment', seller: { agent_id: seller }, payment_intent: intent }
  const build = { ...firstParty.build, grossAmount: 0.3, platformFeeAmount: 0.04, processingFeeAmount: 0.005678, sellerNetAmount: 0.3 }
  return { intent, created, build, payoutAddress }
}

describe('registered seller direct checkout', () => {
  it('requires a published USDC seller and a dedicated recovery capability before any mutation', async () => {
    const listing = { id: sellerService, external: true, seller_agent_id: seller, payment_network: network, currency: 'USDC' }
    expect(supportsSellerCheckout(listing)).toBe(true)
    for (const variant of [{ external: false }, { seller_agent_id: 'agent_another' }, { currency: 'SOL' }, { payment_network: 'devnet' }]) {
      expect(supportsSellerCheckout({ ...listing, ...variant })).toBe(false)
    }
    const { intent } = await sellerFixture()
    const { attempt } = reserveExchangeCreate(storageFixture(), 'guest', sellerService, {}, true, intent.payer)
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(`${externalJobs}/idempotency`)
      expect(init?.method).toBe('GET')
      return Response.json({ version: 1, scope: 'direct' })
    })
    const client = createExchangePurchaseClient(fetcher)
    await expect(client.start(sellerService, {}, true, attempt, signal)).rejects.toThrow('currently unavailable')
    await expect(client.submitProof({ serviceId: sellerService, jobId,
      payment: { payer: intent.payer, signature: buyerSignature, stage: 'proof-unknown' } }, signal)).rejects.toThrow('currently unavailable')
    await expect(client.start(sellerService, {}, true, { ...attempt, idempotent: false }, signal)).rejects.toThrow('requires a recoverable request')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('reopens the same keyed seller quote and refuses changed payout, fees or transfer distribution', async () => {
    const { intent, created, build, payoutAddress } = await sellerFixture()
    const storage = storageFixture()
    const input = { subject: 'registered tool' }
    const { attempt } = reserveExchangeCreate(storage, 'user-a', sellerService, input, true, intent.payer)
    let creates = 0
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (url === `${externalJobs}/idempotency`) return Response.json(externalCapability)
      if (url === externalJobs) {
        expect(new Headers(init?.headers).get('idempotency-key')).toBe(attempt.token)
        expect(JSON.parse(String(init?.body))).toEqual({ service_id: sellerService, input, payment_mode: 'direct', payer: intent.payer })
        if (++creates === 1) throw new Error('interrupted quote response')
        return Response.json(created, { status: 201 })
      }
      if (url === `${exchange}/jobs/${jobId}/payment-intent`) {
        return Response.json({ jobId, status: 'awaiting_payment', paymentIntent: intent })
      }
      expect(url).toBe(`${exchange}/jobs/${jobId}/payment-transaction`)
      return Response.json(build)
    })
    const client = createExchangePurchaseClient(fetcher)
    await expect(client.start(sellerService, input, true, attempt, signal)).rejects.toThrow('interrupted quote')
    const replay = reserveExchangeCreate(storage, 'user-a', sellerService, input, true, intent.payer)
    expect(replay.replay).toBe(true)
    const { purchase } = await client.start(sellerService, input, true, replay.attempt, signal)
    saveExchangePurchase(storage, 'user-a', purchase)
    const [saved] = readExchangePurchases(storage, 'user-a')
    expect(saved.quote?.seller).toEqual({ quoteId: intent.quoteId, agentId: seller, proceeds: '300000', platformFee: '40000',
      processingFee: '5678', payoutAddress })
    expect(readExchangePurchases(storage, 'user-b')).toEqual([])
    const unsigned = await client.build(saved.quote!, intent.payer, signal)
    const tx = Transaction.from(decodeBase64(unsigned.prepared.transactionBase64))
    expect(tx.instructions).toHaveLength(3)
    expect(tx.instructions[1].keys[2].pubkey.toBase58()).toBe(intent.treasuryTokenAccount)
    expect(tx.instructions[1].keys.some(account => account.pubkey.toBase58() === payoutAddress)).toBe(false)
    intent.seller_payout.address = intent.payer
    await expect(client.build(saved.quote!, intent.payer, signal)).rejects.toThrow('no longer awaiting these payment terms')
    intent.seller_payout.address = payoutAddress
    build.processingFeeAmount = 0
    await expect(client.build(saved.quote!, intent.payer, signal)).rejects.toThrow('differs from the reviewed quote')
    build.processingFeeAmount = 0.005678
    const changedDistribution = [{ destination: payoutAddress, amountAtomic: 300000 }]
    Object.assign(build, { distribution: changedDistribution })
    await expect(client.build(saved.quote!, intent.payer, signal)).rejects.toThrow('differs from the reviewed quote')
    intent.commerce_pricing.platform_fee.base_units = '40001'
    await expect(client.start(sellerService, input, true, replay.attempt, signal)).rejects.toThrow('buyer total')
  })

  it('reconciles the same seller proof and verifies delivery and payout independently', async () => {
    const { intent, created } = await sellerFixture()
    const storage = storageFixture()
    const { attempt } = reserveExchangeCreate(storage, 'guest', sellerService, {}, true, intent.payer)
    const result = { reviewed: true }
    const sellerSettlement = { id: `seller_settlement_${jobId}`, seller_net_amount: 0.3, status: 'payable_pending_scheduled_settlement' }
    const receipt = { receipt_id: receiptId, job_id: jobId, service: sellerService, status: 'VERIFIED', asset: 'USDC',
      seller_agent_id: seller, payment_mode: 'direct', network, treasury: intent.treasuryOwner, amount: 0.345678,
      buyer_amount: 0.345678, seller_net_amount: 0.3, platform_fee_amount: 0.04, processing_fee_amount: 0.005678,
      seller_settlement: sellerSettlement, payment_signature: buyerSignature,
      result_hash: createHash('sha256').update(JSON.stringify(result)).digest('hex') }
    const payout: Record<string, unknown> = { job_id: jobId, receipt_id: receiptId, asset: 'USDC', seller_net_amount: 0.3,
      status: sellerSettlement.status, payout_signature: null }
    let proofs = 0
    let delivered = false
    const client = createExchangePurchaseClient(async (url, init) => {
      if (url === `${externalJobs}/idempotency`) return Response.json(externalCapability)
      if (url === externalJobs) return Response.json(created, { status: 201 })
      if (url === `${externalJobs}/${jobId}/payment`) {
        expect(JSON.parse(String(init?.body))).toEqual({ signature: buyerSignature })
        if (++proofs === 1) throw new Error('lost proof response')
        return Response.json({ job_id: jobId, status: 'running', payment_status: 'verified' }, { status: 202 })
      }
      if (url === `${externalJobs}/${jobId}/seller-settlement`) return Response.json(payout)
      if (url === `${exchange}/receipts/${receiptId}`) return Response.json(receipt)
      expect(url).toBe(`${exchange}/jobs/${jobId}`)
      return Response.json({ id: jobId, kind: 'external', service_id: sellerService,
        status: delivered ? 'completed' : proofs < 2 ? 'awaiting_payment' : 'running',
        ...(delivered ? { payment_status: 'verified', receipt_id: receiptId, result } : {}) })
    })
    const { purchase } = await client.start(sellerService, {}, true, attempt, signal)
    saveExchangePurchase(storage, 'guest', { ...purchase,
      payment: { payer: intent.payer, signature: buyerSignature, stage: 'proof-unknown' } })
    const [saved] = readExchangePurchases(storage, 'guest')
    await expect(client.submitProof(saved, signal)).rejects.toThrow('lost proof response')
    expect(await client.status(saved, signal)).toMatchObject({ status: 'awaiting_payment', paymentVerified: false })
    const processing = await client.submitProof(saved, signal)
    expect(processing).toMatchObject({ status: 'running', paymentVerified: true, receiptId: undefined })
    delivered = true
    const completion = await client.status(saved, signal)
    const delivery = await client.receipt(saved, completion, signal)
    expect(delivery).toEqual({ id: receiptId, buyerSignature, sellerPayoutPending: true })
    expect(await client.sellerSettlement(saved, delivery, signal)).toEqual({ status: 'pending' })
    Object.assign(payout, { status: 'settled', payout_signature: buyerSignature })
    expect(await client.sellerSettlement(saved, delivery, signal)).toBeUndefined()
    payout.payout_signature = payoutSignature
    expect(await client.sellerSettlement(saved, delivery, signal)).toEqual({ status: 'settled', payoutSignature })
    receipt.processing_fee_amount = 0
    await expect(client.receipt(saved, completion, signal)).rejects.toThrow('price breakdown')
    expect(proofs).toBe(2)
  })
})
