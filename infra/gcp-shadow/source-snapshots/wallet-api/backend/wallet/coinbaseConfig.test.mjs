import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'vitest'

const require = createRequire(import.meta.url)
const { coinbaseSecretReference, validateCoinbaseConfig } = require('./coinbaseConfig.cjs')

test('Coinbase GCP configuration accepts only a Secret Manager identifier and bounded fields', () => {
  assert.equal(coinbaseSecretReference({ PDAO_SECRET_BACKEND: 'google' }), '')
  assert.equal(coinbaseSecretReference({ PDAO_SECRET_BACKEND: 'google', COINBASE_OAUTH_SECRET_ID: 'pdao-wallet-coinbase-oauth' }), 'pdao-wallet-coinbase-oauth')
  const config = validateCoinbaseConfig({
    clientId: 'coinbase-client-id',
    clientSecret: 'a-secure-client-secret',
    encryptionKey: Buffer.alloc(32, 7).toString('base64'),
  })
  assert.equal(config.clientId, 'coinbase-client-id')
  assert.throws(() => validateCoinbaseConfig({ ...config, extra: 'forbidden' }), /Invalid Coinbase/)
  assert.throws(() => coinbaseSecretReference({ PDAO_SECRET_BACKEND: 'google', COINBASE_OAUTH_SECRET_ID: '../bad' }), /Invalid Coinbase/)
})
