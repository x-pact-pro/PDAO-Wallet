'use strict'

const { getSecretString, validSecretReference } = require('./secretStore.cjs')

// One wallet-owned Alchemy credential serves the EVM and Solana read paths.
// Keep the old variable name as a compatibility fallback during deployment.
const ARN = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:(?:privatedao|pdao)\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$|^arn:aws:secretsmanager:us-east-1:\d{12}:secret:pdao\/agent-exchange\/solana-rpc-[A-Za-z0-9]{6}$/
const API_KEY = /^[A-Za-z0-9_-]{16,256}$/
const FIELDS = [
  'ALCHEMY_API_KEY',
  'HELIUS_API_KEY',
  'SHYFT_API_KEY',
  'AGENT_GATEWAY_SOLANA_RPC_PRIMARY',
  'AGENT_GATEWAY_SOLANA_WS_PRIMARY',
]

let client
let cached
let loading

function secretArn() {
  const google = process.env.PDAO_SECRET_BACKEND === 'google'
  const arn = google
    ? process.env.ALCHEMY_RPC_SECRET_ID || process.env.JUPITER_TRADE_RPC_SECRET_ID || ''
    : process.env.ALCHEMY_RPC_SECRET_ARN || process.env.JUPITER_TRADE_RPC_SECRET_ARN || ''
  if (google ? !validSecretReference(arn) : !ARN.test(arn)) throw Error('Alchemy secret is not configured')
  return arn
}

async function loadAlchemyKey(arn) {
  let values
  try { values = JSON.parse(await getSecretString(arn, { timeoutMs: 3000 })) }
  catch { throw Error('Alchemy secret is invalid') }
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(key => !FIELDS.includes(key)) ||
      typeof values.ALCHEMY_API_KEY !== 'string' || !API_KEY.test(values.ALCHEMY_API_KEY)) {
    throw Error('Alchemy secret is invalid')
  }

  cached = { arn, key: values.ALCHEMY_API_KEY, until: Date.now() + 60_000 }
  return cached.key
}

async function getAlchemyApiKey() {
  const arn = secretArn()
  if (cached?.arn === arn && cached.until > Date.now()) return cached.key
  if (loading?.arn === arn) return loading.promise

  const promise = loadAlchemyKey(arn)
  loading = { arn, promise }
  try { return await promise }
  finally { if (loading?.promise === promise) loading = undefined }
}

module.exports = { getAlchemyApiKey }

