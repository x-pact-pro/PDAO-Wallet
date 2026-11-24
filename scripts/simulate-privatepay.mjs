import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script = fileURLToPath(import.meta.url)
const walletRoot = fileURLToPath(new URL('../', import.meta.url))
const exchangeRoot = process.env.PRIVATEPAY_EXCHANGE_SOURCE
  ? resolve(process.env.PRIVATEPAY_EXCHANGE_SOURCE)
  : fileURLToPath(new URL('../../PrivateDAO-Agent-Exchange', import.meta.url))

function launchIsolated() {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 26, 'Run with Node.js 26 or newer')
  for (const root of [walletRoot, exchangeRoot]) {
    assert.ok(realpathSync(join(root, 'node_modules')), `${root} needs its locked dependencies installed`)
  }
  const readable = [
    script, join(walletRoot, 'package.json'), join(walletRoot, 'src/lib'),
    join(walletRoot, 'node_modules'), join(exchangeRoot, 'package.json'),
    join(exchangeRoot, 'src'), join(exchangeRoot, 'node_modules'),
  ].flatMap(path => [path, realpathSync(path)])
  const child = spawnSync(process.execPath, [
    '--permission', ...[...new Set(readable)].map(path => `--allow-fs-read=${path}`),
    script, '--isolated-fixture',
  ], {
    cwd: walletRoot, stdio: 'inherit', timeout: 120_000,
    env: { PRIVATEPAY_EXCHANGE_SOURCE: exchangeRoot, TZ: 'UTC' },
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
}

const json = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers })
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64')
const fromB64 = value => JSON.parse(Buffer.from(value, 'base64').toString())

async function simulate() {
  assert.ok(process.permission && !process.permission.has('net')
    && !process.permission.has('child') && !process.permission.has('fs.write'),
  'The fixture requires Node permissions with network, subprocesses and writes denied')
  const { Keypair, PublicKey, Transaction, TransactionInstruction } = await import('@solana/web3.js')
  const {
    PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_RESOURCE, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR,
    inspectPaymentTransaction,
  } = await import('../src/lib/privatepay.ts')
  const { createPrivatePayClient, createPrivatePayStatusReader, privatePayStatusMessage } =
    await import('../src/lib/privatepayClient.ts')
  const { createPrivatePaySession } = await import('../src/lib/privatepaySession.ts')

  const buyerSeed = Buffer.alloc(32, 17)
  const buyer = await Keypair.fromSeed(buyerSeed)
  const payer = buyer.publicKey.toBase58()
  const recipient = (await Keypair.fromSeed(Buffer.alloc(32, 19))).publicKey.toBase58()
  const ingress = new PublicKey(Buffer.alloc(32, 29)).toBase58()
  const blockhash = new PublicKey(Buffer.alloc(32, 31)).toBase58()
  const amount = '1000000'
  const paymentId = 'a'.repeat(64)
  const providerId = 'privatedao-agent-exchange'
  const providerOrigin = 'https://magicblock.invalid'
  const rpcOrigin = 'https://solana-rpc.invalid'
  const settlementId = '2'.repeat(88)
  const fixtureBearer = 'local-fixture-only'
  const expiry = new Date(Date.now() + 300_000).toISOString()
  const x402 = '/api/privatepay/x402'
  const statusUrl = `${PRIVATEPAY_ORIGIN}${x402}/status`

  // The Exchange uses its own test-mode readiness and MemoryStore.
  Object.assign(process.env, {
    AGENT_DOMAIN: new URL(PRIVATEPAY_ORIGIN).hostname,
    AGENT_EXCHANGE_TEST_MODE: 'true',
    AGENT_EXCHANGE_TABLE_PREFIX: 'memory',
    PRIVATEPAY_BALANCE_PREFLIGHT: 'true',
    SOLANA_TREASURY: recipient,
    PRIVATEPAY_X402_PAY_TO: recipient,
    PRIVATEPAY_CONFIDENTIAL_MINT: PRIVATEPAY_USDC,
    PRIVATEPAY_PAYMENT_INGRESS: ingress,
    PRIVATEPAY_PRIVACY_RAIL: 'magicblock-private-ephemeral-rollup',
    PRIVATEPAY_FACILITATOR_URL: providerOrigin,
    PRIVATEPAY_PROVIDER_URL: providerOrigin,
    PRIVATEPAY_FACILITATOR_API_KEY: fixtureBearer,
    PRIVATEPAY_MERCHANT_ID: recipient,
    PRIVATEPAY_PROVIDER_HANDLE: 'fixture@magicblock.invalid',
    PRIVATEPAY_RPC_URL: rpcOrigin,
  })
  for (const flag of [
    'ENABLED', 'MERCHANT_CHECKOUT_ENABLED', 'CONFORMANCE_VERIFIED', 'MAINNET_VERIFIED',
    'MERCHANT_ACCOUNTS_DELEGATED', 'PROVIDER_HANDLE_VERIFIED', 'TREASURY_SPLIT_VERIFIED',
    'PUBLIC_TRACE_VERIFIED', 'PROVIDER_METADATA_DISCLOSURE_VERIFIED', 'E2E_VERIFIED',
    'REQUIRE_ONCHAIN_SETTLEMENT_PROOF',
  ]) process.env[`PRIVATEPAY_${flag}`] = 'true'

  const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  const associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
  const memo = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
  const mint = new PublicKey(PRIVATEPAY_USDC)
  const ata = async address => (await PublicKey.findProgramAddress(
    [new PublicKey(address).toBytes(), token.toBytes(), mint.toBytes()], associated,
  ))[0]
  const data = Buffer.alloc(9)
  data[0] = 3
  data.writeBigUInt64LE(BigInt(amount), 1)
  const unsigned = new Transaction({ feePayer: buyer.publicKey, recentBlockhash: blockhash }).add(
    new TransactionInstruction({
      programId: token, data, keys: [
        { pubkey: await ata(payer), isSigner: false, isWritable: true },
        { pubkey: await ata(recipient), isSigner: false, isWritable: true },
        { pubkey: buyer.publicKey, isSigner: true, isWritable: false },
      ],
    }),
    new TransactionInstruction({ programId: memo, keys: [], data: Buffer.from(`payment:${paymentId}`) }),
  )
  const wire = async transaction => Buffer.from(await transaction.serialize({
    requireAllSignatures: false, verifySignatures: false,
  })).toString('base64')
  const accepted = {
    scheme: 'exact-magicblock', network: PRIVATEPAY_NETWORK, asset: PRIVATEPAY_USDC,
    amount, payTo: recipient, maxTimeoutSeconds: 60,
    extra: {
      paymentId, merchantId: recipient, payer, resource: PRIVATEPAY_RESOURCE, cluster: 'mainnet-private',
      settlement: 'ephemeral-rollup', validator: PRIVATEPAY_VALIDATOR, assetTransferMethod: 'delegated-spl',
      paymentFlow: 'upfront', transaction: await wire(unsigned), recentBlockhash: blockhash,
      lastValidBlockHeight: 123456, expiresAt: expiry,
    },
  }
  const resource = { url: PRIVATEPAY_RESOURCE, mimeType: 'application/json' }
  const providerCalls = []
  const rpcCalls = []
  const fixtureErrors = []
  let verifiedWire
  let settlements = 0
  globalThis.fetch = async (input, init) => {
    try {
      const url = new URL(input)
      if (url.origin === providerOrigin && url.pathname === '/v1/spl/balance') {
        assert.equal(init?.method ?? 'GET', 'GET')
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          address: payer, mint: PRIVATEPAY_USDC, cluster: 'mainnet-private',
        })
        providerCalls.push(url.pathname)
        return json({ delegation: { status: 'delegated', validator: PRIVATEPAY_VALIDATOR } })
      }
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      if (url.href === `${rpcOrigin}/`) {
        rpcCalls.push(body.method)
        const results = {
          getAccountInfo: { value: null },
          getSignaturesForAddress: [],
          getSignatureStatuses: { value: [{ slot: 123456, confirmationStatus: 'finalized', err: null }] },
        }
        assert.ok(Object.hasOwn(results, body.method), 'Unexpected fixture RPC method')
        if (body.method === 'getSignatureStatuses') assert.deepEqual(body.params[0], [settlementId])
        return json({ jsonrpc: '2.0', id: body.id, result: results[body.method] })
      }
      assert.equal(url.origin, providerOrigin, 'Unexpected Exchange outbound request')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('authorization'), `Bearer ${fixtureBearer}`)
      assert.equal(headers.get('x-merchant-id'), recipient)
      providerCalls.push(url.pathname)
      if (url.pathname === '/v1/payments') {
        assert.deepEqual([body.payer, body.amount, body.resource, body.cluster],
          [payer, amount, PRIVATEPAY_RESOURCE, 'mainnet-private'])
        return json({ id: paymentId, status: 'created', expiresAt: expiry }, 201)
      }
      if (url.pathname === `/v1/x402/payments/${paymentId}/pay`) {
        return json({}, 402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource, accepts: [accepted] }) })
      }
      assert.ok(['/v1/x402/verify', '/v1/x402/settle'].includes(url.pathname), 'Unexpected provider route')
      assert.equal(body.x402Version, 2)
      const proof = body.paymentPayload
      assert.deepEqual(proof.resource, resource)
      assert.equal(proof.payload.paymentId, paymentId)
      for (const requirements of [proof.accepted, body.paymentRequirements]) {
        assert.deepEqual([requirements.payTo, requirements.amount, requirements.asset, requirements.network],
          [recipient, amount, PRIVATEPAY_USDC, PRIVATEPAY_NETWORK])
      }
      const signed = await inspectPaymentTransaction(accepted, proof.payload.transaction)
      assert.ok(await signed.verifySignatures(true), 'Fixture transaction signature failed')
      if (url.pathname.endsWith('/verify')) {
        assert.ok(!verifiedWire || proof.payload.transaction === verifiedWire, 'Verify changed the fixture proof')
        verifiedWire = proof.payload.transaction
        return json({ isValid: true })
      }
      assert.ok(verifiedWire && proof.payload.transaction === verifiedWire, 'Settle changed the verified proof')
      assert.equal(++settlements, 1, 'Provider received more than one settlement')
      return json({ success: true, transaction: settlementId, validator: PRIVATEPAY_VALIDATOR })
    } catch (error) {
      fixtureErrors.push(error)
      throw error
    }
  }

  const { handler } = await import(pathToFileURL(join(exchangeRoot, 'src/handler.mjs')).href)
  const allowed = new Set([
    'GET /api/privatepay/route-audit', `POST ${x402}/requirements`, `POST ${x402}`, `POST ${x402}/verify`,
    `POST ${x402}/settle`, `GET ${x402}/status`,
  ])
  let signedRetry
  let verifyBody
  let receiptResponse
  const exchangeFetch = async (input, init = {}) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    assert.equal(url.origin, PRIVATEPAY_ORIGIN)
    assert.ok(allowed.has(`${method} ${url.pathname}`), 'Unexpected local Exchange route')
    const headers = Object.fromEntries(new Headers(init.headers))
    const response = await handler({
      version: '2.0', rawPath: url.pathname, rawQueryString: url.search.slice(1),
      headers, body: init.body, queryStringParameters: Object.fromEntries(url.searchParams),
      requestContext: { http: { method, path: url.pathname, sourceIp: '127.0.0.1' } },
    })
    if (fixtureErrors.length) throw fixtureErrors[0]
    if (url.pathname === `${x402}/verify`) verifyBody = JSON.parse(init.body)
    if (url.pathname === x402 && headers['payment-signature']) {
      signedRetry = init
      if (response.statusCode === 200) receiptResponse = response
    }
    return new Response(response.body, { status: response.statusCode, headers: response.headers })
  }

  const storage = new Map()
  const recovery = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  }
  const owner = { accountScope: 'local:fixture', walletId: 'local:fixture', payer }
  const client = createPrivatePayClient(exchangeFetch)
  const session = createPrivatePaySession({
    owner, client, storage: recovery, isCurrent: () => true,
    nonce: () => '00000000-0000-4000-8000-000000000001',
  })
  const expectStage = expected => {
    const state = session.getSnapshot()
    assert.equal(state.stage, expected, `${expected}: ${state.error || fixtureErrors[0]?.message || state.stage}`)
    assert.equal(state.error, '')
    return state
  }
  const intent = { resource: PRIVATEPAY_RESOURCE, providerId, amount, recipient }
  const quote = await client.quote(owner, intent, new AbortController().signal)
  assert.equal(session.getSnapshot().stage, 'idle')
  assert.equal(settlements, 0)
  assert.equal(providerCalls.length, 0, 'A read-only service quote must not create a merchant checkout')
  await session.requestQuote(intent, quote)
  const { requestId } = expectStage('review').attempt
  assert.equal(quote.requestId, requestId)
  assert.match(requestId, /^pp_[a-f0-9]{32}$/)
  let signingCalls = 0
  await session.signAndVerify(async prepared => {
    signingCalls += 1
    assert.deepEqual(prepared.requiredSigners, [payer])
    const transaction = await inspectPaymentTransaction(accepted, prepared.transactionBase64)
    await transaction.partialSign(buyer)
    return wire(transaction)
  })
  expectStage('verified')
  assert.equal(settlements, 0)

  // Exercise standalone settle-route validation without a second payment.
  const mismatched = structuredClone(verifyBody)
  mismatched.paymentRequirements.amount = '1000001'
  const rejected = await exchangeFetch(`${PRIVATEPAY_ORIGIN}${x402}/settle`, {
    method: 'POST', body: JSON.stringify(mismatched),
  })
  assert.equal(rejected.status, 400)
  assert.equal(settlements, 0)
  await session.submit()
  const expectedReceipt = `privatepay:${createHash('sha256').update(JSON.stringify({
    request_id: requestId, settlement: settlementId,
  })).digest('hex').slice(0, 32)}`
  assert.equal(expectStage('paid').reference, expectedReceipt)
  assert.equal(expectStage('paid').receiptVerified, false)
  const responseHeader = new Headers(receiptResponse.headers).get('PAYMENT-RESPONSE')
  const receipt = JSON.parse(receiptResponse.body).payment_response
  assert.deepEqual(fromB64(responseHeader), receipt)
  assert.equal(receipt.transaction, expectedReceipt)
  assert.equal(receipt.network, PRIVATEPAY_NETWORK)
  assert.equal(receipt.extensions.request_id, requestId)
  assert.ok(!JSON.stringify(receipt).includes(settlementId), 'Receipt must redact the provider identifier')
  const replay = await exchangeFetch(`${PRIVATEPAY_ORIGIN}${x402}`, signedRetry)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).payment_response.transaction, expectedReceipt)
  assert.equal(signingCalls, 1)
  assert.equal(settlements, 1)
  assert.deepEqual(providerCalls, [
    '/v1/spl/balance', '/v1/payments', `/v1/x402/payments/${paymentId}/pay`,
    '/v1/x402/verify', '/v1/x402/verify', '/v1/x402/settle',
  ])
  assert.deepEqual(rpcCalls, ['getAccountInfo', 'getSignaturesForAddress', 'getSignatureStatuses'])
  assert.ok([...storage.values()].every(value => !value.includes(verifiedWire)), 'Wallet persisted the signed proof')

  const statusQuery = `${statusUrl}?payment_id=${paymentId}&request_id=${requestId}`
  const unauthenticated = await exchangeFetch(statusQuery)
  let receiptRead = 'settlement response and idempotent replay; independent status route unavailable'
  if (unauthenticated.status !== 404) {
    assert.equal(unauthenticated.status, 401)
    const issuedAt = Math.floor(Date.now() / 1000)
    // Ed25519 PKCS#8 wrapping of the public fixture seed. No key file is read.
    const fixtureKey = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), buyerSeed]),
      type: 'pkcs8', format: 'der',
    })
    const forged = await exchangeFetch(statusQuery, {
      headers: { authorization: `PrivatePAY-Status ${payer}.${issuedAt}.${Buffer.alloc(64).toString('base64')}` },
    })
    assert.equal(forged.status, 401)
    const reader = createPrivatePayStatusReader(statusUrl, async proof =>
      sign(null, privatePayStatusMessage(proof), fixtureKey), exchangeFetch)
    const recovered = createPrivatePaySession({
      owner, client: createPrivatePayClient(exchangeFetch, reader), storage: recovery, isCurrent: () => true,
    })
    assert.equal(recovered.getSnapshot().stage, 'pending')
    await recovered.readStatus()
    assert.equal(recovered.getSnapshot().error, '')
    assert.equal(recovered.getSnapshot().stage, 'paid')
    assert.equal(recovered.getSnapshot().reference, expectedReceipt)
    assert.equal(recovered.getSnapshot().receiptVerified, true)
    recovered.dispose()
    receiptRead = 'settlement response, idempotent replay, and authenticated status'
  }
  assert.equal(settlements, 1)
  session.dispose()
  console.log(JSON.stringify({
    result: 'PASS_LOCAL_FIXTURE', payer, recipient, amount_base_units: amount, asset: PRIVATEPAY_USDC,
    request_id: requestId, payment_id: paymentId, receipt: expectedReceipt, receipt_read: receiptRead,
    provider_settlements: settlements, fixture_only: ['wallet keys', 'MagicBlock', 'Solana RPC', 'Exchange storage and readiness'],
    network_access: 'denied',
  }, null, 2))
}

try {
  if (process.argv[2] === '--isolated-fixture') await simulate()
  else if (process.argv.length === 2) launchIsolated()
  else throw new Error('Usage: [PRIVATEPAY_EXCHANGE_SOURCE=/path/to/checkout] node scripts/simulate-privatepay.mjs')
} catch (error) {
  console.error(`FAIL_LOCAL_FIXTURE ${error.message}`)
  process.exitCode = 1
}
