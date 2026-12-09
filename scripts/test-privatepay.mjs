import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js'
import {
  PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_RESOURCE, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR,
  canonical, decodeBase64, encodeBase64, encodeProof, expectedRequestId, formatUsdc,
  paymentBody, paymentIntent, reviewChallenge, reviewServiceQuote, signPayment, usdcUnits,
} from '../src/lib/privatepay.ts'
import { PRIVATEPAY_STATUS_ENDPOINT, createPrivatePayClient, createPrivatePayStatusReader, privatePayStatusMessage, signExternalPrivatePayStatus } from '../src/lib/privatepayClient.ts'
import { PREVIOUS_PRIVATEPAY_ORIGIN } from '../src/lib/exchangeOrigin.ts'
import { signAsync, verifyAsync } from '@noble/ed25519'
import { createPrivatePaySession } from '../src/lib/privatepaySession.ts'
import { signWithExternalSolanaWallet } from '../src/lib/externalWallets.ts'

// Disposable, deterministic fixtures only. No network or real wallet is used.
const [buyer, merchantKey, strangerKey, blockhashKey] = await Promise.all(
  [17, 19, 23, 29].map(seed => Keypair.fromSeed(new Uint8Array(32).fill(seed))),
)
const merchant = merchantKey.publicKey.toBase58()
const stranger = strangerKey.publicKey.toBase58()
const blockhash = blockhashKey.publicKey.toBase58()
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const memo = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const clockStart = Date.parse('2026-11-21T12:00:00Z')
const id = 'a'.repeat(64)
const owner = { accountScope: 'auth0:fixture-a', walletId: 'local:fixture', payer: buyer.publicKey.toBase58() }
const intent = { resource: PRIVATEPAY_RESOURCE, providerId: 'privatedao-agent-exchange', amount: '1000000', recipient: merchant }
const baseAttempt = () => ({
  version: 1, origin: PRIVATEPAY_ORIGIN, owner: { ...owner }, intent: { ...intent },
  nonce: '00000000-0000-4000-8000-000000000001', createdAt: clockStart, submitted: false,
})
const ata = async address => (await PublicKey.findProgramAddress(
  [new PublicKey(address).toBytes(), token.toBytes(), new PublicKey(PRIVATEPAY_USDC).toBytes()], associated,
))[0]
async function transaction({ recipient = merchant, amount = '1000000', paymentId = id } = {}) {
  const data = new Uint8Array(9)
  data[0] = 3
  new DataView(data.buffer).setBigUint64(1, BigInt(amount), true)
  return new Transaction({ feePayer: buyer.publicKey, recentBlockhash: blockhash }).add(
    new TransactionInstruction({
      programId: token, data: Buffer.from(data),
      keys: [
        { pubkey: await ata(owner.payer), isSigner: false, isWritable: true },
        { pubkey: await ata(recipient), isSigner: false, isWritable: true },
        { pubkey: buyer.publicKey, isSigner: true, isWritable: false },
      ],
    }),
    new TransactionInstruction({ programId: memo, keys: [], data: Buffer.from(`payment:${paymentId}`) }),
  )
}
const wire = async tx => encodeBase64(await (await tx).serialize({ requireAllSignatures: false, verifySignatures: false }))
const fixtureSign = async prepared => {
  const tx = Transaction.from(decodeBase64(prepared.transactionBase64))
  await tx.partialSign(buyer)
  return wire(tx)
}
async function challenge(attempt = baseAttempt()) {
  return {
    error: 'payment_required', request_id: await expectedRequestId(attempt), payment_id: id,
    pdao: { required: false, selected: false },
    provider_checkout: { expires_at: new Date(clockStart + 300_000).toISOString() },
    x402: {
      x402Version: 2, resource: { url: attempt.intent.resource, mimeType: 'application/json' },
      accepts: [{
        scheme: 'exact-magicblock', network: PRIVATEPAY_NETWORK, asset: PRIVATEPAY_USDC,
        amount: attempt.intent.amount, payTo: merchant, maxTimeoutSeconds: 60,
        extra: {
          paymentId: id, merchantId: merchant, payer: owner.payer, cluster: 'mainnet-private',
          validator: PRIVATEPAY_VALIDATOR, settlement: 'ephemeral-rollup', resource: attempt.intent.resource,
          transaction: await wire(transaction({ amount: attempt.intent.amount })), recentBlockhash: blockhash,
          lastValidBlockHeight: 123456, expiresAt: new Date(clockStart + 300_000).toISOString(),
          assetTransferMethod: 'delegated-spl', paymentFlow: 'upfront',
        },
      }],
    },
  }
}
const requiredHeader = value => encodeBase64(new TextEncoder().encode(JSON.stringify(value.x402)))
const reviewedFixture = async (attempt = baseAttempt()) => {
  const response = await challenge(attempt)
  const review = await reviewChallenge(attempt, response, requiredHeader(response), clockStart, clockStart)
  Object.assign(attempt, { requestId: review.requestId, paymentId: review.paymentId, reviewExpiresAt: review.expiresAt })
  return { attempt, review, response }
}
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const receipt = attempt => ({
  status: 'paid', request_id: attempt.requestId, payment_id: attempt.paymentId,
  payment_response: { success: true, network: PRIVATEPAY_NETWORK, transaction: `privatepay:${'b'.repeat(32)}`, extensions: {request_id: attempt.requestId} },
})
const statusBody = (attempt, status) => ({
  version: 1, read_only: true, request_id: attempt.requestId, payment_id: attempt.paymentId,
  payer: attempt.owner.payer, resource: attempt.intent.resource, provider_id: attempt.intent.providerId,
  amount_base_units: attempt.intent.amount, asset: PRIVATEPAY_USDC, network: PRIVATEPAY_NETWORK, payTo: attempt.intent.recipient,
  status, ...(status === 'paid' ? { reference: `privatepay:${'b'.repeat(32)}` } : {}),
})
function memoryStorage() {
  const values = new Map()
  return {
    values, getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
  }
}
function harness({ transport, storage = memoryStorage(), statusReader, sessionOwner = owner } = {}) {
  let clock = clockStart
  let isCurrent = true
  let nonceNumber = 0
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url)
    assert.equal(parsed.origin, PRIVATEPAY_ORIGIN)
    calls.push({ url: String(url), options, body: options.body ? JSON.parse(options.body) : undefined })
    const result = transport && await transport(calls.at(-1), calls)
    if (result) return result
    if (parsed.pathname.endsWith('/route-audit')) return json({
      read_only: true, asset: PRIVATEPAY_USDC, merchant_pay_to_matches_treasury: true,
      treasury: merchant, privatepay_x402_pay_to: merchant,
    })
    if (parsed.pathname.endsWith('/verify')) {
      const body = calls.at(-1).body
      return json({ operation: 'verify', status: 'valid', isValid: true, request_id: body.request_id, payment_id: body.paymentPayload.payload.paymentId })
    }
    if (parsed.pathname.endsWith('/x402')) {
      const body = calls.at(-1).body
      const attempt = {
        ...baseAttempt(), owner: sessionOwner,
        intent: { resource: body.resource, providerId: body.provider_id, amount: body.amount_base_units, recipient: merchant }, nonce: body.nonce,
      }
      if (options.headers['PAYMENT-SIGNATURE']) return json(receipt({ ...attempt, requestId: await expectedRequestId(attempt), paymentId: body.payment_id }))
      const value = await challenge(attempt)
      return json(value, 402, { 'PAYMENT-REQUIRED': requiredHeader(value) })
    }
    assert.fail(`Unexpected fixture request: ${parsed.pathname}`)
  }
  const client = createPrivatePayClient(fetchImpl, statusReader)
  const sessionOptions = {
    owner: sessionOwner, client, storage, now: () => clock, isCurrent: () => isCurrent,
    nonce: () => `00000000-0000-4000-8000-${String(++nonceNumber).padStart(12, '0')}`,
  }
  const session = createPrivatePaySession(sessionOptions)
  return {
    session, client, calls, storage, sessionOptions,
    advance: ms => { clock += ms }, changeAccount: () => { isCurrent = false },
  }
}
const signedCalls = calls => calls.filter(call => call.options.headers?.['PAYMENT-SIGNATURE'])

test('USDC uses exact integer units and rejects unsupported precision and overflow', () => {
  assert.equal(usdcUnits('0.000001'), '1')
  assert.throws(() => usdcUnits('18446744073709.551615'))
  assert.equal(formatUsdc('9007199254740993'), '9007199254.740993')
  for (const value of ['0', '-1', '1e6', '0.0000001', '18446744073709.551616', 'NaN']) assert.throws(() => usdcUnits(value))
})

test('read-only quote checks the payer and provider commitments, exact merchant and units, fees, and freshness', async () => {
  const attempt = baseAttempt()
  const requestId = await expectedRequestId(attempt)
  const hash = value => createHash('sha256').update(canonical(value)).digest('hex')
  const accept = { scheme: 'exact-magicblock', network: PRIVATEPAY_NETWORK, asset: PRIVATEPAY_USDC, amount: intent.amount,
    payTo: merchant, maxTimeoutSeconds: 300, extra: { cluster: 'mainnet-private', settlement: 'ephemeral-rollup', paymentFlow: 'upfront',
      request_id: requestId, provider_commitment: hash(intent.providerId), pdao_required: false, pdao_benefits_selected: false,
      paymentId: hash({ requestId, payer: owner.payer, resource: intent.resource, providerId: intent.providerId, amount: intent.amount }) } }
  const envelope = value => {
    const requirements = { x402Version: 2, resource: {url: intent.resource}, accepts: [value] }
    return { request_id: requestId, requirements, header: btoa(JSON.stringify(requirements)), pdao: {selected: false} }
  }
  const quote = await reviewServiceQuote(attempt, envelope(accept), clockStart)
  assert.equal(quote.expiresAt, clockStart + 300000)
  assert.equal(quote.nonce, attempt.nonce)
  for (const change of [a => { a.extra.provider_commitment = hash('another provider') }, a => { a.extra.paymentId = id },
    a => { a.amount = '2' }, a => { a.payTo = stranger }, a => { a.extra.pdao_benefits_selected = true }]) {
    const changed = structuredClone(accept)
    change(changed)
    await assert.rejects(reviewServiceQuote(attempt, envelope(changed), clockStart), /differs/)
  }
  const f = harness()
  f.advance(300000)
  await f.session.requestQuote(intent, quote)
  assert.equal(f.calls.length, 0)
})

test('verification must explicitly confirm the original request and checkout before settlement is offered', async () => {
  const f = harness({ transport: call => call.url.endsWith('/verify') ? json({ isValid: true, operation: 'verify', status: 'rejected' }) : undefined })
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(fixtureSign)
  assert.equal(f.session.getSnapshot().stage, 'verification_pending')
  assert.match(f.session.getSnapshot().error, /rejected/)
  await f.session.submit()
  assert.equal(signedCalls(f.calls).length, 0)
})

test('canonical challenge, transaction inspection, proof and Base64 round trip', async () => {
  const { attempt, review } = await reviewedFixture()
  assert.equal(review.expiresAt, clockStart + 60_000)
  const proof = await signPayment(attempt, review, fixtureSign, () => true, () => clockStart)
  assert.equal(proof.payload.paymentId, id)
  assert.equal(canonical(proof.accepted), canonical(review.challenge.accepts[0]))
  assert.equal(await Transaction.from(decodeBase64(proof.payload.transaction)).verifySignatures(true), true)
  assert.deepEqual(JSON.parse(new TextDecoder().decode(decodeBase64(encodeProof(proof)))), proof)
  for (const malformed of ['AQ', 'AQ===', 'AB==', '_w==', ' AQ==']) assert.throws(() => decodeBase64(malformed))
  assert.throws(() => encodeProof({ ...proof, resource: { ...proof.resource, description: 'x'.repeat(16384) } }), /header size/)
})

test('checkout remains compatible with the existing Wallet Standard signing helper', async () => {
  const { attempt, review } = await reviewedFixture()
  const account = {
    address: owner.payer, publicKey: buyer.publicKey.toBytes(),
    chains: ['solana:mainnet'], features: ['solana:signTransaction'],
  }
  let walletCalls = 0
  const connected = {
    chain: 'solana', address: owner.payer, account, name: 'Offline fixture wallet',
    wallet: { accounts: [account], chains: ['solana:mainnet'], features: { 'standard:events': { version: '1.0.0', on: () => () => {} }, 'solana:signTransaction': {
      supportedTransactionVersions: ['legacy'],
      signTransaction: async input => {
        walletCalls++
        assert.equal(input.account, account)
        assert.equal(input.chain, 'solana:mainnet')
        const signed = await fixtureSign({ transactionBase64: encodeBase64(input.transaction) })
        return [{ signedTransaction: decodeBase64(signed) }]
      },
    } } },
  }
  const proof = await signPayment(attempt, review, prepared => signWithExternalSolanaWallet(connected, prepared), () => true, () => clockStart)
  assert.equal(walletCalls, 1)
  assert.equal(proof.payload.paymentId, id)
  assert.equal(await Transaction.from(decodeBase64(proof.payload.transaction)).verifySignatures(true), true)
})

const alteredFields = [
  ['asset', value => { value.x402.accepts[0].asset = stranger }],
  ['network', value => { value.x402.accepts[0].network = 'solana:devnet' }],
  ['amount', value => { value.x402.accepts[0].amount = '1000001' }],
  ['recipient', value => { value.x402.accepts[0].payTo = stranger }],
  ['resource', value => { value.x402.resource.url = 'https://other.example' }],
  ['provider/nonce commitment', value => { value.request_id = `pp_${'0'.repeat(32)}` }],
  ['payment ID', value => { value.x402.accepts[0].extra.paymentId = 'c'.repeat(64) }],
  ['payer', value => { value.x402.accepts[0].extra.payer = stranger }],
  ['merchant', value => { value.x402.accepts[0].extra.merchantId = stranger }],
  ['private cluster', value => { value.x402.accepts[0].extra.cluster = 'mainnet' }],
  ['validator', value => { value.x402.accepts[0].extra.validator = stranger }],
  ['settlement', value => { value.x402.accepts[0].extra.settlement = 'base' }],
  ['expiry', value => { value.x402.accepts[0].extra.expiresAt = 'not-a-date' }],
  ['optional PDAO charge', value => { value.pdao.selected = true }],
]
for (const [field, mutate] of alteredFields) {
  test(`rejects changed ${field} before wallet signing`, async () => {
    let signed = 0
    const f = harness({ transport: async call => {
      if (new URL(call.url).pathname.endsWith('/x402')) {
        const value = await challenge({ ...baseAttempt(), nonce: call.body.nonce })
        mutate(value)
        return json(value, 402, { 'PAYMENT-REQUIRED': requiredHeader(value) })
      }
    } })
    await f.session.requestQuote(intent)
    await f.session.signAndVerify(async () => { signed++; return '' })
    assert.equal(signed, 0)
    assert.equal(signedCalls(f.calls).length, 0)
    assert.ok(f.session.getSnapshot().error)
  })
}

test('rejects header/body disagreement and missing or ambiguous accepts', async () => {
  const response = await challenge()
  const changed = structuredClone(response)
  changed.x402.accepts[0].amount = '2'
  await assert.rejects(reviewChallenge(baseAttempt(), response, requiredHeader(changed), clockStart, clockStart), /disagree/)
  for (const accepts of [[], [response.x402.accepts[0], response.x402.accepts[0]]]) {
    await assert.rejects(reviewChallenge(baseAttempt(), { ...response, x402: { ...response.x402, accepts } }, null, clockStart, clockStart))
  }
})

test('rejects wrong recipient transfer, extra spending, sponsor, mint-derived account and memo', async () => {
  const mutations = [
    () => transaction({ recipient: stranger }),
    () => transaction({ amount: '2' }),
    () => transaction({ paymentId: 'c'.repeat(64) }),
    async () => (await transaction()).add(SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: new PublicKey(stranger), lamports: 1 })),
    async () => { const tx = await transaction(); tx.feePayer = new PublicKey(stranger); return tx },
    async () => { const tx = await transaction(); tx.instructions[0].keys[0].pubkey = new PublicKey(stranger); return tx },
    async () => { const tx = await transaction(); tx.instructions[1].keys.push({ pubkey: new PublicKey(stranger), isSigner: true, isWritable: false }); return tx },
  ]
  for (const mutate of mutations) {
    const response = await challenge()
    response.x402.accepts[0].extra.transaction = await wire(mutate())
    await assert.rejects(reviewChallenge(baseAttempt(), response, null, clockStart, clockStart), /transaction|approved/i)
  }
})

test('signer cannot change reviewed intent, message, blockhash or omit its signature', async () => {
  const { attempt, review } = await reviewedFixture()
  for (const signer of [
    async () => wire(transaction({ recipient: stranger })),
    async () => { const tx = await transaction(); tx.recentBlockhash = stranger; await tx.partialSign(buyer); return wire(tx) },
    async () => wire(transaction()),
    async () => { const tx = await transaction(); tx.addSignature(buyer.publicKey, new Uint8Array(64).fill(1)); return wire(tx) },
  ]) await assert.rejects(signPayment(attempt, review, signer, () => true, () => clockStart))
  const changed = structuredClone(review)
  changed.challenge.accepts[0].amount = '2'
  let calls = 0
  await assert.rejects(signPayment(attempt, changed, async () => { calls++; return '' }, () => true, () => clockStart), /approved purchase/)
  assert.equal(calls, 0)
})

test('expiry is enforced before signature, after wallet approval and before submission', async () => {
  const { attempt, review } = await reviewedFixture()
  let calls = 0
  await assert.rejects(signPayment(attempt, review, async () => { calls++; return '' }, () => true, () => clockStart + 60_000), /expired/)
  assert.equal(calls, 0)
  let clock = clockStart
  await assert.rejects(signPayment(attempt, review, async prepared => {
    const signed = await fixtureSign(prepared); clock += 60_000; return signed
  }, () => true, () => clock), /expired/)
  const f = harness()
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(fixtureSign)
  f.advance(60_000)
  await f.session.submit()
  assert.equal(signedCalls(f.calls).length, 0)
})

test('same-purchase quote retry and reload preserve nonce; deliberate new purchase gets a new nonce', async () => {
  let failures = 1
  const f = harness({ transport: async call => {
    if (call.url.endsWith('/x402') && failures-- > 0) throw new Error('Lost challenge response')
  } })
  await f.session.requestQuote(intent)
  assert.equal(JSON.parse([...f.storage.values.values()][0]).attempt.origin, 'https://agent.pdaowallet.com')
  const resumed = createPrivatePaySession(f.sessionOptions)
  await resumed.requestQuote(intent)
  const quotes = f.calls.filter(call => call.url.endsWith('/x402'))
  assert.equal(quotes.length, 2)
  assert.equal(quotes[0].body.nonce, quotes[1].body.nonce)
  assert.equal(resumed.getSnapshot().stage, 'review')
  resumed.reset()
  await resumed.requestQuote(intent)
  assert.notEqual(f.calls.at(-1).body.nonce, quotes[0].body.nonce)
  assert.notEqual(resumed.getSnapshot().attempt.requestId, await expectedRequestId(baseAttempt()))
})

test('reopening clears an expired unsigned checkout and starts a fresh payment', async () => {
  const storage = memoryStorage()
  const original = harness({ storage })
  await original.session.requestQuote(intent)
  const saved = JSON.parse([...storage.values.values()][0])
  assert.equal(saved.attempt.submitted, false)
  assert.ok(saved.attempt.reviewExpiresAt > clockStart)

  const reopened = harness({ storage })
  reopened.advance(saved.attempt.reviewExpiresAt - clockStart)
  const fresh = createPrivatePaySession({
    ...reopened.sessionOptions,
    nonce: () => '00000000-0000-4000-8000-000000000002',
  })
  assert.equal(fresh.getSnapshot().stage, 'idle')
  assert.equal(fresh.getSnapshot().attempt, undefined)
  assert.equal(storage.values.size, 0)

  await fresh.requestQuote(intent)
  assert.equal(fresh.getSnapshot().stage, 'review')
  assert.notEqual(fresh.getSnapshot().attempt.nonce, saved.attempt.nonce)
})

test('unsigned checkout 202 resumes by payment ID and original nonce', async () => {
  let first = true
  const f = harness({ transport: async call => {
    if (call.url.endsWith('/x402') && first) { first = false; return json({ status: 'pending', request_id: await expectedRequestId(baseAttempt()), payment_id: id, retry_after_seconds: 2 }, 202) }
  } })
  await f.session.requestQuote(intent)
  assert.equal(f.session.getSnapshot().stage, 'challenge')
  f.advance(2000)
  await f.session.requestQuote(intent)
  const calls = f.calls.filter(call => call.url.endsWith('/x402'))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.payment_id, id)
  assert.equal(calls[1].body.nonce, calls[0].body.nonce)
})

test('verification 202 and stripped isValid:false retain proof and never settle or re-sign', async () => {
  for (const response of [() => json({ status: 'pending', retry_after_seconds: 2 }, 202), () => json({ operation: 'verify', isValid: false })]) {
    let verification = 0
    let signatures = 0
    const f = harness({ transport: async call => call.url.endsWith('/verify') && verification++ === 0 ? response() : undefined })
    await f.session.requestQuote(intent)
    const signer = async prepared => { signatures++; return fixtureSign(prepared) }
    await f.session.signAndVerify(signer)
    assert.equal(f.session.getSnapshot().stage, 'verification_pending')
    await f.session.submit()
    assert.equal(signedCalls(f.calls).length, 0)
    f.advance(2000)
    await f.session.signAndVerify(signer)
    assert.equal(signatures, 1)
    assert.equal(f.session.getSnapshot().stage, 'verified')
  }
})

test('lost verification response retains the same proof for a retry without unlocking the wallet again', async () => {
  let failures = 1
  let signatures = 0
  const f = harness({ transport: async call => {
    if (call.url.endsWith('/verify') && failures-- > 0) throw new Error('Verification response lost')
  } })
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(async prepared => { signatures++; return fixtureSign(prepared) })
  assert.equal(f.session.getSnapshot().stage, 'verification_pending')
  await f.session.signAndVerify(async () => { assert.fail('The same proof must be reused') })
  assert.equal(f.session.getSnapshot().stage, 'verified')
  assert.equal(signatures, 1)
  const proofs = f.calls.filter(call => call.url.endsWith('/verify')).map(call => call.body.paymentPayload)
  assert.deepEqual(proofs[0], proofs[1])
  assert.equal(signedCalls(f.calls).length, 0)
})

test('settlement 202, temporary 503 and lost responses remain unresolved across reload', async () => {
  for (const outcome of [
    () => json({ status: 'pending', payment_id: id }, 202),
    () => json({ error: 'privatepay_settlement_unconfirmed' }, 503),
    () => { throw new Error('Response lost after settlement') },
  ]) {
    const f = harness({ transport: async call => call.options.headers?.['PAYMENT-SIGNATURE'] ? outcome() : undefined })
    await f.session.requestQuote(intent)
    await f.session.signAndVerify(fixtureSign)
    await Promise.all([f.session.submit(), f.session.submit()])
    assert.equal(signedCalls(f.calls).length, 1)
    assert.equal(f.session.getSnapshot().stage, 'pending')
    assert.throws(() => f.session.reset(), /unresolved/)
    const saved = [...f.storage.values.values()][0]
    assert.doesNotMatch(saved, /transaction|PAYMENT-SIGNATURE|passphrase|privateKey|token/)
    const resumed = createPrivatePaySession(f.sessionOptions)
    assert.equal(resumed.getSnapshot().stage, 'pending')
    f.advance(5000)
    await resumed.readStatus()
    await resumed.submit()
    assert.equal(signedCalls(f.calls).length, 1)
    assert.match(resumed.getSnapshot().error, /verification|confirm/i)
  }
})

test('status adapter uses authorized GET only; binds terms and never treats redacted refs as signatures', async () => {
  const { attempt } = await reviewedFixture()
  const calls = []
  let status = 'pending'
  let signatures = 0
  const signStatus = async proof => {
    signatures++
    return signAsync(privatePayStatusMessage(proof), new Uint8Array(32).fill(17))
  }
  const read = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, signStatus, async (url, options) => {
    calls.push({ url: new URL(url), options })
    return json(statusBody(attempt, status))
  })
  assert.equal(signatures, 0)
  for (let i = 0; i < 3; i++) assert.equal((await read(attempt, new AbortController().signal)).status, 'pending')
  status = 'paid'
  assert.equal((await read(attempt, new AbortController().signal)).reference, `privatepay:${'b'.repeat(32)}`)
  for (const { url, options } of calls) {
    assert.equal(options.method, 'GET')
    assert.equal(options.credentials, 'omit')
    const [, payer, issuedAt, sig] = /^PrivatePAY-Status ([^.]+)\.(\d+)\.(.+)$/.exec(options.headers.authorization)
    const expectedMessage = new TextEncoder().encode(`PrivateDAO PrivatePAY status v1\norigin=${PRIVATEPAY_ORIGIN}\npayer=${owner.payer}\nrequest_id=${attempt.requestId}\npayment_id=${attempt.paymentId}\nissued_at=${issuedAt}`)
    assert.equal(payer, owner.payer)
    assert.ok(await verifyAsync(decodeBase64(sig), expectedMessage, buyer.publicKey.toBytes(), { zip215: false }))
    assert.equal(options.body, undefined)
    assert.equal(options.headers['PAYMENT-SIGNATURE'], undefined)
    assert.equal(url.searchParams.get('payment_id'), id)
    assert.equal(url.searchParams.has('nonce'), false)
  }
  assert.equal(signatures, calls.length)
  const conflicting = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, signStatus, async () => json(statusBody(attempt, 'paid'), 202))
  await assert.rejects(conflicting(attempt, new AbortController().signal), /conflicting/)
  let reads = 0
  const wrongSigner = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT,
    proof => signAsync(privatePayStatusMessage(proof), new Uint8Array(32).fill(23)), async () => { reads++; return json({}) })
  await assert.rejects(wrongSigner(attempt, new AbortController().signal), /original payer/)
  const abort = new AbortController()
  const changed = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, async proof => {
    abort.abort()
    return signStatus(proof)
  }, async () => { reads++; return json({}) })
  await assert.rejects(changed(attempt, abort.signal), /abort/i)
  assert.equal(reads, 0)
  for (const edit of [
    value => { value.payer = stranger }, value => { value.amount_base_units = '2' },
    value => { value.payTo = stranger }, value => { value.resource = 'https://other.example' },
    value => { value.payment_id = 'c'.repeat(64) }, value => { value.reference = 'not-a-private-reference' },
  ]) {
    const bad = statusBody(attempt, 'paid'); edit(bad)
    const reader = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, signStatus, async () => json(bad))
    await assert.rejects(reader(attempt, new AbortController().signal))
  }
  for (const code of [401, 403, 404, 503]) {
    const reader = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, signStatus, async () => json({}, code))
    await assert.rejects(reader(attempt, new AbortController().signal), /authorization|available/)
  }
  assert.throws(() => createPrivatePayStatusReader('https://other.example/status'))
  assert.throws(() => createPrivatePayStatusReader(`${PRIVATEPAY_ORIGIN}/api/privatepay/x402/settle`))
})

test('old standalone receipts keep their exact resource, payer and signing origin through reload', async () => {
  const legacy = 'https://agents.privatedao.org'
  for (const resource of [`${legacy}/services/privatepay-x402`, 'https://merchant.example/order/123']) {
    const attempt = { ...baseAttempt(), intent: { ...intent, resource }, paymentId: id, submitted: true }
    delete attempt.origin
    attempt.requestId = await expectedRequestId(attempt)
    const storage = memoryStorage(), key = canonical({ accountScope: owner.accountScope, payer: owner.payer })
    storage.setItem(key, JSON.stringify({ attempt }))
    let gets = 0
    const reader = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, proof =>
      signAsync(privatePayStatusMessage(proof), new Uint8Array(32).fill(17)), async (url, options) => {
      gets++
      assert.equal(url.origin, 'https://agent.pdaowallet.com')
      assert.equal(options.method, 'GET')
      const [, stamp, signature] = options.headers.authorization.split('.')
      const original = `PrivateDAO PrivatePAY status v1\norigin=${legacy}\npayer=${owner.payer}\nrequest_id=${attempt.requestId}\npayment_id=${id}\nissued_at=${stamp}`
      assert.ok(await verifyAsync(decodeBase64(signature), new TextEncoder().encode(original), buyer.publicKey.toBytes(), { zip215: false }))
      return json(statusBody(attempt, 'paid'))
    })
    const { session } = harness({ storage, statusReader: reader })
    await session.readStatus()
    assert.equal(session.getSnapshot().receiptVerified, true)
    assert.equal(gets, 1)
    assert.deepEqual(JSON.parse(storage.getItem(key)).attempt, { ...attempt, origin: legacy, settlementReference: `privatepay:${'b'.repeat(32)}` })
  }
})

test('an unknown stored signing origin fails before signing or transmitting a status read', async () => {
  const { attempt } = await reviewedFixture()
  const reader = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, () => assert.fail('unexpected signing'), () => assert.fail('unexpected request'))
  for (const origin of [null, 'https://agent.pdaowallet.com.example', 'https://agents.pdaowallet.com.example', 'https://agents.privatedao.org/', 'https://merchant.example']) {
    await assert.rejects(reader({ ...attempt, origin }, new AbortController().signal), /Unrecognized PrivatePAY origin/)
  }
})

test('external status signer requires the original Mainnet account and exact detached message', async () => {
  const { attempt } = await reviewedFixture()
  const proof = { origin: PRIVATEPAY_ORIGIN, payer: owner.payer, requestId: attempt.requestId, paymentId: attempt.paymentId, issuedAt: Math.floor(Date.now() / 1000) }
  const account = { address: proof.payer, publicKey: buyer.publicKey.toBytes(), chains: ['solana:mainnet'], features: ['solana:signMessage'] }
  let prompts = 0
  const feature = { signMessage: async ({ account: selected, message }) => {
    prompts++
    assert.equal(selected, account)
    return [{ signedMessage: message, signature: await signAsync(message, new Uint8Array(32).fill(17)) }]
  } }
  const connected = { address: proof.payer, account, wallet: { accounts: [account], chains: ['solana:mainnet'], features: { 'solana:signMessage': feature } } }
  const signature = await signExternalPrivatePayStatus(connected, proof)
  assert.ok(await verifyAsync(signature, privatePayStatusMessage(proof), account.publicKey, { zip215: false }))
  account.features = ['solana:signTransaction']
  await assert.rejects(signExternalPrivatePayStatus(connected, proof), /supports signing status/)
  assert.equal(prompts, 1)
  account.features = ['solana:signMessage']
  feature.signMessage = async () => [{ signedMessage: new Uint8Array([1]), signature }]
  await assert.rejects(signExternalPrivatePayStatus(connected, proof), /changed/)
})

test('local vault derives the original payer before signing a purchase status message', async () => {
  const { signPrivatePayStatus } = await import('../src/lib/walletVault.ts')
  const { entropyToMnemonic, mnemonicToSeed } = await import('@scure/bip39')
  const { wordlist } = await import('@scure/bip39/wordlists/english.js')
  const { derivePath } = await import('ed25519-hd-key')
  const phrase = entropyToMnemonic(new Uint8Array(16), wordlist)
  const seed = await mnemonicToSeed(phrase)
  const fixturePayer = await Keypair.fromSeed(derivePath("m/44'/501'/0'/0'", Buffer.from(seed).toString('hex')).key)
  const passphrase = 'disposable-test-vault'
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12))
  const material = await crypto.subtle.importKey('raw', Buffer.from(passphrase), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, hash: 'SHA-256', iterations: 310000 }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(JSON.stringify({ phrase })))
  const record = { solanaAddress: fixturePayer.publicKey.toBase58(), salt: encodeBase64(salt), iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) }
  const proof = { origin: PRIVATEPAY_ORIGIN, payer: record.solanaAddress, requestId: `pp_${'a'.repeat(32)}`, paymentId: id, issuedAt: Math.floor(Date.now() / 1000) }
  const signal = new AbortController().signal
  const signature = await signPrivatePayStatus(record, passphrase, proof, signal)
  assert.ok(await verifyAsync(signature, privatePayStatusMessage(proof), fixturePayer.publicKey.toBytes(), { zip215: false }))
  await assert.rejects(signPrivatePayStatus({ ...record, solanaAddress: stranger }, passphrase, { ...proof, payer: stranger }, signal), /address mismatch/i)
  await assert.rejects(signPrivatePayStatus(record, 'wrong passphrase', proof, signal), /did not unlock/)
})

for (const issuance of ['canonical', 'previous', 'legacy']) test(`wallet reads the original ${issuance} checkout through the canonical Exchange after an interrupted settlement`, {
  skip: !process.env.PRIVATEPAY_EXCHANGE_SOURCE,
}, async t => {
  const root = process.env.PRIVATEPAY_EXCHANGE_SOURCE
  const original = baseAttempt()
  if (issuance === 'previous') {
    original.origin = PREVIOUS_PRIVATEPAY_ORIGIN
    original.intent.resource = `${PREVIOUS_PRIVATEPAY_ORIGIN}/services/privatepay-x402`
  } else if (issuance === 'legacy') {
    delete original.origin
    original.intent.resource = 'https://agents.privatedao.org/services/privatepay-x402'
  }
  const { attempt, review } = await reviewedFixture(original)
  const proof = await signPayment(attempt, review, fixtureSign, () => true, () => clockStart)
  const provider = 'https://merchant.invalid'
  const config = {
    NODE_ENV: 'test', AGENT_DOMAIN: new URL(PRIVATEPAY_ORIGIN).hostname, AGENT_EXCHANGE_TEST_MODE: 'true', AGENT_EXCHANGE_ALLOW_TEST_STORAGE: 'true', AGENT_EXCHANGE_RPC_FIXTURE: 'true',
    PRIVATEPAY_ENABLED: 'true', PRIVATEPAY_PRIVACY_RAIL: 'magicblock-private-ephemeral-rollup', PRIVATEPAY_FACILITATOR_URL: provider,
    PRIVATEPAY_PROVIDER_URL: provider, PRIVATEPAY_PROVIDER_HANDLE: 'fixture@magicblock.id', PRIVATEPAY_PAYMENT_INGRESS: stranger,
    PRIVATEPAY_MERCHANT_ID: merchant, PRIVATEPAY_X402_PAY_TO: merchant, PRIVATEPAY_CONFIDENTIAL_MINT: PRIVATEPAY_USDC,
    PRIVATEPAY_REQUIRE_ONCHAIN_SETTLEMENT_PROOF: 'false', PRIVATEPAY_FACILITATOR_API_KEY: 'offline-fixture',
  }
  for (const gate of ['CONFORMANCE_VERIFIED', 'MAINNET_VERIFIED', 'RELATIONSHIP_PRIVACY_VERIFIED', 'AMOUNT_PRIVACY_VERIFIED',
    'TIMING_PRIVACY_VERIFIED', 'E2E_VERIFIED', 'TREASURY_SPLIT_VERIFIED', 'PUBLIC_TRACE_VERIFIED', 'PROVIDER_METADATA_DISCLOSURE_VERIFIED',
    'MERCHANT_ACCOUNTS_DELEGATED', 'MERCHANT_CHECKOUT_ENABLED', 'PROVIDER_HANDLE_VERIFIED']) config[`PRIVATEPAY_${gate}`] = 'true'
  const previous = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]))
  Object.assign(process.env, config)
  t.after(() => { for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  const { handler, resetForTests } = await import(pathToFileURL(`${root}/src/handler.mjs`))
  resetForTests()
  const calls = []
  let status = 'pending'
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, provider)
    calls.push(`${options.method} ${url.pathname}`)
    if (url.pathname === '/v1/payments') return json({ id, status: 'created' })
    if (url.pathname.endsWith('/pay')) return json({}, 402, { 'PAYMENT-REQUIRED': encodeBase64(new TextEncoder().encode(JSON.stringify(review.challenge))) })
    if (url.pathname.endsWith('/verify')) return json({ isValid: true })
    if (url.pathname.endsWith('/settle')) throw new Error('Lost provider response')
    assert.equal(options.method, 'GET')
    assert.equal(url.pathname, `/v1/payments/${id}`)
    return json({ payment: { id, status, amount: attempt.intent.amount, payer: owner.payer, merchantId: merchant, resource: attempt.intent.resource, signature: '3'.repeat(87) } },
      status === 'pending' ? 202 : 200)
  })
  const exchangeFetch = async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, PRIVATEPAY_ORIGIN)
    const response = await handler({ requestContext: { domainName: url.hostname, http: { path: url.pathname, method: options.method } },
      headers: options.headers, queryStringParameters: Object.fromEntries(url.searchParams), body: options.body })
    return new Response(response.body, { status: response.statusCode, headers: response.headers })
  }
  let approvals = 0
  const reader = createPrivatePayStatusReader(PRIVATEPAY_STATUS_ENDPOINT, request => {
    approvals++
    return signAsync(privatePayStatusMessage(request), new Uint8Array(32).fill(17))
  }, exchangeFetch)
  const client = createPrivatePayClient(exchangeFetch, reader)
  const signal = new AbortController().signal
  const quote = await client.challenge({ ...attempt, paymentId: undefined }, signal)
  assert.equal(quote.status, 402, JSON.stringify(quote.body))
  assert.equal(quote.body.request_id, attempt.requestId)
  assert.equal((await client.submit(attempt, proof, signal)).status, 'pending')
  assert.equal(approvals, 0)
  assert.equal((await client.readStatus(attempt, signal)).status, 'pending')
  status = 'paid'
  const paid = await client.readStatus(structuredClone(attempt), signal)
  assert.equal(paid.status, 'paid')
  assert.match(paid.reference, /^privatepay:[a-f0-9]{32}$/)
  assert.equal(approvals, 2)
  assert.deepEqual(calls, ['POST /v1/payments', `POST /v1/x402/payments/${id}/pay`, 'POST /v1/x402/verify',
    'POST /v1/x402/settle', `GET /v1/payments/${id}`, `GET /v1/payments/${id}`])
})

test('delayed paid/failed status resolves the original attempt without additional submission', async () => {
  for (const terminal of ['paid', 'failed', 'expired']) {
    let status = 'pending'
    const f = harness({
      transport: async call => call.options.headers?.['PAYMENT-SIGNATURE'] ? json({ status: 'pending' }, 202) : undefined,
      statusReader: async () => ({ status, ...(status === 'paid' ? { reference: `privatepay:${'b'.repeat(32)}` } : {}) }),
    })
    await f.session.requestQuote(intent)
    await f.session.signAndVerify(fixtureSign)
    await f.session.submit()
    f.advance(2000)
    const resumed = createPrivatePaySession(f.sessionOptions)
    await resumed.readStatus()
    assert.equal(resumed.getSnapshot().stage, 'pending')
    status = terminal
    await resumed.readStatus()
    assert.equal(resumed.getSnapshot().stage, terminal)
    assert.equal(signedCalls(f.calls).length, 1)
    resumed.reset()
    assert.equal(resumed.getSnapshot().stage, 'idle')
  }
})

test('status discovering an already pending payment locks reset even before a local submission', async () => {
  const f = harness({ statusReader: async () => ({ status: 'pending' }) })
  await f.session.requestQuote(intent)
  await f.session.readStatus()
  assert.equal(f.session.getSnapshot().attempt.submitted, true)
  assert.equal(f.session.getSnapshot().stage, 'pending')
  assert.throws(() => f.session.reset(), /unresolved/)
  await f.session.signAndVerify(async () => { assert.fail('Pending payment cannot be signed again') })
  assert.equal(signedCalls(f.calls).length, 0)
  assert.equal(createPrivatePaySession(f.sessionOptions).getSnapshot().stage, 'pending')
})

test('paid submission requires bound IDs, matching receipt header, and a separately verified status before reset', async () => {
  const { attempt } = await reviewedFixture()
  const paid = receipt(attempt)
  const mutations = [
    value => { delete value.payment_id },
    value => { value.payment_response.extensions.request_id = `pp_${'0'.repeat(32)}` },
    value => { value.payment_response.success = false },
  ]
  for (const mutate of mutations) {
    const value = structuredClone(paid)
    mutate(value)
    const f = harness({ transport: call => call.options.headers?.['PAYMENT-SIGNATURE'] ? json(value) : undefined })
    await f.session.requestQuote(intent)
    await f.session.signAndVerify(fixtureSign)
    await f.session.submit()
    assert.equal(f.session.getSnapshot().stage, 'pending')
    assert.throws(() => f.session.reset(), /unresolved/)
  }
  const client = createPrivatePayClient(async () => json(paid, 200, { 'PAYMENT-RESPONSE': btoa('{"success":false}') }))
  const { review } = await reviewedFixture()
  const proof = await signPayment(attempt, review, fixtureSign, () => true, () => clockStart)
  await assert.rejects(client.submit(attempt, proof, new AbortController().signal), /disagree/)
  let reference = `privatepay:${'c'.repeat(32)}`
  const f = harness({ statusReader: async () => ({ status: 'paid', reference }) })
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(fixtureSign)
  await f.session.submit()
  assert.equal(f.session.getSnapshot().stage, 'paid')
  assert.equal(f.session.getSnapshot().receiptVerified, false)
  assert.throws(() => f.session.reset(), /unresolved/)
  const resumed = createPrivatePaySession({ ...f.sessionOptions, owner: { ...owner, walletId: 'rediscovered-provider' } })
  await resumed.readStatus()
  assert.equal(resumed.getSnapshot().stage, 'pending')
  assert.match(resumed.getSnapshot().error, /disagree/)
  reference = paid.payment_response.transaction
  await resumed.readStatus()
  assert.equal(resumed.getSnapshot().receiptVerified, true)
  assert.equal(signedCalls(f.calls).length, 1)
})

test('ambiguous settlement body timeout allows only status recovery, including after reopen', async () => {
  const f = harness()
  let movingRequests = 0
  const stalled = createPrivatePayClient(async (_url, init) => {
    assert.ok(init.headers['PAYMENT-SIGNATURE'])
    movingRequests++
    return { json: () => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) }
  }, undefined, 15)
  const session = createPrivatePaySession({ ...f.sessionOptions, client: { ...f.client, submit: stalled.submit } })
  await session.requestQuote(intent)
  await session.signAndVerify(fixtureSign)
  await session.submit()
  assert.match(session.getSnapshot().error, /timed out/)
  await session.submit()
  const reopened = createPrivatePaySession(f.sessionOptions)
  assert.equal(reopened.getSnapshot().stage, 'pending')
  assert.throws(() => reopened.reset(), /unresolved/)
  assert.equal(movingRequests, 1)
})

test('reopening retains the original checkout ID when the challenge identity changes', async () => {
  let change = false
  const f = harness({ transport: call => change && call.url.endsWith('/x402')
    ? json({ status: 'pending', request_id: f.session.getSnapshot().attempt.requestId, payment_id: 'c'.repeat(64) }, 202) : undefined })
  await f.session.requestQuote(intent)
  change = true
  const reopened = createPrivatePaySession(f.sessionOptions)
  await reopened.requestQuote(intent)
  assert.equal(reopened.getSnapshot().attempt.paymentId, id)
  assert.match(reopened.getSnapshot().error, /ID changed/)
  assert.equal(signedCalls(f.calls).length, 0)
})

test('account switch during signature discards it; recovery is isolated by user and wallet', async () => {
  const f = harness()
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(async prepared => {
    const signed = await fixtureSign(prepared); f.changeAccount(); return signed
  })
  assert.equal(f.calls.some(call => call.url.endsWith('/verify')), false)
  assert.equal(signedCalls(f.calls).length, 0)
  const another = createPrivatePaySession({
    ...f.sessionOptions, owner: { ...owner, accountScope: 'auth0:fixture-b' }, isCurrent: () => true,
  })
  assert.equal(another.getSnapshot().attempt, undefined)
  const otherWallet = createPrivatePaySession({
    ...f.sessionOptions, owner: { ...owner, payer: stranger }, isCurrent: () => true,
  })
  assert.equal(otherWallet.getSnapshot().attempt, undefined)
})

test('account changes invalidate late challenge, verification and status responses', async () => {
  for (const boundary of ['challenge', 'verification', 'status']) {
    let release
    let started
    const entered = new Promise(resolve => { started = resolve })
    const pending = new Promise(resolve => { release = resolve })
    const f = harness({
      transport: async call => {
        if ((boundary === 'challenge' && call.url.endsWith('/x402'))
          || (boundary === 'verification' && call.url.endsWith('/verify'))) {
          started()
          await pending
        }
      },
      statusReader: async () => { started(); await pending; return { status: 'paid', reference: `privatepay:${'b'.repeat(32)}` } },
    })
    let work
    if (boundary === 'challenge') work = f.session.requestQuote(intent)
    else {
      await f.session.requestQuote(intent)
      work = boundary === 'verification' ? f.session.signAndVerify(fixtureSign) : f.session.readStatus()
    }
    await entered
    const before = f.session.getSnapshot()
    f.changeAccount()
    release()
    await work
    assert.equal(f.session.getSnapshot(), before)
    const another = createPrivatePaySession({
      ...f.sessionOptions, owner: { ...owner, accountScope: 'auth0:fixture-b' }, isCurrent: () => true,
    })
    assert.equal(another.getSnapshot().stage, 'idle')
    assert.equal(another.getSnapshot().attempt, undefined)
    assert.equal(signedCalls(f.calls).length, 0)
  }
})

test('storage failure before submission prevents spending; corrupt recovery fails closed', async () => {
  const storage = memoryStorage()
  const f = harness({ storage })
  await f.session.requestQuote(intent)
  await f.session.signAndVerify(fixtureSign)
  storage.setItem = () => { throw new Error('Storage full') }
  await f.session.submit()
  assert.equal(signedCalls(f.calls).length, 0)
  assert.equal(f.session.getSnapshot().attempt.submitted, false)
  const corrupted = memoryStorage()
  corrupted.values.set([...storage.values.keys()][0], '{"attempt":null}')
  const restored = createPrivatePaySession({ ...f.sessionOptions, storage: corrupted })
  assert.equal(restored.getSnapshot().stage, 'pending')
  assert.throws(() => restored.reset())
})

test('wallet serializer passes the real separate Exchange proof validator', {
  skip: !process.env.PRIVATEPAY_EXCHANGE_SOURCE,
}, async () => {
  const root = process.env.PRIVATEPAY_EXCHANGE_SOURCE.replace(/\/$/, '')
  const { assertPrivatePayPaymentPayload, decodePrivatePaySignature } = await import(pathToFileURL(`${root}/src/privatepay.mjs`))
  const { digest } = await import(pathToFileURL(`${root}/src/canonical.mjs`))
  const { attempt, review } = await reviewedFixture()
  const expected = `pp_${digest({ resource: intent.resource, providerId: intent.providerId, amount: intent.amount, nonce: attempt.nonce }).slice(0, 32)}`
  assert.equal(attempt.requestId, expected)
  const proof = await signPayment(attempt, review, fixtureSign, () => true, () => clockStart)
  assert.deepEqual(decodePrivatePaySignature(encodeProof(proof)), proof)
  const body = { x402Version: 2, paymentPayload: proof, paymentRequirements: review.challenge.accepts[0] }
  assert.equal(assertPrivatePayPaymentPayload(body), true)
  for (const paymentId of [undefined, 'c'.repeat(64)]) {
    const invalid = structuredClone(body)
    invalid.paymentPayload.payload.paymentId = paymentId
    assert.throws(() => assertPrivatePayPaymentPayload(invalid))
  }
  assert.equal(paymentBody(attempt).nonce, attempt.nonce)
})


test('UI input and recovery respect the service checkout maximum', () => {
  assert.equal(usdcUnits('1000000'), '1000000000000')
  assert.equal(paymentIntent({ ...intent, amount: '1000000000000' }).amount, '1000000000000')
  assert.throws(() => usdcUnits('1000000.000001'))
  assert.throws(() => paymentIntent({ ...intent, amount: '1000000000001' }))
})


test('payer and merchant must be different before creating a service checkout', async () => {
  const f = harness()
  await f.session.requestQuote({ ...intent, recipient: owner.payer })
  assert.match(f.session.getSnapshot().error, /different from the merchant/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.session.getSnapshot().stage, 'idle')
})

test('fee disclosure preserves exact transfer authority and rejects additional debits or token approvals before signing', async () => {
  const [job, merchantLink] = await Promise.all([
    readFile(new URL('../src/ExchangeJobPrivatePay.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ExternalPrivatePay.tsx', import.meta.url), 'utf8'),
  ])
  function expectTerm(component, label, value) {
    const row = `<dt>${label}</dt><dd>${value}</dd>`
    assert.ok(component.replace(/>\s+</g, '><').includes(row), `Missing checkout term: ${label} → ${value}`)
  }
  for (const [label, field] of [
    ['Service subtotal', 'service_subtotal_base_units'],
    ['Platform fee', 'platform_fee_base_units'],
    ['Processing fee', 'processing_fee_base_units'],
    ['PrivatePAY fee', 'privatepay_fee_base_units'],
    ['Treasury portion (included in total)', 'treasury_base_units'],
  ]) {
    expectTerm(job, label, `{formatUsdc(pricing.${field})} USDC`)
  }
  expectTerm(job, 'Buyer total', '{formatUsdc(pricing.total_base_units)} USDC · Solana Mainnet')
  expectTerm(job, 'Treasury recipient', '<code>{pricing.pay_to}</code>')

  expectTerm(merchantLink, 'Merchant recipient', '<code>{merchant.merchant}</code>')
  expectTerm(merchantLink, 'Buyer total · merchant receives', '{formatUsdc(merchant.amount)} USDC')
  expectTerm(merchantLink, 'PDAO commission', 'None on this direct link')
  expectTerm(merchantLink, 'Provider fee', "{payment?.review ? '0 USDC verified' : '0 USDC required at preparation'}")
  expectTerm(merchantLink, 'Rollup transaction fee', "{payment?.review ? '0 lamports verified' : '0 lamports required at preparation'}")
  assert.match(merchantLink, /A shield deposit has its own fees\./)

  const extraTransfer = (await transaction({ recipient: stranger, amount: '1' })).instructions[0]
  const approveData = Buffer.alloc(9)
  approveData[0] = 4 // SPL Token Approve: a separate spending allowance is never part of checkout.
  approveData.writeBigUInt64LE(1n, 1)
  const extraApproval = new TransactionInstruction({
    programId: token, data: approveData,
    keys: [
      { pubkey: await ata(owner.payer), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(stranger), isSigner: false, isWritable: false },
      { pubkey: buyer.publicKey, isSigner: true, isWritable: false },
    ],
  })
  for (const instruction of [extraTransfer, extraApproval]) {
    let signatures = 0
    const f = harness({ transport: async call => {
      if (new URL(call.url).pathname.endsWith('/x402')) {
        const value = await challenge({ ...baseAttempt(), nonce: call.body.nonce })
        value.x402.accepts[0].extra.transaction = await wire((await transaction()).add(instruction))
        return json(value, 402, { 'PAYMENT-REQUIRED': requiredHeader(value) })
      }
    } })
    await f.session.requestQuote(intent)
    assert.match(f.session.getSnapshot().error, /transaction does not match/)
    await f.session.signAndVerify(async () => { signatures++; return '' })
    assert.equal(signatures, 0)
    assert.equal(signedCalls(f.calls).length, 0)
    assert.equal(f.calls.some(call => new URL(call.url).pathname.endsWith('/verify')), false)
  }
})
