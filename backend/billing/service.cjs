'use strict'

const { fail, id, integer, digest, timestamp, ownerKey, offerRecord } = require('./contract.cjs')
const clone = value => structuredClone(value)
const iso = value => new Date(value).toISOString()
const accountKey = owner => `ACCOUNT#${owner}`
const orderKey = orderId => `ORDER#${orderId}`
const change = (key, record, value) => ({ key, version: record?.version ?? null, value })
const maxGrants = 32

function featureWindow(grant, feature, now) {
  const bucket = feature.resetSeconds ? Math.floor(Math.max(0, now - grant.startsAt) / (feature.resetSeconds * 1000)) : 0
  const counter = grant.counters[feature.feature]
  // Clock rollback must never refund an already consumed bucket.
  const used = counter && counter.bucket >= bucket ? counter.used : 0
  return {
    bucket: Math.max(bucket, counter?.bucket ?? 0), used,
    remaining: Math.max(0, feature.units - used),
    resetsAt: feature.resetSeconds ? Math.min(grant.expiresAt,
      grant.startsAt + (Math.max(bucket, counter?.bucket ?? 0) + 1) * feature.resetSeconds * 1000) : null,
  }
}
function grantStatus(grant, now) {
  const active = grant.startsAt <= now && now < grant.expiresAt
  const remainingAllowanceBaseUnits = (BigInt(grant.offer.allowanceBaseUnits) - BigInt(grant.spentBaseUnits)).toString()
  const remainingUnits = Object.fromEntries(grant.offer.features.map(feature => {
    const window = featureWindow(grant, feature, now)
    return [feature.feature, {
      units: active ? window.remaining : 0,
      resetsAt: active && window.resetsAt ? iso(window.resetsAt) : null,
    }]
  }))
  const usable = active && grant.offer.features.some(feature =>
    remainingUnits[feature.feature].units > 0 && BigInt(feature.unitPriceBaseUnits) <= BigInt(remainingAllowanceBaseUnits))
  return {
    grantId: grant.id, offerId: grant.offer.id, offerVersion: grant.offer.version,
    status: !active ? 'expired' : usable ? 'simulated_active' : 'exhausted',
    startsAt: iso(grant.startsAt), expiresAt: iso(grant.expiresAt), remainingUnits,
    remainingAllowanceBaseUnits, mode: 'simulation', paidAccess: false,
  }
}

function createBillingService({ store, catalog = [], receiptVerifier, clock = Date.now, mode }) {
  if (mode !== 'simulation') fail('simulation_only_candidate', 503)
  if (!store?.get || !store?.transact || receiptVerifier?.environment !== 'simulation' ||
      typeof receiptVerifier.verify !== 'function') fail('billing_dependencies_required', 503)
  const offers = new Map()
  for (const input of catalog) {
    const offer = offerRecord(input)
    if (offers.has(offer.id)) fail('duplicate_offer')
    offers.set(offer.id, offer)
  }
  const time = () => timestamp(clock())
  const offerFor = offerId => offers.get(id(offerId)) || fail('offer_not_found', 404)
  const account = record => record?.value ?? { grants: [], trials: [] }
  const write = async changes => {
    try { await store.transact(changes) }
    catch (error) {
      if (error.code === 'billing_conflict') throw error
      // Unknown commit outcome is recovered by the SAME order/usage id.
      fail('billing_outcome_unknown_retry_same_id', 503)
    }
  }
  const retry = async operation => {
    for (let attempt = 0; attempt < 12; attempt++) {
      try { return await operation() }
      catch (error) { if (error.code !== 'billing_conflict') throw error }
    }
    fail('billing_busy_retry_same_id', 409)
  }
  const ownedOrder = async (owner, orderId) => {
    id(orderId)
    const record = await store.get(orderKey(orderId))
    if (!record || record.value.ownerKey !== owner) fail('order_not_found', 404)
    return record
  }
  const orderView = order => ({
    orderId: order.id, offer: clone(order.offer), mode: 'simulation', paidAccess: false,
    status: order.status === 'awaiting_simulation' && time() >= order.expiresAt ? 'quote_expired' : order.status,
    createdAt: iso(order.createdAt), expiresAt: iso(order.expiresAt),
    grantId: order.grantId ?? null,
  })

  return {
    async getStatus(principal) {
      const now = time(), owner = ownerKey(principal, now)
      const current = account(await store.get(accountKey(owner)))
      return {
        schemaVersion: 1, mode: 'simulation', commercialStatus: 'simulation_only', paidAccess: false,
        offers: clone([...offers.values()]), access: current.grants.map(grant => grantStatus(grant, now)), asOf: iso(now),
      }
    },
    async createOrder(principal, { offerId, requestId }) {
      const owner = ownerKey(principal, time())
      id(requestId); id(offerId)
      const orderId = digest([owner, requestId])
      return retry(async () => {
        const key = orderKey(orderId), current = await store.get(key)
        if (current) {
          if (current.value.offer.id !== offerId) fail('idempotency_conflict', 409)
          return orderView(current.value)
        }
        const offer = offerFor(offerId)
        if (offer.model === 'free_trial') fail('use_trial_activation')
        const now = time()
        ownerKey(principal, now)
        const order = {
          id: orderId, ownerKey: owner, offer: clone(offer), offerDigest: digest(offer),
          createdAt: now, expiresAt: now + 15 * 60 * 1000, status: 'awaiting_simulation',
          payment: { asset: 'USDC', amountBaseUnits: offer.price.amountBaseUnits,
            network: 'simulation', payTo: 'simulation-only-no-funds' },
        }
        await write([change(key, null, order)])
        return orderView(order)
      })
    },
    async getOrder(principal, { orderId }) {
      return orderView((await ownedOrder(ownerKey(principal, time()), orderId)).value)
    },
    async reconcileOrder(principal, { orderId }) {
      const owner = ownerKey(principal, time())
      let record = await ownedOrder(owner, orderId)
      if (record.value.status === 'simulated_granted') return orderView(record.value)
      // Trusted SERVER adapter performs read-only receipt verification. No receipt,
      // price, owner, "paid" boolean or settlement is accepted from an HTTP caller.
      let receipt
      try { receipt = await receiptVerifier.verify(clone(record.value)) }
      catch { fail('payment_verification_unavailable', 503) }
      if (receipt?.state === 'pending' || receipt?.state === 'failed')
        return { ...orderView(record.value), settlement: receipt.state }
      const order = record.value
      if (receipt?.state !== 'verified' || receipt.environment !== 'simulation' ||
          receipt.orderId !== order.id || receipt.ownerKey !== owner || receipt.offerDigest !== order.offerDigest ||
          Object.entries(order.payment).some(([key, value]) => receipt[key] !== value) ||
          typeof receipt.receiptId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(receipt.receiptId) ||
          !Number.isSafeInteger(receipt.settledAt) || receipt.settledAt < order.createdAt ||
          receipt.settledAt >= order.expiresAt || receipt.settledAt > time()) fail('unverified_or_mismatched_receipt', 409)
      const receiptKey = `RECEIPT#${digest([receipt.environment, receipt.receiptId])}`
      return retry(async () => {
        ownerKey(principal, time())
        record = await ownedOrder(owner, orderId)
        if (record.value.status === 'simulated_granted') return orderView(record.value)
        if (await store.get(receiptKey)) fail('receipt_already_used', 409)
        const key = accountKey(owner), current = await store.get(key), value = clone(account(current))
        if (value.grants.length >= maxGrants) fail('grant_capacity_reached', 409)
        const grant = {
          id: order.id, offer: clone(order.offer), startsAt: receipt.settledAt,
          expiresAt: receipt.settledAt + order.offer.periodSeconds * 1000, counters: {}, spentBaseUnits: '0',
        }
        value.grants.push(grant)
        const completed = { ...record.value, status: 'simulated_granted', grantId: grant.id }
        await write([
          change(key, current, value),
          change(orderKey(order.id), record, completed),
          change(receiptKey, null, { orderId: order.id, ownerKey: owner }),
        ])
        return orderView(completed)
      })
    },
    async startTrial(principal, { offerId }) {
      const owner = ownerKey(principal, time()), offer = offerFor(offerId)
      if (offer.model !== 'free_trial') fail('trial_offer_required')
      return retry(async () => {
        const now = time()
        ownerKey(principal, now)
        const key = accountKey(owner), current = await store.get(key), value = clone(account(current))
        // Offer versions never restart the same trial. Keep markers durably.
        const marker = value.trials.find(trial => trial.offerId === offer.id)
        if (marker) return grantStatus(value.grants.find(grant => grant.id === marker.grantId), now)
        if (value.grants.length >= maxGrants) fail('grant_capacity_reached', 409)
        const grant = {
          id: digest([owner, 'trial', offer.id]), offer: clone(offer),
          startsAt: now, expiresAt: now + offer.periodSeconds * 1000, counters: {}, spentBaseUnits: '0',
        }
        value.grants.push(grant)
        value.trials.push({ offerId: offer.id, grantId: grant.id })
        await write([change(key, current, value)])
        return grantStatus(grant, now)
      })
    },
    async consume(principal, { grantId, usageId, feature, units, requestHash, environment }) {
      // A simulation grant can NEVER be passed to a production inference gate.
      if (environment !== 'simulation') fail('simulation_cannot_authorize_production', 403)
      id(grantId); id(usageId); id(feature); integer(units)
      if (typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) fail('request_hash_required')
      const owner = ownerKey(principal, time()), usageKey = `USAGE#${digest([owner, usageId])}`
      const binding = digest([grantId, feature, units, requestHash])
      return retry(async () => {
        const now = time()
        ownerKey(principal, now)
        const used = await store.get(usageKey)
        if (used) {
          if (used.value.binding !== binding) fail('idempotency_conflict', 409)
          return { ...used.value.result, replayed: true }
        }
        const key = accountKey(owner), current = await store.get(key), value = clone(account(current))
        const grant = value.grants.find(candidate => candidate.id === grantId)
        if (!grant || now < grant.startsAt || now >= grant.expiresAt) fail('access_expired_or_missing', 403)
        const allowance = grant.offer.features.find(candidate => candidate.feature === feature)
        if (!allowance) fail('feature_not_included', 403)
        const window = featureWindow(grant, allowance, now)
        const cost = BigInt(allowance.unitPriceBaseUnits) * BigInt(units)
        const spent = BigInt(grant.spentBaseUnits) + cost
        if (units > window.remaining || spent > BigInt(grant.offer.allowanceBaseUnits)) fail('quota_exhausted', 429)
        grant.counters[feature] = { bucket: window.bucket, used: window.used + units }
        grant.spentBaseUnits = spent.toString()
        const result = {
          mode: 'simulation', paidAccess: false, authorizedFor: 'simulation', usageId, grantId,
          feature, units, debitedBaseUnits: cost.toString(), consumedAt: iso(now), replayed: false,
        }
        await write([
          change(key, current, value),
          change(usageKey, null, { binding, result }),
        ])
        return result
      })
    },
  }
}

module.exports = { createBillingService }
