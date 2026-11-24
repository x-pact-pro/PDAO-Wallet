'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { createLoopbackBilling, origin, prefix } = require('./loopback.cjs')
const { MemoryBillingStore } = require('./local-harness.cjs')

async function fixture(store) {
  let now = Date.UTC(2026, 10, 22)
  const { dispatch } = createLoopbackBilling({ clock: () => now, store })
  const login = async account => `Bearer ${(await dispatch('session', { account })).token}`
  return { dispatch, a: await login('A'), b: await login('B'), advance: ms => { now += ms }, login }
}
const checkout = (offerId, requestId = offerId) => ({ offerId, version: '1', requestId })
const consume = (grantId, feature = 'ask.text', usageId = 'usage-1') => ({ grantId, feature, usageId })

test('four server-priced checkouts replay once and each consumes only its included assistant unit', async () => {
  const { dispatch, a } = await fixture()
  const terms = [['sim.bundle', '1000000', 3600, 'bots.text', 10], ['sim.individual', '500000', 3600, 'ask.text', 5],
    ['sim.use', '10000', 3600, 'ask.text', 1], ['sim.trial', '0', 180, 'ask.text', 2]]
  for (const [id, amount, seconds, feature, units] of terms) {
    const [first, replay] = await Promise.all([1, 2].map(() => dispatch('checkout', checkout(id), a)))
    const offer = first.offers.find(o => o.id === id)
    assert.deepEqual([offer.price.amountBaseUnits, offer.periodSeconds, offer.features.find(f => f.feature === feature).units], [amount, seconds, units])
    assert.equal(replay.access.filter(g => g.offerId === id).length, 1)
    const grant = first.access.find(g => g.offerId === id)
    const result = await Promise.all([1, 2].map(() => dispatch('consume', consume(grant.grantId, feature, String(id)), a)))
    for (const r of result) {
      assert.equal(r.paidAccess, false)
      assert.equal(r.access.find(g => g.grantId === grant.grantId).remainingUnits[feature].units, units - 1)
    }
  }
})

test('fixture account sessions isolate grants, consume and same operation IDs and expire independently of ledger', async () => {
  const { dispatch, a, b, advance, login } = await fixture()
  const trial = (await dispatch('checkout', checkout('sim.trial'), a)).access[0]
  assert.equal((await dispatch('status', {}, b)).access.length, 0)
  await assert.rejects(dispatch('consume', consume(trial.grantId), b), { code: 'access_expired_or_missing' })
  const other = (await dispatch('checkout', checkout('sim.trial'), b)).access[0]
  assert.notEqual(other.grantId, trial.grantId)
  await dispatch('consume', consume(trial.grantId), a)
  assert.equal((await dispatch('status', {}, b)).access[0].remainingUnits['ask.text'].units, 2)
  advance(60000)
  assert.equal((await dispatch('status', {}, a)).access[0].remainingUnits['ask.text'].units, 2)
  advance(120000)
  const expired = (await dispatch('checkout', checkout('sim.trial', 'another-order'), a)).access
  assert.deepEqual(expired.map(g => [g.grantId, g.status, g.remainingUnits['ask.text'].units]), [[trial.grantId, 'expired', 0]])
  advance(3600000)
  await assert.rejects(dispatch('status', {}, a), { code: 'authentication_required' })
  assert.equal((await dispatch('status', {}, await login('A'))).access[0].grantId, trial.grantId)
})

test('a lost grant-write response is reconciled after the quote deadline with the original settlement time', async () => {
  const store = new MemoryBillingStore()
  const real = store.transact.bind(store)
  let first = true
  store.transact = async changes => {
    if (first && changes.some(c => c.key.startsWith('RECEIPT#'))) { first = false; throw Error('store unavailable') }
    await real(changes)
  }
  const { dispatch, a, advance } = await fixture(store)
  await assert.rejects(dispatch('checkout', checkout('sim.bundle'), a), { code: 'billing_outcome_unknown_retry_same_id' })
  advance(16 * 60 * 1000)
  const status = await dispatch('checkout', checkout('sim.bundle'), a)
  assert.equal(Date.parse(status.asOf) - Date.parse(status.access[0].startsAt), 16 * 60 * 1000)
  assert.equal(status.access.length, 1)
})

test('only local test issuer sessions authenticate, write bodies cannot assert an owner, price or receipt', async () => {
  const { dispatch, a } = await fixture()
  const otherInstance = await fixture()
  for (const token of [undefined, otherInstance.a]) await assert.rejects(dispatch('status', {}, token), { code: 'authentication_required' })
  await assert.rejects(dispatch('session', { account: 'real-wallet-user' }), { code: 'invalid_fixture_account' })
  for (const extra of [{ account: 'B' }, { paid: true }, { receipt: {} }, { amountBaseUnits: '1' }]) {
    await assert.rejects(dispatch('checkout', { ...checkout('sim.use'), ...extra }, a), { code: 'invalid_request' })
  }
  await assert.rejects(dispatch('checkout', { ...checkout('sim.use'), version: '2' }, a), { code: 'offer_changed' })
  assert.equal((await dispatch('status', {}, a)).access.length, 0)
})

test('HTTP middleware accepts only the pinned same-origin loopback JSON flow and serves no cached identity', async t => {
  const { middleware } = createLoopbackBilling()
  const server = http.createServer((req, res) => middleware(req, res, () => { res.statusCode = 404; res.end() }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  function send(action, body, headers = {}, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: prefix + action, method,
        headers: { Host: new URL(origin).host, Origin: origin, 'Content-Type': 'application/json', ...headers } }, res => {
        let text = ''; res.on('data', c => { text += c }); res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, data: JSON.parse(text) }))
      })
      req.on('error', reject); req.end(JSON.stringify(body))
    })
  }
  for (const headers of [{ Origin: 'https://wallet.example' }, { Origin: '' }, { Host: 'localhost:5174' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await send('session', { account: 'A' }, headers)).code, 403)
  }
  assert.equal((await send('session', {}, {}, 'GET')).code, 405)
  assert.equal((await send('status', {})).code, 401)
  const session = await send('session', { account: 'A' })
  assert.equal(session.headers['cache-control'], 'no-store')
  assert.equal(session.headers['access-control-allow-origin'], undefined)
  const response = await send('status', {}, { Authorization: `Bearer ${session.data.token}` })
  assert.equal(response.code, 200)
  assert.deepEqual([response.data.mode, response.data.paidAccess, response.data.offers.length], ['simulation', false, 4])
})
