import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { checkAMOProfile, createAMOProfileJwt } from './amo-profile-check.mjs'

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

test('AMO profile JWT matches web-ext HS256 issuer, UTF-8 secret, and five-minute timestamps', () => {
  const key = 'issuer-for-test'
  const secret = 'secret-for-test'
  const issuedAt = 1_800_000_000
  const token = createAMOProfileJwt(key, secret, issuedAt)
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.')

  assert.deepEqual(decodePart(encodedHeader), { alg: 'HS256' })
  assert.deepEqual(decodePart(encodedPayload), { iss: key, iat: issuedAt, exp: issuedAt + 300 })
  const expectedSignature = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest('base64url')
  assert.equal(encodedSignature, expectedSignature)
})

test('AMO credential check uses a read-only profile request and never returns profile fields', async () => {
  let request
  const result = await checkAMOProfile({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async (url, options) => {
      request = { url, options }
      return { ok: true, status: 200 }
    },
  })

  assert.equal(request.url, 'https://addons.mozilla.org/api/v5/accounts/profile/')
  assert.equal(request.options.method, 'GET')
  assert.match(request.options.headers.Authorization, /^JWT [^.]+\.[^.]+\.[^.]+$/)
  assert.deepEqual(result, { ok: true, status: 200 })
})

test('AMO profile check returns only a bounded provider error detail on rejection', async () => {
  const result = await checkAMOProfile({
    apiKey: 'issuer-for-test',
    apiSecret: 'secret-for-test',
    issuedAt: 1_800_000_000,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ detail: 'Error\u0000 decoding\u007f signature', username: 'must-not-be-returned' }),
    }),
  })

  assert.deepEqual(result, { ok: false, status: 401, detail: 'Error decoding signature' })
  assert.equal(JSON.stringify(result).includes('username'), false)
})

test('AMO profile JWT rejects missing credentials', () => {
  assert.throws(() => createAMOProfileJwt('', 'secret', 1_800_000_000), /AMO_API_KEY is required/)
  assert.throws(() => createAMOProfileJwt('issuer', '', 1_800_000_000), /AMO_API_SECRET is required/)
})
