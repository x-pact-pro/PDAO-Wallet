'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createDynamoBillingStore } = require('./dynamo-store.cjs')
const { createLocalHarness } = require('./local-harness.cjs')
const { digest } = require('./contract.cjs')

// Default suite needs Node only, just like the wallet's handler fixtures.
// Optional real-SDK run uses the already installed voice backend dependency.
const commands = process.env.PDAO_BILLING_REAL_SDK === '1' ? require('@aws-sdk/client-dynamodb') : {
  GetItemCommand: class GetItemCommand { constructor(input) { this.input = input } },
  TransactWriteItemsCommand: class TransactWriteItemsCommand { constructor(input) { this.input = input } },
}
// A local executable model of Dynamo's conditional transaction semantics.
// Never constructs a network client or reads credentials.
class TransactionFixture {
  constructor(rows = new Map()) { this.rows = rows; this.calls = []; this.loseNext = false }
  async send(command) {
    const input = command.input
    this.calls.push({ name: command.constructor.name, input: structuredClone(input) })
    assert.equal(input.TableName || input.TransactItems[0].Put.TableName, 'local-billing')
    if (command.constructor.name === 'GetItemCommand') {
      assert.equal(input.ConsistentRead, true)
      return { Item: structuredClone(this.rows.get(input.Key.pk.S)) }
    }
    assert.equal(command.constructor.name, 'TransactWriteItemsCommand')
    assert.match(input.ClientRequestToken, /^[a-f0-9]{36}$/)
    for (const { Put: put } of input.TransactItems) {
      const existing = this.rows.get(put.Item.pk.S)
      assert.match(put.Item.pk.S, /^BILLING_SIM_V1#/)
      assert.equal(put.Item.expiresAt, undefined, 'idempotency markers must not be deleted by TTL')
      const valid = put.ConditionExpression === 'attribute_not_exists(#pk)' ? !existing :
        existing?.revision.N === put.ExpressionAttributeValues[':expected'].N
      if (!valid) throw Object.assign(Error('conditional failure'), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      })
    }
    for (const { Put: put } of input.TransactItems) this.rows.set(put.Item.pk.S, structuredClone(put.Item))
    if (this.loseNext) { this.loseNext = false; throw Error('response lost after commit') }
    return {}
  }
}
const key = 'ACCOUNT#' + 'a'.repeat(64)
function fixture(client = new TransactionFixture()) {
  return { client, store: createDynamoBillingStore({ client, table: 'local-billing', commands }) }
}

test('Dynamo uses strong reads, conditional revisions and atomic multi-item writes', async () => {
  const { client, store } = fixture()
  assert.equal(await store.get(key), null)
  await store.transact([{ key, version: null, value: { count: 1 } }])
  assert.deepEqual(await store.get(key), { version: 1, value: { count: 1 } })
  await assert.rejects(store.transact([{ key, version: null, value: { count: 2 } }]), { code: 'billing_conflict' })
  const second = 'USAGE#' + 'b'.repeat(64)
  await assert.rejects(store.transact([
    { key: second, version: null, value: { used: true } },
    { key, version: 99, value: { count: 99 } },
  ]), { code: 'billing_conflict' })
  assert.equal(await store.get(second), null)
  assert.equal((await store.get(key)).value.count, 1)
  assert.ok(client.calls.some(call => call.name === 'TransactWriteItemsCommand' && call.input.TransactItems.length === 2))
})
test('real service contract works through SDK commands across adapter restart and lost response', async () => {
  const { client, store } = fixture()
  const h = createLocalHarness({ store })
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.bundle', requestId: 'dynamo-order' })
  await h.simulateSettlement(order.orderId)
  client.loseNext = true
  await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), {
    code: 'billing_outcome_unknown_retry_same_id',
  })
  const next = createLocalHarness({ store: createDynamoBillingStore({ client: new TransactionFixture(client.rows), table: 'local-billing', commands }) })
  const grant = await next.service.reconcileOrder(next.principal, { orderId: order.orderId })
  const request = { environment: 'simulation', grantId: grant.grantId, usageId: 'dynamo-usage',
    feature: 'ask.text', units: 1, requestHash: digest('synthetic question') }
  const results = await Promise.all(Array.from({ length: 8 }, () => next.service.consume(next.principal, request)))
  assert.equal(results.filter(result => !result.replayed).length, 1)
  assert.equal((await next.service.getStatus(next.principal)).access[0].remainingUnits['ask.text'].units, 9)
})
test('a failed grant transaction cannot leave an order, receipt or balance partly committed', async () => {
  const { client, store } = fixture()
  const h = createLocalHarness({ store })
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'abort' })
  await h.simulateSettlement(order.orderId)
  const send = client.send.bind(client)
  client.send = async command => {
    if (command.constructor.name === 'TransactWriteItemsCommand')
      throw Object.assign(Error('unavailable'), { name: 'ProvisionedThroughputExceededException' })
    return send(command)
  }
  await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), {
    code: 'billing_outcome_unknown_retry_same_id',
  })
  assert.deepEqual((await h.service.getStatus(h.principal)).access, [])
  assert.equal((await h.service.getOrder(h.principal, { orderId: order.orderId })).status, 'awaiting_simulation')
  assert.equal([...client.rows.keys()].some(value => value.includes('#RECEIPT#')), false)
})
test('invalid table, key, duplicate transaction keys and corrupt records fail closed', async () => {
  assert.throws(() => createDynamoBillingStore({ table: 'abc' }))
  const { client, store } = fixture()
  await assert.rejects(store.get('ACCOUNT#user-supplied-email'))
  await assert.rejects(store.transact([{ key, version: null, value: {} }, { key, version: null, value: {} }]))
  await assert.rejects(store.transact([{ key, version: 0, value: {} }]))
  client.rows.set('BILLING_SIM_V1#' + key, { revision: { N: '1' }, document: { S: 'not JSON' } })
  await assert.rejects(store.get(key), { code: 'billing_corrupt_record' })
})
