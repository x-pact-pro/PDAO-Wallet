import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Connection, PublicKey } from '@solana/web3.js'
import bs58 from 'bs58'
import { decodeJupiterTransaction, jupiterMessageHash, readJupiterIntent, readJupiterSwapMint } from '../src/lib/jupiterOrder.ts'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'
import { CLOSE_PUMP_VOLUME, PUMP_AMM, pumpVolumeAccount } from '../src/lib/jupiterTransit.ts'

// Recorded public RPC reads and an unsigned official Jupiter order. No network,
// wallet key, broadcast or claim of funded Mainnet execution in these tests.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/jupiter-pdao-empty-volume.json', import.meta.url)))
const volume = await pumpVolumeAccount(new PublicKey(fixture.order.taker))
async function replay(change = () => {}) {
  const data = structuredClone(fixture)
  const rows = data.rpc.map(row => ({ ...row, result: JSON.parse(row.response).result }))
  const account = rows.find(r => r.method === 'getAccountInfo' && r.params[0] === volume).result.value
  const simulation = rows.find(r => r.method === 'simulateTransaction').result.value
  const route = simulation.innerInstructions.find(g => g.instructions.some(i => i.data === CLOSE_PUMP_VOLUME)).instructions
  const closeIndex = route.findIndex(i => i.data === CLOSE_PUMP_VOLUME)
  change({ account, simulation, route, closeIndex, data, rows })
  const connection = new Connection('https://fixture.invalid', { disableRetryOnRateLimit: true, fetch: async (_url, options) => {
    const request = JSON.parse(options.body)
    const row = rows.find(r => r.method === request.method && (request.method === 'simulateTransaction' || r.params[0] === request.params[0]) &&
      (request.method !== 'getTokenAccountsByOwner' || r.params[1].programId === request.params[1].programId))
    assert(row, `Unexpected RPC operation: ${request.method}`)
    if (request.method === 'simulateTransaction') {
      assert.notEqual(request.params[1].sigVerify, true) // SDK omits the false default on the wire.
      assert.equal(request.params[1].replaceRecentBlockhash, undefined)
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: row.result }), { status: 200 })
  } })
  const outputToken = await readJupiterSwapMint(connection, data.order.outputMint)
  const intent = readJupiterIntent(data.order, { payer: data.order.taker, inputMint: data.order.inputMint,
    outputMint: data.order.outputMint, inputAmount: BigInt(data.order.inAmount), slippageBps: 100, outputToken }, Date.parse(data.observedAt))
  const transaction = decodeJupiterTransaction(intent.transactionBase64)
  return { connection, intent, transaction, allowEmptyPumpVolumeClose: true }
}
const changeBytes = (account, change) => {
  const b = Buffer.from(account.data[0], 'base64'); change(b); account.data[0] = b.toString('base64')
}
test('the captured SOL/PDAO simulation returns exactly the empty accumulator balance', async () => {
  const params = await replay(), result = await inspectJupiterSwap(params)
  assert.equal(result.messageHash, await jupiterMessageHash(params.transaction))
  assert.equal(result.reclaimedAccountRent, 682375n)
  assert.equal(params.transaction.signatures[0].some(Boolean), false)
  await assert.rejects(inspectJupiterSwap({ ...params, allowEmptyPumpVolumeClose: false }), /closes an existing/)
})

for (const [name, change] of [
  ['wrong owner', x => { x.account.owner = PublicKey.default.toBase58() }],
  ['executable account', x => { x.account.executable = true }],
  ['wrong user', x => changeBytes(x.account, b => { b[8] ^= 1 })],
  ['wrong discriminator', x => changeBytes(x.account, b => { b[0] ^= 1 })],
  ['unknown account layout', x => { x.account.data[0] = Buffer.alloc(138).toString('base64') }],
  ['changed account balance', x => { x.account.lamports++ }],
  ['extra wallet debit of one lamport', x => { x.simulation.postBalances[0]-- }],
  ['extra refund of one lamport', x => { x.simulation.postBalances[0]++ }],
  ['different close recipient', x => { x.route[x.closeIndex].accounts[0] = PublicKey.default.toBase58() }],
  ['different volume account', x => { x.route[x.closeIndex].accounts[1] = PublicKey.default.toBase58() }],
  ['nested close', x => { x.route[x.closeIndex].stackHeight = 3 }],
  ['duplicate close', x => { x.route.push(structuredClone(x.route[x.closeIndex])) }],
  ['missing closure event', x => { x.route.splice(x.closeIndex + 1, 1) }],
  ['wrong event program', x => { x.route[x.closeIndex + 1].programId = PublicKey.default.toBase58() }],
  ['wrong event authority', x => { x.route[x.closeIndex + 1].accounts[0] = PublicKey.default.toBase58() }],
  ['wrong event stack', x => { x.route[x.closeIndex + 1].stackHeight = 2 }],
  ['truncated event', x => { x.route[x.closeIndex + 1].data = bs58.encode(new Uint8Array(87)) }],
  ['failed simulation', x => { x.simulation.err = 'InsufficientFundsForFee' }],
]) test(`empty volume closure rejects ${name}`, async () => {
  await assert.rejects(inspectJupiterSwap(await replay(change)))
})

test('every nonzero reward, cashback or reserved state byte blocks closure', async () => {
  for (let offset = 40; offset < 137; offset++) {
    await assert.rejects(inspectJupiterSwap(await replay(x => changeBytes(x.account, b => { b[offset] = 1 }))),
      /cannot safely retire/, `account offset ${offset}`)
  }
})
test('event identity and all close-time counters are independently bound', async () => {
  for (const offset of [0, 8, 16, 47, 56, 64, 72, 80, 87]) {
    await assert.rejects(inspectJupiterSwap(await replay(x => {
      const event = x.route[x.closeIndex + 1], b = bs58.decode(event.data); b[offset] ^= 1; event.data = bs58.encode(b)
    })), /prove an empty volume/, `event offset ${offset}`)
  }
})
for (const program of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
  test(`separate ${program} cashback accounts must have zero balances`, async () => {
    const change = amount => x => {
      const data = Buffer.alloc(165); Buffer.from(new PublicKey(volume).toBytes()).copy(data, 32);
      data.writeBigUInt64LE(amount, 64); data[108] = 1;
      const row = x.rows.find(r => r.method === 'getTokenAccountsByOwner' && r.params[1].programId === program);
      row.result.value = [{ pubkey: PublicKey.default.toBase58(), account: { owner: program, lamports: 2039280,
        executable: false, rentEpoch: 0, data: [data.toString('base64'), 'base64'], space: 165 } }];
    }
    await inspectJupiterSwap(await replay(change(0n)))
    await assert.rejects(inspectJupiterSwap(await replay(change(1n))), /cashback balances/)
  })
}
test('missing token-account RPC capability stops retirement', async () => {
  const params = await replay(); params.connection.getTokenAccountsByOwner = undefined;
  await assert.rejects(inspectJupiterSwap(params), /cashback account evidence/)
})
test('the recorded close belongs to the canonical Pump AMM and funded public account', async () => {
  assert.equal(fixture.submitted, false)
  assert.equal(fixture.unsigned, true)
  const params = await replay(x => {
    assert.equal(x.route[x.closeIndex].programId, PUMP_AMM)
    assert.equal(x.route[x.closeIndex].accounts[1], volume)
    const keys = [...decodeJupiterTransaction(x.data.order.transaction).message.staticAccountKeys.map(k => k.toBase58()),
      ...x.simulation.loadedAddresses.writable, ...x.simulation.loadedAddresses.readonly]
    const index = keys.indexOf(volume)
    assert(index >= 0)
    assert.equal(x.simulation.preBalances[index], x.account.lamports)
    assert.equal(x.simulation.postBalances[index], 0)
    x.simulation.postBalances[index] = 1
  })
  await assert.rejects(inspectJupiterSwap(params), /cannot safely retire/)
})
