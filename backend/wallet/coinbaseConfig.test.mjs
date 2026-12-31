import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'vitest'

const require = createRequire(import.meta.url)
const { coinbaseSecretReference, validateCoinbaseConfig } = require('./coinbaseConfig.cjs')

test('Coinbase registration selects a bounded provider-specific secret reference', () => {
  assert.equal(coinbaseSecretReference({ PDAO_SECRET_BACKEND: 'google' }), '')
  assert.equal(coinbaseSecretReference({
    PDAO_SECRET_BACKEND: 'google',
    COINBASE_OAUTH_SECRET_ID: 'pdao-wallet-coinbase-oauth',
  }), 'pdao-wallet-coinbase-oauth')
  assert.equal(coinbaseSecretReference({
    COINBASE_OAUTH_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/coinbase-oauth-ABC123',
  }), 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/coinbase-oauth-ABC123')
  assert.throws(() => coinbaseSecretReference({
    PDAO_SECRET_BACKEND: 'google', COINBASE_OAUTH_SECRET_ID: '../bad',
  }), /Invalid Coinbase/)
})

test('Coinbase registration accepts only the required bounded secret fields', () => {
  const config = validateCoinbaseConfig({
    clientId: 'coinbase-client-id',
    clientSecret: 'a-secure-client-secret',
    encryptionKey: Buffer.alloc(32, 7).toString('base64'),
  })
  assert.equal(config.clientId, 'coinbase-client-id')
  assert.throws(() => validateCoinbaseConfig({ ...config, extra: 'forbidden' }), /Invalid Coinbase/)
})
