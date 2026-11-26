'use strict'

// Loaded only by the explicitly enabled local launcher. Nothing in the wallet Lambda imports this file.
const { randomBytes } = require('node:crypto')
const { SignJWT, jwtVerify } = require('jose')
const { digest, fail, principalFromVerifiedAuthorizer } = require('./contract.cjs')
const { MemoryBillingStore, simulationCatalog } = require('./local-harness.cjs')
const { createBillingService } = require('./service.cjs')

const origin = 'http://127.0.0.1:5174'
const prefix = '/__billing-simulation/'
const issuer = 'https://billing-simulation.invalid/'
const audience = 'local-wallet-billing-simulation'
const accounts = new Set(['A', 'B'])

function fields(body, names) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== names.length ||
      names.some(name => typeof body[name] !== 'string' || !body[name] || body[name].length > 96)) fail('invalid_request')
}

function rejectRequest(req, res, code, statusCode) {
  // Do not reuse the socket after discarding a rejected request body.
  req.resume()
  res.setHeader('Connection', 'close')
  fail(code, statusCode)
}

function createLoopbackBilling({ clock = Date.now, store = new MemoryBillingStore() } = {}) {
  if (process.env.NODE_ENV === 'production') throw Error('Billing simulation requires development mode')
  const key = randomBytes(32)
  const observations = new Map()
  const service = createBillingService({ mode: 'simulation', clock, store, catalog: simulationCatalog,
    receiptVerifier: { environment: 'simulation', verify: async order => observations.get(order.id) ?? { state: 'pending' } },
  })

  async function dispatch(action, body, authorization) {
    if (action === 'session') {
      fields(body, ['account'])
      if (!accounts.has(body.account) || authorization) fail('invalid_fixture_account')
      const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer(issuer)
        .setAudience(audience).setSubject(`fixture-${body.account}`).setExpirationTime(Math.floor(clock() / 1000) + 3600).sign(key)
      return { token }
    }
    const match = /^Bearer ([A-Za-z0-9_.-]{1,2048})$/.exec(authorization || '')
    if (!match) fail('authentication_required', 401)
    let claims
    try {
      const verified = await jwtVerify(match[1], key, { algorithms: ['HS256'], issuer, audience, currentDate: new Date(clock()) })
      claims = verified.payload
    } catch { fail('authentication_required', 401) }
    const principal = principalFromVerifiedAuthorizer({ requestContext: { authorizer: { jwt: { claims } } } }, { issuer, audience, now: clock() })

    if (action === 'checkout') {
      fields(body, ['offerId', 'version', 'requestId'])
      const offer = simulationCatalog.find(item => item.id === body.offerId && item.version === body.version)
      if (!offer) fail('offer_changed', 409)
      if (offer.model === 'free_trial') {
        await service.startTrial(principal, { offerId: offer.id })
      } else {
        const { orderId } = await service.createOrder(principal, { offerId: offer.id, requestId: body.requestId })
        // Immutable server terms, payment binding and owner come from the persisted order. First observation wins on retry.
        const { value: order } = await store.get(`ORDER#${orderId}`)
        if (!observations.has(orderId)) {
          const settledAt = clock()
          if (settledAt >= order.expiresAt) fail('order_expired', 409)
          observations.set(orderId, { ...order.payment, state: 'verified', environment: 'simulation', receiptId: `fixture:${orderId}`,
            orderId, ownerKey: order.ownerKey, offerDigest: order.offerDigest, settledAt })
        }
        await service.reconcileOrder(principal, { orderId })
      }
    } else if (action === 'consume') {
      fields(body, ['grantId', 'feature', 'usageId'])
      await service.consume(principal, { ...body, units: 1, environment: 'simulation',
        requestHash: digest(['local-test-unit', body.grantId, body.feature, body.usageId]) })
    } else if (action === 'status') fields(body, [])
    else fail('route_not_found', 404)
    return service.getStatus(principal)
  }

  async function middleware(req, res, next) {
    if (!req.url?.startsWith(prefix)) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:5174' || req.headers.origin !== origin ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        rejectRequest(req, res, 'loopback_origin_required', 403)
      }
      if (req.method !== 'POST') rejectRequest(req, res, 'method_not_allowed', 405)
      if (req.headers['content-type'] !== 'application/json') rejectRequest(req, res, 'json_required', 415)
      let length = 0
      const chunks = []
      for await (const chunk of req) {
        length += chunk.length
        if (length > 2048) fail('request_too_large', 413)
        chunks.push(chunk)
      }
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { fail('invalid_request') }
      const result = await dispatch(req.url.slice(prefix.length), body, req.headers.authorization)
      res.end(JSON.stringify(result))
    } catch (error) {
      res.statusCode = error.statusCode || 500
      res.end(JSON.stringify({ error: error.statusCode ? error.code : 'simulation_unavailable' }))
    }
  }
  return { middleware, dispatch }
}
module.exports = { origin, prefix, createLoopbackBilling }
