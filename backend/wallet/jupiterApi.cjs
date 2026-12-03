'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')

const SECRET = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:privatedao\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/
const KEY = /^jup_[A-Za-z0-9_-]{8,200}$/
const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SIGNED_TX = /^[A-Za-z0-9+/]+={0,2}$/
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/
const LIMIT = 256 * 1024
let cached
let loading
let secrets

function fields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k))
}
function loadBody(event) {
  if (event.isBase64Encoded || event.rawQueryString || Object.keys(event.queryStringParameters ?? {}).length ||
      typeof event.body !== 'string' || Buffer.byteLength(event.body) > 16_384) return null
  try { const body = JSON.parse(event.body); return fields(body, ['action', 'query', 'signedTransaction', 'requestId']) ? body : null }
  catch { return null }
}
function orderQuery(value) {
  if (typeof value !== 'string' || value.length > 4096) return false
  const params = new URLSearchParams(value)
  const allowed = new Set(['inputMint', 'outputMint', 'amount', 'taker', 'slippageBps', 'excludeRouters',
    'excludeDexes', 'maxSupportedTransactionVersion', 'priorityFeeLamports', 'broadcastFeeType'])
  const seen = new Set()
  for (const [key, val] of params) {
    if (!allowed.has(key) || seen.has(key) || !val || val.length > 256) return false
    seen.add(key)
  }
  const input = params.get('inputMint'), output = params.get('outputMint'), amount = params.get('amount')
  if (!PUBKEY.test(input ?? '') || !PUBKEY.test(output ?? '') || input === output ||
      !/^[1-9]\d{0,19}$/.test(amount ?? '')) return false
  const taker = params.get('taker')
  if (taker !== null && !PUBKEY.test(taker)) return false
  const slippage = params.get('slippageBps')
  if (slippage !== null && !/^(0|[1-9]\d{0,4})$/.test(slippage)) return false
  const maxVersion = params.get('maxSupportedTransactionVersion')
  if (maxVersion !== null && maxVersion !== '0') return false
  const priority = params.get('priorityFeeLamports')
  if (priority !== null && !/^(0|[1-9]\d{0,9})$/.test(priority)) return false
  const feeType = params.get('broadcastFeeType')
  if (feeType !== null && feeType !== 'maxCap') return false
  const routers = params.get('excludeRouters')
  if (routers !== null && !/^(jupiterz|dflow|okx)(,(jupiterz|dflow|okx))*$/.test(routers)) return false
  const dexes = params.get('excludeDexes')
  if (dexes !== null && !/^[A-Za-z0-9 ,_-]{1,128}$/.test(dexes)) return false
  return true
}
function validRequest(body) {
  if (!body) return false
  if (body.action === 'order') return Object.keys(body).sort().join(',') === 'action,query' && orderQuery(body.query)
  if (body.action === 'execute') {
    if (Object.keys(body).sort().join(',') !== 'action,requestId,signedTransaction' ||
        typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId) ||
        typeof body.signedTransaction !== 'string' || body.signedTransaction.length > 16_384 ||
        !SIGNED_TX.test(body.signedTransaction)) return false
    const bytes = Buffer.from(body.signedTransaction, 'base64')
    return bytes.length >= 65 && bytes.length <= 1232 && bytes.toString('base64') === body.signedTransaction
  }
  return false
}
async function credentials(arn) {
  if (!SECRET.test(arn)) throw Error()
  if (cached?.arn === arn && cached.until > Date.now()) return cached.key
  if (loading?.arn === arn) return loading.promise
  const promise = loadKey(arn)
  loading = { arn, promise }
  try { return await promise } finally { if (loading?.promise === promise) loading = undefined }
}
async function loadKey(arn) {
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
  secrets ??= new SecretsManagerClient({})
  const secret = await secrets.send(new GetSecretValueCommand({ SecretId: arn }), { abortSignal: AbortSignal.timeout(3000) })
  const value = JSON.parse(secret.SecretString)
  if (!fields(value, ['JUP_API']) || typeof value.JUP_API !== 'string' || !KEY.test(value.JUP_API)) throw Error()
  cached = { arn, key: value.JUP_API, until: Date.now() + 60_000 }
  return value.JUP_API
}
async function readText(response, key) {
  if (!response.body || Number(response.headers.get('content-length')) > LIMIT) {
    await response.body?.cancel(); throw Error()
  }
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > LIMIT) throw Error()
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks, size).toString('utf8')
  if (raw.includes(key)) throw Error()
  return raw
}
async function proxy(event, { issuer, identityIssuer, audience, reply }) {
  try {
    principalFromVerifiedAuthorizer(event, {
      issuer, identityIssuer, audience,
      publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS ?? '').split(',').map(id => id.trim()),
    })
  } catch (e) {
    const reason = typeof e?.diagnosticCode === 'string' && /^auth_[a-z_]+$/.test(e.diagnosticCode)
      ? e.diagnosticCode : e.statusCode === 401 ? 'authentication_required' : 'auth_configuration_required'
    console.warn(JSON.stringify({ type: 'PDAO_WALLET_AUTH_DIAGNOSTIC', route: 'jupiter', reason }))
    return reply(e.statusCode === 401 ? 401 : 503, { error: 'jupiter_authorization_required' })
  }

  const body = loadBody(event)
  if (!validRequest(body)) return reply(400, { error: 'jupiter_invalid_request' })
  let key
  try { key = await credentials(process.env.JUPITER_API_SECRET_ARN) }
  catch { return reply(503, { error: 'jupiter_unavailable' }) }

  const url = body.action === 'order'
    ? `https://api.jup.ag/swap/v2/order?${body.query}`
    : 'https://api.jup.ag/swap/v2/execute'
  const init = body.action === 'order'
    ? { method: 'GET', headers: { accept: 'application/json', 'x-api-key': key } }
    : { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ signedTransaction: body.signedTransaction, requestId: body.requestId }) }
  let upstream
  try {
    upstream = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000), redirect: 'manual', credentials: 'omit' })
  } catch { return reply(502, { error: 'jupiter_provider_unavailable' }) }
  try {
    const contentType = upstream.headers.get('content-type') ?? ''
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      await upstream.body?.cancel()
      return reply(502, { error: 'jupiter_provider_unavailable' })
    }
    const responseBody = await readText(upstream, key)
    return { ...reply(upstream.status, null), body: responseBody }
  } catch { return reply(502, { error: 'jupiter_provider_unavailable' }) }
}

module.exports = { proxy }
