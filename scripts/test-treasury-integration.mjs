import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Connection, Keypair, PublicKey } from '@solana/web3.js'
import bs58 from 'bs58'
import { createTreasuryExecutor } from './lib/treasury-executor.mjs'
import { createOwnerJournal, signWithOwnerFile } from './treasury-convert.mjs'
import { decodeJupiterTransaction, SOL_MINT, USDC_MINT, CLASSIC_TOKEN_PROGRAM } from '../src/lib/jupiterOrder.ts'
import { TOKEN_2022_PROGRAM } from '../src/lib/swapMint.ts'
import { pumpVolumeAccount } from '../src/lib/jupiterTransit.ts'
import { MemoryStore } from '../services/agent-exchange/src/storage.mjs'
import { source, config as sourceConfig } from '../services/agent-exchange/test/fixtures/treasury-source.mjs'
import { reserveTreasuryConversion } from '../services/agent-exchange/src/treasury-conversion.mjs'
import { prepareTreasuryExecution, recordSignedTreasuryExecution, finalizeTreasuryExecution } from '../services/agent-exchange/src/treasury-execution.mjs'
import { readTreasuryFunding } from '../services/agent-exchange/src/treasury-funding.mjs'

// Offline integration, NOT a funded Mainnet receipt. The captured unsigned
// route and RPC fixture are re-addressed to a PUBLIC test seed. Core inspection,
// source accounting, funding calculation, backend state transitions, signature
// validation, disk journal and receipt verification are the real implementations.
// Incoming-payment verification and chain observations are fixture boundaries;
// production HTTP authentication/RPC configuration have separate handler tests.
const capture = JSON.parse(readFileSync(new URL('./fixtures/jupiter-pdao-empty-volume.json', import.meta.url)))
const seed = new Uint8Array(32).fill(29)
const owner = (await Keypair.fromSeed(seed)).publicKey.toBase58()
const clock = Date.parse(capture.observedAt)
const json = value => JSON.parse(JSON.stringify(value))

async function routeFixture() {
  const data = structuredClone(capture), originalOwner = data.order.taker
  const ata = async (wallet, mint, program) => (await PublicKey.findProgramAddress([
    new PublicKey(wallet).toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes(),
  ], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')))[0].toBase58()
  const addresses = new Map([[originalOwner, owner],
    [await pumpVolumeAccount(new PublicKey(originalOwner)), await pumpVolumeAccount(new PublicKey(owner))]])
  for (const [mint, program] of [[SOL_MINT, CLASSIC_TOKEN_PROGRAM], [USDC_MINT, CLASSIC_TOKEN_PROGRAM],
    [data.order.outputMint, TOKEN_2022_PROGRAM]]) addresses.set(await ata(originalOwner, mint, program), await ata(owner, mint, program))
  const bytes = [...addresses].map(([from, to]) => [Buffer.from(bs58.decode(from)), Buffer.from(bs58.decode(to))])
  const replaceBytes = value => {
    const original = Buffer.from(value), result = Buffer.from(value)
    for (const [from, to] of bytes) {
      for (let offset = original.indexOf(from); offset >= 0; offset = original.indexOf(from, offset + from.length)) to.copy(result, offset)
    }
    return result
  }
  const remap = value => {
    if (typeof value === 'string') return addresses.get(value) ?? value
    if (Array.isArray(value)) return value.map(remap)
    if (!value || typeof value !== 'object') return value
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item)]))
    if (Array.isArray(value.data) && value.data[1] === 'base64')
      result.data = [replaceBytes(Buffer.from(value.data[0], 'base64')).toString('base64'), 'base64']
    if (typeof value.data === 'string' && Array.isArray(value.accounts)) result.data = bs58.encode(replaceBytes(bs58.decode(value.data)))
    return result
  }
  const order = remap(data.order), transaction = decodeJupiterTransaction(order.transaction)
  transaction.message.staticAccountKeys = transaction.message.staticAccountKeys.map(key => new PublicKey(addresses.get(key.toBase58()) ?? key))
  order.transaction = Buffer.from(transaction.serialize()).toString('base64')
  const rows = data.rpc.map(row => ({ method: row.method, params: remap(row.params), result: remap(JSON.parse(row.response).result) }))
  const simulation = rows.find(row => row.method === 'simulateTransaction').result
  return { order, rows, simulation }
}

async function fixture(t) {
  const route = await routeFixture(), storage = new MemoryStore(), config = { ...sourceConfig, treasury: owner }
  const entry = await source(storage, 1, { asset: 'SOL', gross: route.order.inAmount })
  for (const [collection, items] of storage.maps) for (const [id, item] of items)
    await storage.put(collection, id, JSON.parse(JSON.stringify(item).replaceAll(sourceConfig.treasury, owner)))
  const state = { phase: [], now: clock, height: 1, finalized: false, submitLosesResponse: false,
    sourceValid: true, sourceSlot: route.simulation.context.slot - 1, simulations: 0, fundingReads: 0,
    balance: '100000000', confirmation: null, alterSecondSimulation: false, alterReceipt: () => {},
    afterConfirm: async () => {}, afterPrepare: async () => {} }
  const verifyPayment = async (actualConfig, payment, quote) => {
    state.phase.push('source-receipt')
    assert.equal(actualConfig.treasury, owner)
    assert.equal(payment.signature, entry.signature)
    assert.equal(quote.recipient, owner)
    assert.equal(quote.amountAtomic, route.order.inAmount)
    return { ok: state.sourceValid, slot: state.sourceSlot }
  }
  const now = () => state.now
  const { batch } = await reserveTreasuryConversion({ storage, config, verifyPayment, now,
    body: { idempotencyKey: 'offline_owner_integration_0001', sourceIds: [entry.record.id] } })
  const directory = await mkdtemp(join(tmpdir(), 'pdao-treasury-integration-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keyPath = join(directory, 'PUBLIC-TEST-SEED.json')
  await writeFile(keyPath, JSON.stringify([...seed]), { mode: 0o600 })
  const journal = await createOwnerJournal(join(directory, 'journal'))
  const connection = new Connection('https://offline-fixture.invalid', { disableRetryOnRateLimit: true, fetch: async (_url, options) => {
    const request = JSON.parse(options.body)
    const row = route.rows.find(row => row.method === request.method &&
      (request.method === 'simulateTransaction' || row.params[0] === request.params[0]) &&
      (request.method !== 'getTokenAccountsByOwner' || row.params[1].programId === request.params[1].programId))
    if (request.method === 'getBlockHeight') return Response.json({ jsonrpc: '2.0', id: request.id, result: state.height })
    assert(row, `Unspecified RPC operation: ${request.method}`)
    const result = json(row.result)
    if (request.method === 'simulateTransaction') {
      state.phase.push('simulation'); state.simulations++
      assert.equal(request.params[0], route.order.transaction)
      assert.notEqual(request.params[1].sigVerify, true)
      assert.equal(request.params[1].replaceRecentBlockhash, undefined)
      if (state.alterSecondSimulation && state.simulations === 2) result.value.postBalances[0]--
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  } })
  const backendRpc = async (_config, method, params) => {
    state.phase.push('receipt')
    assert.equal(method, 'getTransaction')
    assert.deepEqual(params[1], { commitment: 'finalized', encoding: 'base64', maxSupportedTransactionVersion: 0 })
    const current = await storage.get('Registry', batch.id)
    assert.equal(params[0], current.executionRecord.signature)
    if (!state.finalized) return { result: null }
    const meta = json(route.simulation.value)
    const result = { slot: route.simulation.context.slot, transaction: [current.executionRecord.signedTransactionBase64, 'base64'], meta }
    state.alterReceipt(result)
    return { result }
  }
  const api = async (id, action, body) => {
    state.phase.push(action ?? 'read')
    const args = { storage, config, verifyPayment, id, body: body === undefined ? undefined : json(body), now }
    let result
    if (!action) result = { batch: await storage.get('Registry', id) }
    else if (action === 'prepare') { result = await prepareTreasuryExecution(args); await state.afterPrepare() }
    else if (action === 'signed') result = await recordSignedTreasuryExecution(args)
    else if (action === 'finalize') result = await finalizeTreasuryExecution({ ...args, rpc: backendRpc })
    else if (action === 'funding') result = await readTreasuryFunding({ ...args, balances: async (_config, options) => {
      state.fundingReads++
      assert.equal(options.minContextSlot, state.sourceSlot)
      return { owner, usdcMint: config.usdcMint, balanceContext: { commitment: 'finalized', slot: route.simulation.context.slot },
        solLamportsBaseUnits: state.balance, usdcBalanceBaseUnits: '0', usdcStatus: 'ATA_NOT_INITIALIZED' }
    } })
    else assert.fail(`Unknown backend operation ${action}`)
    return json(result)
  }
  const dependencies = { treasury: owner, outputMint: config.pdaoMint, api, connection, now,
    order: async request => {
      state.phase.push('order')
      assert.equal(request.taker, owner); assert.equal(request.amount, batch.inputAmountBaseUnits)
      return json(route.order)
    },
    load: journal.load,
    save: async (id, record) => { await journal.save(id, record); state.phase.push('saved') },
    sign: async (wire, wallet) => { state.phase.push('key'); return signWithOwnerFile(keyPath, wire, wallet) },
    confirm: async shown => { state.phase.push('confirm'); state.confirmation = shown; await state.afterConfirm(); return true },
    submit: async body => {
      state.phase.push('submit')
      const local = await journal.load(batch.id), remote = await storage.get('Registry', batch.id)
      assert.equal(remote.state, 'signed')
      assert.equal(body.signedTransaction, local.signedTransactionBase64)
      assert.equal(body.signedTransaction, remote.executionRecord.signedTransactionBase64)
      assert.equal(body.requestId, remote.executionRecord.requestId)
      assert.equal(remote.signingAuthorized, false)
      if (state.submitLosesResponse) throw Error('Offline fixture: lost provider response')
      state.finalized = true
      return { status: 'Success' }
    } }
  state.phase.length = 0
  return { state, route, storage, batch, journal, dependencies, executor: () => createTreasuryExecutor(dependencies) }
}

test('Core review, owner file signature, durable journals and backend finalized receipt integrate', async t => {
  const f = await fixture(t), result = await f.executor().execute(f.batch.id, 100)
  assert.equal(result.batch.state, 'finalized')
  assert.equal(result.batch.receipt.successful, true)
  assert.equal(result.batch.receipt.inputAmountBaseUnits, f.route.order.inAmount)
  assert.equal(result.batch.receipt.outputMint, sourceConfig.pdaoMint)
  assert(BigInt(result.batch.receipt.outputAmountBaseUnits) >= BigInt(f.state.confirmation.minimumOutputBaseUnits))
  assert.equal(result.batch.receipt.messageHash, f.state.confirmation.messageHash)
  assert.equal(f.state.simulations, 2); assert.equal(f.state.fundingReads, 2)
  for (const [a, b] of [['confirm', 'prepare'], ['prepare', 'key'], ['key', 'saved'], ['saved', 'signed'], ['signed', 'submit']])
    assert(f.state.phase.indexOf(a) < f.state.phase.indexOf(b), `${a} precedes ${b}`)
  const original = await f.journal.load(f.batch.id)
  f.state.phase.length = 0
  assert.equal((await f.executor().resume(f.batch.id)).batch.receipt.signature, original.signature)
  assert(!f.state.phase.some(phase => ['order', 'key', 'submit'].includes(phase)))
})

test('cancellation after real route inspection leaves the reservation unsigned', async t => {
  const f = await fixture(t)
  f.dependencies.confirm = async () => false
  assert.equal((await f.executor().execute(f.batch.id, 100)).cancelled, true)
  assert.equal((await f.storage.get('Registry', f.batch.id)).state, 'reserved')
  assert.equal(await f.journal.load(f.batch.id), null)
  assert(!f.state.phase.some(phase => ['key', 'prepare', 'submit'].includes(phase)))
})

test('an additional unsigned reservation does not deadlock the owner execution path', async t => {
  const f = await fixture(t)
  const other = { ...f.batch, id: `treasury_conversion_${'d'.repeat(64)}` }
  await f.storage.put('Registry', other.id, other)
  assert.equal((await f.executor().execute(f.batch.id, 100)).batch.state, 'finalized')
  assert.equal(f.state.fundingReads, 2)
  assert.equal(f.state.confirmation.funding.retained.SOL.otherConversionsBaseUnits, other.inputAmountBaseUnits)
  assert.deepEqual(await f.storage.get('Registry', other.id), other)
})

test('lost provider response and process restart preserve the same signed bytes', async t => {
  const f = await fixture(t); f.state.submitLosesResponse = true
  assert.equal((await f.executor().execute(f.batch.id, 100)).pending, true)
  const original = await f.journal.load(f.batch.id)
  f.state.phase.length = 0; f.state.finalized = true
  assert.equal((await f.executor().resume(f.batch.id)).batch.receipt.signature, original.signature)
  assert.deepEqual(await f.journal.load(f.batch.id), original)
  assert(!f.state.phase.some(phase => ['order', 'key', 'submit'].includes(phase)))
})

test('a changed second simulation or depleted funding prevents key access after preparation', async t => {
  for (const mode of ['simulation', 'funding', 'source']) {
    const f = await fixture(t)
    if (mode === 'simulation') f.state.alterSecondSimulation = true
    if (mode === 'funding') f.state.afterPrepare = async () => { f.state.balance = '0' }
    if (mode === 'source') f.state.afterConfirm = async () => { f.state.sourceValid = false }
    await assert.rejects(f.executor().execute(f.batch.id, 100))
    assert.equal(await f.journal.load(f.batch.id), null)
    assert(!f.state.phase.some(phase => ['key', 'signed', 'submit'].includes(phase)), mode)
  }
})

test('a malformed finalized receipt cannot complete a real reviewed and signed batch', async t => {
  for (const mode of ['amount', 'slot', 'wire']) {
    const f = await fixture(t)
    f.state.alterReceipt = receipt => {
      if (mode === 'slot') receipt.slot = f.state.sourceSlot - 1
      if (mode === 'wire') receipt.transaction[0] = f.route.order.transaction
      if (mode === 'amount') receipt.meta.postTokenBalances.find(row => row.owner === owner && row.mint === sourceConfig.pdaoMint).uiTokenAmount.amount = '0'
    }
    await assert.rejects(f.executor().execute(f.batch.id, 100), { code: 'TREASURY_RECEIPT_INVALID' })
    assert.equal((await f.storage.get('Registry', f.batch.id)).state, 'signed')
    const original = await f.journal.load(f.batch.id)
    f.state.alterReceipt = () => {}; f.state.phase.length = 0
    assert.equal((await f.executor().resume(f.batch.id)).batch.receipt.signature, original.signature)
    assert(!f.state.phase.some(phase => ['order', 'key', 'submit'].includes(phase)))
  }
})
