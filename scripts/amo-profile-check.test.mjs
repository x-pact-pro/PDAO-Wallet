import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { checkAMOReleaseAccess, createAMOProfileJwt } from './amo-profile-check.mjs'

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

test('AMO profile JWT includes a unique ID and signs the HS256 issuer and five-minute timestamps', () => {
  const key = 'issuer-for-test'
  const secret = 'secret-for-test'
  const issuedAt = 1_800_000_000
  const token = createAMOProfileJwt(key, secret, issuedAt)
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.')
  const payload = decodePart(encodedPayload)

  assert.deepEqual(decodePart(encodedHeader), { alg: 'HS256', typ: 'JWT' })
  assert.deepEqual(payload, { iss: key, iat: issuedAt, exp: issuedAt + 300, jti: payload.jti })
  assert.match(payload.jti, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.notEqual(decodePart(createAMOProfileJwt(key, secret, issuedAt).split('.')[1]).jti, payload.jti)
  const expectedSignature = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest('base64url')
  assert.equal(encodedSignature, expectedSignature)
})

test('AMO release-access check verifies the profile and configured add-on without returning account data', async () => {
  const requests = []
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      return { ok: true, status: 200 }
    },
  })

  assert.deepEqual(requests.map(request => request.url), [
    'https://addons.mozilla.org/api/v5/accounts/profile/',
    'https://addons.mozilla.org/api/v5/addons/addon/pdaowallet-firefox-v2%40pdaowallet.com/',
  ])
  for (const request of requests) {
    assert.equal(request.options.method, 'GET')
    assert.match(request.options.headers.Authorization, /^JWT [^.]+\.[^.]+\.[^.]+$/)
  }
  assert.notEqual(requests[0].options.headers.Authorization, requests[1].options.headers.Authorization)
  assert.deepEqual(result, {
    ok: true,
    profileStatus: 200,
    addonStatus: 200,
    addonId: 'pdaowallet-firefox-v2@pdaowallet.com',
  })
})

test('AMO release-access check identifies missing add-on permission without returning account data', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => {
      requestCount += 1
      if (requestCount === 1) return { ok: true, status: 200 }
      return {
        ok: false,
        status: 403,
        json: async () => ({ detail: 'Permission denied', username: 'must-not-be-returned' }),
      }
    },
  })

  assert.deepEqual(result, {
    ok: false,
    stage: 'addon',
    status: 403,
    detail: 'Permission denied',
    addonId: 'pdaowallet-firefox-v2@pdaowallet.com',
  })
  assert.equal(JSON.stringify(result).includes('username'), false)
})

test('AMO release-access check stops before the add-on request when profile authentication fails', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => {
      requestCount += 1
      return {
        ok: false,
        status: 401,
        json: async () => ({ detail: 'Error\u0000 decoding\u007f signature' }),
      }
    },
  })

  assert.equal(requestCount, 1)
  assert.deepEqual(result, { ok: false, stage: 'profile', status: 401, detail: 'Error decoding signature' })
})

test('AMO profile JWT rejects missing credentials', () => {
  assert.throws(() => createAMOProfileJwt('', 'secret', 1_800_000_000), /AMO_API_KEY is required/)
  assert.throws(() => createAMOProfileJwt('issuer', '', 1_800_000_000), /AMO_API_SECRET is required/)
  assert.throws(() => createAMOProfileJwt('issuer', 'secret', 1_800_000_000, ''), /JWT ID must be a non-empty string/)
})
