'use strict'

const { getSecretString } = require('./secretStore.cjs')

const GOOGLE_SECRET_ID = /^[a-z][a-z0-9-]{1,254}$/

let cached
let expires = 0
let pending

function coinbaseSecretReference(env = process.env) {
  if (env.PDAO_SECRET_BACKEND === 'google') {
    const reference = env.COINBASE_OAUTH_SECRET_ID || ''
    if (!reference) return ''
    if (!GOOGLE_SECRET_ID.test(reference)) throw new Error('Invalid Coinbase registration reference')
    return reference
  }
  const reference = env.COINBASE_OAUTH_SECRET_ARN || ''
  if (!reference) return ''
  if (!/^arn:aws:secretsmanager:us-east-1:\d{12}:secret:privatedao\/wallet\/coinbase-oauth-[A-Za-z0-9]+$/.test(reference))
    throw new Error('Invalid Coinbase registration reference')
  return reference
}

function validateCoinbaseConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['clientId', 'clientSecret', 'encryptionKey'].includes(key)) ||
      typeof value.clientId !== 'string' || !/^[A-Za-z0-9_-]{10,256}$/.test(value.clientId) ||
      typeof value.clientSecret !== 'string' || value.clientSecret.length < 16 || value.clientSecret.length > 4096 ||
      typeof value.encryptionKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value.encryptionKey) ||
      Buffer.from(value.encryptionKey, 'base64').length !== 32) throw new Error('Invalid Coinbase registration')
  return { clientId: value.clientId, clientSecret: value.clientSecret, encryptionKey: value.encryptionKey }
}

async function getCoinbaseConfig() {
  const reference = coinbaseSecretReference()
  if (!reference) return {}
  if (cached && Date.now() < expires) return cached
  if (!pending) pending = (async () => {
    let value
    try { value = JSON.parse(await getSecretString(reference, { timeoutMs: 3000 })) }
    catch { throw new Error('Invalid Coinbase registration') }
    cached = validateCoinbaseConfig(value)
    expires = Date.now() + 60_000
    return cached
  })().finally(() => { pending = null })
  return pending
}

module.exports = { getCoinbaseConfig, coinbaseSecretReference, validateCoinbaseConfig }
