'use strict'

// LOCAL/TEST ONLY. Not a Lambda handler, not an HTTP listener, never bundled.
const { principalFromVerifiedAuthorizer, digest } = require('./contract.cjs')
const { createBillingService } = require('./service.cjs')

class MemoryBillingStore {
  constructor() { this.rows = new Map() }
  async get(key) { return structuredClone(this.rows.get(key) ?? null) }
  async transact(changes) {
    if (new Set(changes.map(item => item.key)).size !== changes.length) throw Error('duplicate transaction key')
    for (const item of changes) {
      if ((this.rows.get(item.key)?.version ?? null) !== item.version)
        throw Object.assign(Error('billing_conflict'), { code: 'billing_conflict' })
    }
    for (const item of changes)
      this.rows.set(item.key, structuredClone({ version: (item.version ?? 0) + 1, value: item.value }))
  }
}

const simulationCatalog = [
  { id: 'sim.bundle', version: '1', model: 'bundle_prepaid', label: 'Simulation bundle — not for sale',
    price: { asset: 'USDC', decimals: 6, amountBaseUnits: '1000000' }, periodSeconds: 3600, allowanceBaseUnits: '0',
    features: [{ feature: 'ask.text', units: 10, resetSeconds: null, unitPriceBaseUnits: '0' },
      { feature: 'bots.text', units: 10, resetSeconds: null, unitPriceBaseUnits: '0' }] },
  { id: 'sim.individual', version: '1', model: 'individual_prepaid', label: 'Simulation individual — not for sale',
    price: { asset: 'USDC', decimals: 6, amountBaseUnits: '500000' }, periodSeconds: 3600, allowanceBaseUnits: '100',
    features: [{ feature: 'ask.text', units: 5, resetSeconds: 60, unitPriceBaseUnits: '10' }] },
  { id: 'sim.use', version: '1', model: 'pay_per_use', label: 'Simulation single use — not for sale',
    price: { asset: 'USDC', decimals: 6, amountBaseUnits: '10000' }, periodSeconds: 3600, allowanceBaseUnits: '10000',
    features: [{ feature: 'ask.text', units: 1, resetSeconds: null, unitPriceBaseUnits: '10000' }] },
  { id: 'sim.trial', version: '1', model: 'free_trial', label: 'Simulation trial — not a published offer',
    price: { asset: 'USDC', decimals: 6, amountBaseUnits: '0' }, periodSeconds: 180, allowanceBaseUnits: '0',
    features: [{ feature: 'ask.text', units: 2, resetSeconds: 60, unitPriceBaseUnits: '0' }] },
]

function syntheticPrincipal(now, subject = 'local-synthetic-owner', issuer = 'https://identity.example.invalid/') {
  return principalFromVerifiedAuthorizer({ requestContext: { authorizer: { jwt: { claims: {
    iss: issuer, sub: subject, aud: 'local-billing', exp: Math.floor(now / 1000) + 86400,
  } } } } }, { issuer, audience: 'local-billing', now })
}
function createLocalHarness({ clock = Date.now, store = new MemoryBillingStore(), catalog = simulationCatalog } = {}) {
  if (process.env.NODE_ENV === 'production') throw Error('Local billing harness is unavailable in production')
  const receipts = new Map()
  const verifier = { environment: 'simulation', verify: async order => receipts.get(order.id) ?? { state: 'pending' } }
  const service = createBillingService({ store, catalog, receiptVerifier: verifier, clock, mode: 'simulation' })
  const principal = syntheticPrincipal(clock())
  return {
    service, store, principal,
    // Deliberately NOT dispatchable from a URL/body. Local tests supply fake receipt
    // evidence here; the service never accepts a caller-provided receipt.
    async simulateSettlement(orderId, overrides = {}) {
      const order = (await store.get(`ORDER#${orderId}`))?.value
      if (!order) throw Error('local order missing')
      receipts.set(orderId, {
        state: 'verified', environment: 'simulation', receiptId: `local:${orderId}`,
        orderId, ownerKey: order.ownerKey, offerDigest: order.offerDigest, ...order.payment,
        settledAt: clock(), ...overrides,
      })
    },
    // In-process route fixture only: no socket, no cookies, no public test-grant.
    async dispatchLocal(method, path, body = {}) {
      if (method === 'GET' && path === '/billing/status') return service.getStatus(principal)
      if (method === 'POST' && path === '/billing/orders') return service.createOrder(principal, body)
      if (method === 'POST' && path === '/billing/reconcile') return service.reconcileOrder(principal, body)
      if (method === 'POST' && path === '/billing/trial') return service.startTrial(principal, body)
      throw Object.assign(Error('local_route_not_found'), { statusCode: 404 })
    },
  }
}

module.exports = { MemoryBillingStore, createLocalHarness, syntheticPrincipal, simulationCatalog }

if (require.main === module) {
  ;(async () => {
    const harness = createLocalHarness()
    const order = await harness.dispatchLocal('POST', '/billing/orders', { offerId: 'sim.use', requestId: 'local-demo' })
    await harness.simulateSettlement(order.orderId)
    const grant = await harness.dispatchLocal('POST', '/billing/reconcile', { orderId: order.orderId })
    await harness.service.consume(harness.principal, { environment: 'simulation', grantId: grant.grantId,
      usageId: 'local-usage', feature: 'ask.text', units: 1, requestHash: digest('synthetic input, no model called') })
    console.log(JSON.stringify(await harness.dispatchLocal('GET', '/billing/status'), null, 2))
  })().catch(error => { console.error(error.code || error.message); process.exitCode = 1 })
}
