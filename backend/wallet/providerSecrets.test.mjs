import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'vitest'

const require = createRequire(import.meta.url)
const { getAlchemyApiKey } = require('./providerSecrets.cjs')

test('Alchemy credentials load from Google Secret Manager without exposing the key in a URL', async () => {
  const originalFetch = globalThis.fetch
  const original = {
    backend: process.env.PDAO_SECRET_BACKEND,
    project: process.env.GOOGLE_CLOUD_PROJECT,
    secret: process.env.ALCHEMY_RPC_SECRET_ID,
  }
  const calls = []
  process.env.PDAO_SECRET_BACKEND = 'google'
  process.env.GOOGLE_CLOUD_PROJECT = 'project-52027130-6ebb-40a9-b1a'
  process.env.ALCHEMY_RPC_SECRET_ID = 'pdao-wallet-alchemy-rpc'
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (String(url).startsWith('http://metadata.google.internal/')) {
      assert.equal(options.headers['Metadata-Flavor'], 'Google')
      return Response.json({ access_token: 'fixture-access-token' })
    }
    assert.match(String(url), /secretmanager\.googleapis\.com\/v1\/projects\/project-52027130-6ebb-40a9-b1a\/secrets\/pdao-wallet-alchemy-rpc\/versions\/latest:access$/)
    assert.equal(options.headers.authorization, 'Bearer fixture-access-token')
    const payload = Buffer.from(JSON.stringify({ ALCHEMY_API_KEY: 'fixture_alchemy_key_123456' })).toString('base64')
    return Response.json({ payload: { data: payload } })
  }
  try {
    assert.equal(await getAlchemyApiKey(), 'fixture_alchemy_key_123456')
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => !call.url.includes('fixture_alchemy_key_123456')))
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(original)) {
      const name = key === 'backend' ? 'PDAO_SECRET_BACKEND' : key === 'project' ? 'GOOGLE_CLOUD_PROJECT' : 'ALCHEMY_RPC_SECRET_ID'
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('Google Secret Manager rejects an invalid Alchemy secret id before network access', async () => {
  const originalBackend = process.env.PDAO_SECRET_BACKEND
  const originalSecret = process.env.ALCHEMY_RPC_SECRET_ID
  process.env.PDAO_SECRET_BACKEND = 'google'
  process.env.ALCHEMY_RPC_SECRET_ID = '../invalid'
  try {
    await assert.rejects(getAlchemyApiKey(), /not configured/)
  } finally {
    if (originalBackend === undefined) delete process.env.PDAO_SECRET_BACKEND
    else process.env.PDAO_SECRET_BACKEND = originalBackend
    if (originalSecret === undefined) delete process.env.ALCHEMY_RPC_SECRET_ID
    else process.env.ALCHEMY_RPC_SECRET_ID = originalSecret
  }
})
