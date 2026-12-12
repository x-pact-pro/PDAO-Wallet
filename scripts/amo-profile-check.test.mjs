import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { checkAMOReleaseAccess, createAMOProfileJwt } from './amo-profile-check.mjs'

const addonId = 'pdaowallet-firefox-v2@pdaowallet.com'

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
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

test('release-access check requires author-list membership and an enabled public listing', async () => {
  const requests = []
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      if (url.endsWith('/accounts/profile/')) return jsonResponse(200, {})
      if (url.endsWith('/addons/addon/?size=100')) {
        return jsonResponse(200, { results: [{ guid: addonId }], next: null })
      }
      return jsonResponse(200, {
        guid: addonId,
        status: 'public',
        is_disabled: false,
        is_disabled_by_mozilla: false,
        is_disabled_by_developer: false,
      })
    },
  })

  assert.deepEqual(requests.map(request => request.url), [
    'https://addons.mozilla.org/api/v5/accounts/profile/',
    'https://addons.mozilla.org/api/v5/addons/addon/?size=100',
    'https://addons.mozilla.org/api/v5/addons/addon/pdaowallet-firefox-v2%40pdaowallet.com/',
  ])
  for (const request of requests) {
    assert.equal(request.options.method, 'GET')
    assert.match(request.options.headers.Authorization, /^JWT [^.]+\.[^.]+\.[^.]+$/)
  }
  assert.equal(new Set(requests.map(request => request.options.headers.Authorization)).size, 3)
  assert.deepEqual(result, {
    ok: true,
    profileStatus: 200,
    authorListStatus: 200,
    addonStatus: 200,
    addonId,
    addonState: 'public',
    isDisabled: false,
    isDisabledByMozilla: false,
    isDisabledByDeveloper: false,
  })
})

test('a readable add-on is not considered release-authorized when it is absent from the author list', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => {
      requestCount += 1
      return jsonResponse(200, requestCount === 1 ? {} : { results: [{ guid: 'some-other-addon' }], next: null })
    },
  })

  assert.equal(requestCount, 2)
  assert.deepEqual(result, {
    ok: false,
    stage: 'author',
    status: 200,
    detail: `The authenticated AMO account is not listed as a developer of ${addonId}.`,
    addonId,
  })
})

test('author-list permission failures stop before add-on detail access and omit account data', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => {
      requestCount += 1
      if (requestCount === 1) return jsonResponse(200, {})
      return jsonResponse(403, { detail: 'Permission denied', username: 'must-not-be-returned' })
    },
  })

  assert.equal(requestCount, 2)
  assert.deepEqual(result, {
    ok: false,
    stage: 'author',
    status: 403,
    detail: 'Permission denied',
    addonId,
  })
  assert.equal(JSON.stringify(result).includes('username'), false)
})

test('release-access check rejects a Mozilla-disabled or non-public listing', async () => {
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async url => {
      if (url.endsWith('/accounts/profile/')) return jsonResponse(200, {})
      if (url.endsWith('/addons/addon/?size=100')) return jsonResponse(200, { results: [{ guid: addonId }], next: null })
      return jsonResponse(200, {
        guid: addonId,
        status: 'disabled',
        is_disabled: true,
        is_disabled_by_mozilla: true,
        is_disabled_by_developer: false,
      })
    },
  })

  assert.deepEqual(result, {
    ok: false,
    stage: 'state',
    status: 200,
    detail: 'The AMO listing is not in an enabled public state.',
    addonId,
    addonState: 'disabled',
    isDisabled: true,
    isDisabledByMozilla: true,
    isDisabledByDeveloper: false,
  })
})

test('AMO profile authentication failure stops before author access', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => {
      requestCount += 1
      return jsonResponse(401, { detail: 'Error\u0000 decoding\u007f signature' })
    },
  })

  assert.equal(requestCount, 1)
  assert.deepEqual(result, { ok: false, stage: 'profile', status: 401, detail: 'Error decoding signature' })
})

test('author-list pagination cannot redirect authenticated requests outside the AMO API', async () => {
  let requestCount = 0
  const result = await checkAMOReleaseAccess({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async _url => {
      requestCount += 1
      if (requestCount === 1) return jsonResponse(200, {})
      return jsonResponse(200, { results: [], next: 'https://attacker.example/collect' })
    },
  })

  assert.equal(requestCount, 2)
  assert.deepEqual(result, {
    ok: false,
    stage: 'author',
    status: 200,
    detail: 'AMO returned an invalid author-list page.',
  })
})

test('AMO JWT rejects missing credentials', () => {
  assert.throws(() => createAMOProfileJwt('', 'secret', 1_800_000_000), /AMO_API_KEY is required/)
  assert.throws(() => createAMOProfileJwt('issuer', '', 1_800_000_000), /AMO_API_SECRET is required/)
  assert.throws(() => createAMOProfileJwt('issuer', 'secret', 1_800_000_000, ''), /JWT ID must be a non-empty string/)
})
