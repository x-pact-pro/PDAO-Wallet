'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createLocalHarness, syntheticPrincipal, simulationCatalog } = require('./local-harness.cjs')
const { createBillingService } = require('./service.cjs')
const { digest, offerRecord, ownerKey, principalFromVerifiedAuthorizer, unconfiguredBillingStatus } = require('./contract.cjs')

const epoch = Date.UTC(2026, 10, 22)
function setup() {
  let now = epoch
  const harness = createLocalHarness({ clock: () => now })
  return { ...harness, advance: ms => { now += ms }, now: () => now }
}
async function paid(harness, offerId = 'sim.bundle', requestId = 'order-1') {
  const order = await harness.service.createOrder(harness.principal, { offerId, requestId })
  await harness.simulateSettlement(order.orderId)
  return harness.service.reconcileOrder(harness.principal, { orderId: order.orderId })
}
function use(harness, grantId, usageId, extra = {}) {
  return harness.service.consume(harness.principal, {
    environment: 'simulation', grantId, usageId, feature: 'ask.text', units: 1, requestHash: digest('question'), ...extra,
  })
}

test('published status has no invented price, trial or paid access', () => {
  assert.deepEqual(unconfiguredBillingStatus({ now: epoch }), {
    schemaVersion: 1, mode: 'unconfigured', commercialStatus: 'not_configured',
    paidAccess: false, offers: [], access: [], asOf: new Date(epoch).toISOString(),
  })
})
test('raw owner, forged body claims, wrong audience, machine and expired principals fail', async () => {
  const h = setup()
  await assert.rejects(h.service.getStatus({ issuer: 'https://identity.example.invalid/', subject: 'local-synthetic-owner' }),
    { code: 'authentication_required' })
  const config = { issuer: 'https://identity.example.invalid/', audience: 'local-billing', now: epoch }
  const claims = { iss: config.issuer, aud: config.audience, sub: 'human', exp: epoch / 1000 + 20 }
  assert.throws(() => principalFromVerifiedAuthorizer({ body: JSON.stringify(claims) }, config))
  const rejected = override => {
    try {
      principalFromVerifiedAuthorizer({
        requestContext: { authorizer: { jwt: { claims: { ...claims, ...override } } } },
      }, config)
      assert.fail('invalid claims were accepted')
    } catch (error) {
      assert.equal(error.code, 'authentication_required')
      assert.equal(error.statusCode, 401)
      return error.diagnosticCode
    }
  }
  assert.equal(rejected({ aud: 'other' }), 'auth_audience_rejected_string')
  assert.equal(rejected({ aud: '["other"]' }), 'auth_audience_rejected_json_array')
  assert.equal(rejected({ aud: undefined }), 'auth_audience_missing')
  assert.equal(rejected({ iss: 'https://other.invalid/' }), 'auth_issuer_rejected')
  assert.equal(rejected({ exp: epoch / 1000 }), 'auth_expired')
  assert.equal(rejected({ sub: 'a@clients' }), 'auth_machine_principal_rejected')
  assert.equal(rejected({ gty: 'client-credentials' }), 'auth_machine_principal_rejected')
})
test('verified Auth0 audience accepts exact scalar, array, space-list, and serialized array forms only', () => {
  const config = {
    issuer: ['https://identity.example.invalid/'],
    audience: 'https://wallet.example.invalid/api',
    publicClientIds: ['public-wallet-client'],
    now: epoch,
  }
  const event = aud => ({
    requestContext: { authorizer: { jwt: { claims: {
      iss: config.issuer[0], aud, sub: 'human', exp: epoch / 1000 + 20,
      azp: 'public-wallet-client', client_id: 'public-wallet-client', sub_profile: 'user',
    } } } },
  })
  for (const aud of [
    config.audience,
    [config.audience, 'https://identity.example.invalid/userinfo'],
    `${config.audience} https://identity.example.invalid/userinfo`,
    JSON.stringify([config.audience, 'https://identity.example.invalid/userinfo']),
    JSON.stringify(JSON.stringify([config.audience, 'https://identity.example.invalid/userinfo'])),
    JSON.stringify(JSON.stringify(JSON.stringify([config.audience, 'https://identity.example.invalid/userinfo']))),
    `[${config.audience}, https://identity.example.invalid/userinfo]`,
    `[${config.audience} https://identity.example.invalid/userinfo]`,
    `["${config.audience}", "https://identity.example.invalid/userinfo"]`,
    `['${config.audience}', 'https://identity.example.invalid/userinfo']`,
    `["${config.audience}" "https://identity.example.invalid/userinfo"]`,
  ]) {
    assert.doesNotThrow(() => principalFromVerifiedAuthorizer(event(aud), config))
  }
  let deeplySerializedAudience = JSON.stringify([config.audience, 'https://identity.example.invalid/userinfo'])
  for (let layer = 0; layer < 10; layer++) deeplySerializedAudience = JSON.stringify(deeplySerializedAudience)
  assert.doesNotThrow(() => principalFromVerifiedAuthorizer(event(deeplySerializedAudience), config))
  let overBoundAudience = JSON.stringify([config.audience])
  for (let layer = 0; layer < 11; layer++) overBoundAudience = JSON.stringify(overBoundAudience)
  for (const aud of [
    'other', ['other'], JSON.stringify(['other']), '[invalid',
    '[https://other.example/api, https://identity.example.invalid/userinfo]',
    JSON.stringify([config.audience, null]),
    overBoundAudience,
    JSON.stringify(Array.from({ length: 17 }, () => config.audience)),
  ]) {
    assert.throws(() => principalFromVerifiedAuthorizer(event(aud), config), { diagnosticCode: /auth_audience/ })
  }
})
test('Auth0 custom-domain cutover trusts only the production issuer and preserves the owner namespace', () => {
  const legacyIssuer = 'https://dev-xojmajo443e15z7n.us.auth0.com/'
  const customIssuer = 'https://auth.pdaowallet.com/'
  const config = {
    issuer: [customIssuer],
    identityIssuer: legacyIssuer,
    audience: 'wallet-api',
    now: epoch,
  }
  const principal = issuer => principalFromVerifiedAuthorizer({
    requestContext: { authorizer: { jwt: { claims: {
      iss: issuer, aud: 'wallet-api', sub: 'same-auth0-user', exp: epoch / 1000 + 20,
    } } } },
  }, config)

  const customPrincipal = principal(customIssuer)
  assert.equal(customPrincipal.issuer, legacyIssuer)
  assert.equal(ownerKey(customPrincipal, epoch), digest([legacyIssuer, 'same-auth0-user']))
  assert.throws(() => principalFromVerifiedAuthorizer({
    requestContext: { authorizer: { jwt: { claims: {
      iss: legacyIssuer, aud: 'wallet-api', sub: 'same-auth0-user', exp: epoch / 1000 + 20,
    } } } },
  }, config), { code: 'authentication_required' })
})
test('all four offers have exact amounts; floating, negative, duplicate features and ambiguous per-use fail', () => {
  simulationCatalog.forEach(offer => assert.equal(offerRecord(offer).price.asset, 'USDC'))
  for (const amountBaseUnits of [0.1, '-1', '0.1', '01', '1e6']) {
    assert.throws(() => offerRecord({ ...simulationCatalog[0], price: { ...simulationCatalog[0].price, amountBaseUnits } }))
  }
  assert.throws(() => offerRecord({ ...simulationCatalog[0], features: [simulationCatalog[0].features[0], simulationCatalog[0].features[0]] }))
  assert.throws(() => offerRecord({ ...simulationCatalog[2], features: [{ ...simulationCatalog[2].features[0], units: 2 }] }))
})
test('order retry is stable and a changed offer under the same key conflicts', async () => {
  const h = setup()
  const inputs = { offerId: 'sim.bundle', requestId: 'same-order' }
  const results = await Promise.all(Array.from({ length: 15 }, () => h.service.createOrder(h.principal, inputs)))
  assert.equal(new Set(results.map(x => x.orderId)).size, 1)
  await assert.rejects(h.service.createOrder(h.principal, { ...inputs, offerId: 'sim.use' }), { code: 'idempotency_conflict' })
})
test('existing order preserves quoted terms when catalog price/version changes or offer is removed', async () => {
  const h = setup()
  const request = { offerId: 'sim.bundle', requestId: 'stable-quote' }
  const order = await h.service.createOrder(h.principal, request)
  for (const catalog of [[], [{ ...simulationCatalog[0], version: '2',
    price: { ...simulationCatalog[0].price, amountBaseUnits: '2000000' } }]]) {
    const restarted = createLocalHarness({ store: h.store, clock: h.now, catalog })
    assert.deepEqual(await restarted.service.createOrder(restarted.principal, request), order)
  }
})
test('receipt adapter errors are sanitized and do not grant access', async () => {
  const h = setup()
  const service = createBillingService({ mode: 'simulation', store: h.store, catalog: simulationCatalog, clock: h.now,
    receiptVerifier: { environment: 'simulation', verify: async () => { throw Error('synthetic secret must not escape') } } })
  const order = await service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'adapter-error' })
  await assert.rejects(service.reconcileOrder(h.principal, { orderId: order.orderId }),
    error => error.code === 'payment_verification_unavailable' && !error.message.includes('secret'))
  assert.deepEqual((await service.getStatus(h.principal)).access, [])
})
test('pending and failed receipt observations grant nothing; client paid fields have no effect', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'pending' })
  const pending = await h.service.reconcileOrder(h.principal, { orderId: order.orderId, paid: true, receipt: { state: 'verified' } })
  assert.equal(pending.settlement, 'pending')
  await h.simulateSettlement(order.orderId, { state: 'failed' })
  assert.equal((await h.service.reconcileOrder(h.principal, { orderId: order.orderId })).settlement, 'failed')
  assert.deepEqual((await h.service.getStatus(h.principal)).access, [])
})
test('verified receipt must bind owner, order, offer, amount, asset, recipient, network and settlement time', async () => {
  for (const override of [
    { ownerKey: 'different' }, { orderId: 'different' }, { offerDigest: 'different' }, { amountBaseUnits: '1' },
    { asset: 'ETH' }, { payTo: 'elsewhere' }, { network: 'mainnet' }, { environment: 'production' },
    { settledAt: epoch - 1 }, { settledAt: epoch + 1 }, { receiptId: '' },
  ]) {
    const h = setup()
    const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'binding' })
    await h.simulateSettlement(order.orderId, override)
    await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), { code: 'unverified_or_mismatched_receipt' })
    assert.deepEqual((await h.service.getStatus(h.principal)).access, [])
  }
})
test('concurrent receipt reconciliation grants once; order replay never extends the period', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.bundle', requestId: 'races' })
  await h.simulateSettlement(order.orderId)
  const results = await Promise.all(Array.from({ length: 15 }, () => h.service.reconcileOrder(h.principal, { orderId: order.orderId })))
  assert.ok(results.every(result => result.status === 'simulated_granted' && result.paidAccess === false))
  h.advance(10000)
  await h.service.reconcileOrder(h.principal, { orderId: order.orderId })
  const status = await h.service.getStatus(h.principal)
  assert.equal(status.access.length, 1)
  assert.equal(status.access[0].expiresAt, new Date(epoch + 3600000).toISOString())
})
test('receipt replay across different purchases cannot create a second grant', async () => {
  const h = setup()
  for (const requestId of ['one', 'two']) {
    const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId })
    await h.simulateSettlement(order.orderId, { receiptId: 'same-provider-receipt' })
    if (requestId === 'one') await h.service.reconcileOrder(h.principal, { orderId: order.orderId })
    else await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), { code: 'receipt_already_used' })
  }
})
test('owner and issuer scopes isolate status, reconciliation and usage', async () => {
  const h = setup(), grant = await paid(h)
  for (const other of [syntheticPrincipal(epoch, 'other'), syntheticPrincipal(epoch, 'local-synthetic-owner', 'https://other.invalid/')]) {
    assert.deepEqual((await h.service.getStatus(other)).access, [])
    await assert.rejects(h.service.getOrder(other, { orderId: grant.orderId }), { code: 'order_not_found' })
    await assert.rejects(h.service.reconcileOrder(other, { orderId: grant.orderId }), { code: 'order_not_found' })
    await assert.rejects(h.service.consume(other, { environment: 'simulation', grantId: grant.grantId,
      usageId: 'steal', feature: 'ask.text', units: 1, requestHash: digest('question') }), { code: 'access_expired_or_missing' })
  }
})
test('bundle shares a period but bounds features independently; arbitrary features fail', async () => {
  const h = setup(), grant = await paid(h)
  await use(h, grant.grantId, 'ask', { units: 10 })
  await assert.rejects(use(h, grant.grantId, 'more'), { code: 'quota_exhausted' })
  await use(h, grant.grantId, 'bot', { feature: 'bots.text', units: 10 })
  await assert.rejects(use(h, grant.grantId, 'trade', { feature: 'trading.execute' }), { code: 'feature_not_included' })
})
test('per-use purchase authorizes one invocation with exact allowance; races cannot overspend', async () => {
  const h = setup(), grant = await paid(h, 'sim.use')
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, n) => use(h, grant.grantId, `use-${n}`)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal((await h.service.getStatus(h.principal)).access[0].remainingAllowanceBaseUnits, '0')
})
test('same usage races consume once; changed request hash, amount or feature conflicts', async () => {
  const h = setup(), grant = await paid(h)
  const results = await Promise.all(Array.from({ length: 10 }, () => use(h, grant.grantId, 'same')))
  assert.equal(results.filter(result => !result.replayed).length, 1)
  assert.equal((await h.service.getStatus(h.principal)).access[0].remainingUnits['ask.text'].units, 9)
  for (const extra of [{ requestHash: digest('different') }, { units: 2 }, { feature: 'bots.text' }])
    await assert.rejects(use(h, grant.grantId, 'same', extra), { code: 'idempotency_conflict' })
})
test('individual quota resets exactly; monetary allowance never resets with units or trading budget', async () => {
  const h = setup(), grant = await paid(h, 'sim.individual')
  await use(h, grant.grantId, 'first', { units: 5, tradingBudget: 999999 })
  h.advance(59999)
  await assert.rejects(use(h, grant.grantId, 'early'), { code: 'quota_exhausted' })
  h.advance(1)
  await use(h, grant.grantId, 'second', { units: 5 })
  h.advance(60000)
  await assert.rejects(use(h, grant.grantId, 'third'), { code: 'quota_exhausted' })
  assert.equal((await h.service.getStatus(h.principal)).access[0].remainingAllowanceBaseUnits, '0')
})
test('trial is owner-scoped, quota limited and never restarted after expiry', async () => {
  const h = setup()
  const trials = await Promise.all(Array.from({ length: 10 }, () => h.service.startTrial(h.principal, { offerId: 'sim.trial' })))
  const grantId = trials[0].grantId
  await use(h, grantId, 'trial-1', { units: 2 })
  await assert.rejects(use(h, grantId, 'trial-2'), { code: 'quota_exhausted' })
  h.advance(180000)
  const replay = await h.service.startTrial(h.principal, { offerId: 'sim.trial' })
  assert.equal(replay.grantId, grantId)
  assert.equal(replay.status, 'expired')
  await assert.rejects(use(h, grantId, 'expired'), { code: 'access_expired_or_missing' })
})
test('late reconciliation uses actual settlement start; old usage replay is a receipt, not renewed permission', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'late' })
  await h.simulateSettlement(order.orderId)
  h.advance(20 * 60000)
  const grant = await h.service.reconcileOrder(h.principal, { orderId: order.orderId })
  await use(h, grant.grantId, 'once')
  h.advance(3600000)
  assert.equal((await use(h, grant.grantId, 'once')).replayed, true)
  await assert.rejects(use(h, grant.grantId, 'new'), { code: 'access_expired_or_missing' })
})
test('quote expiry is truthful and settlement at or beyond its deadline cannot grant', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'expired-quote' })
  h.advance(15 * 60000)
  assert.equal((await h.service.getOrder(h.principal, { orderId: order.orderId })).status, 'quote_expired')
  await h.simulateSettlement(order.orderId)
  await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), {
    code: 'unverified_or_mismatched_receipt',
  })
})
test('clock rollback does not refill a newer quota bucket', async () => {
  const h = setup(), grant = await paid(h, 'sim.individual')
  h.advance(60000)
  await use(h, grant.grantId, 'bucket-two', { units: 5 })
  h.advance(-60000)
  await assert.rejects(use(h, grant.grantId, 'rollback'), { code: 'quota_exhausted' })
})
test('principal expiry while the verifier is pending prevents the grant commit', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.use', requestId: 'expired-owner' })
  const stored = (await h.store.get(`ORDER#${order.orderId}`)).value
  const service = createBillingService({ mode: 'simulation', store: h.store, catalog: simulationCatalog, clock: h.now,
    receiptVerifier: { environment: 'simulation', verify: async () => {
      h.advance(86400000)
      return { state: 'verified', environment: 'simulation', receiptId: 'auth-expired',
        orderId: stored.id, ownerKey: stored.ownerKey, offerDigest: stored.offerDigest,
        ...stored.payment, settledAt: epoch }
    } } })
  await assert.rejects(service.reconcileOrder(h.principal, { orderId: order.orderId }), { code: 'authentication_required' })
})
test('lost commit acknowledgement recovers grant and usage by same identifiers after service restart', async () => {
  const h = setup()
  const order = await h.service.createOrder(h.principal, { offerId: 'sim.bundle', requestId: 'lost' })
  await h.simulateSettlement(order.orderId)
  const transact = h.store.transact.bind(h.store)
  let lose = true
  h.store.transact = async changes => { await transact(changes); if (lose) { lose = false; throw Error('lost response') } }
  await assert.rejects(h.service.reconcileOrder(h.principal, { orderId: order.orderId }), { code: 'billing_outcome_unknown_retry_same_id' })
  const restarted = createLocalHarness({ store: h.store, clock: h.now })
  const grant = await restarted.service.reconcileOrder(restarted.principal, { orderId: order.orderId })
  lose = true
  await assert.rejects(use(restarted, grant.grantId, 'lost-use'), { code: 'billing_outcome_unknown_retry_same_id' })
  const replay = await use(restarted, grant.grantId, 'lost-use')
  assert.equal(replay.replayed, true)
  assert.equal((await restarted.service.getStatus(restarted.principal)).access[0].remainingUnits['ask.text'].units, 9)
})
test('simulation cannot authorize production or expose a public fixture grant route', async () => {
  const h = setup(), grant = await paid(h)
  await assert.rejects(use(h, grant.grantId, 'production', { environment: 'production' }), { code: 'simulation_cannot_authorize_production' })
  await assert.rejects(h.dispatchLocal('POST', '/billing/test-grant', {}), { statusCode: 404 })
  assert.throws(() => createBillingService({ mode: 'production' }), { code: 'simulation_only_candidate' })
})
