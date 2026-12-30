'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')
const { getAlchemyApiKey } = require('./providerSecrets.cjs')
const { consumePublicTradeRateLimit } = require('./publicTradeRateLimit.cjs')

const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/
const SPR_POOL_PROGRAM = 'ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW'
const LIMIT = 512 * 1024
function fields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k))
}
function config(value = {}, extra = []) {
  return fields(value, ['commitment', ...extra]) && [undefined, 'confirmed', 'finalized'].includes(value.commitment)
}
function pubkey(key) { return typeof key === 'string' && PUBKEY.test(key) }
function transactionSignatures(encoded, { allPresent = false, exactlyOneMissing = false } = {}) {
  if (typeof encoded !== 'string' || encoded.length > 1644) return false
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded || bytes.length > 1232 || !Number.isInteger(bytes[0]) || bytes[0] < 1 || bytes[0] > 2) return false
  const messageOffset = 1 + 64 * bytes[0]
  if (messageOffset >= bytes.length) return false
  const first = bytes[messageOffset]
  const versioned = (first & 0x80) !== 0
  const version = first & 0x7f
  if (versioned && (version > 1 || messageOffset + 1 >= bytes.length)) return false
  const requiredSignatures = versioned ? bytes[messageOffset + 1] : first
  if (requiredSignatures !== bytes[0]) return false
  let present = 0, missing = 0
  for (let offset = 1; offset < messageOffset; offset += 64) {
    if (bytes.subarray(offset, offset + 64).every(byte => byte === 0)) missing++
    else present++
  }
  if (allPresent) return missing === 0
  if (exactlyOneMissing) return missing === 1 && present > 0
  return missing === bytes[0]
}
const unsignedV0 = encoded => transactionSignatures(encoded) && Buffer.from(encoded, 'base64')[65] === 0x80 && Buffer.from(encoded, 'base64')[0] === 1
const signedTransaction = encoded => transactionSignatures(encoded, { allPresent: true })
const partiallySignedTransaction = encoded => transactionSignatures(encoded, { exactlyOneMissing: true })
function slot(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0)
}
function sprAssetRegistryQuery(program, options) {
  if (program !== SPR_POOL_PROGRAM || !fields(options, ['commitment', 'encoding', 'filters']) ||
      !['confirmed', 'finalized'].includes(options.commitment) || options.encoding !== 'base64' ||
      !Array.isArray(options.filters) || options.filters.length !== 2) return false
  const [size, discriminator] = options.filters
  return fields(size, ['dataSize']) && size.dataSize === 48 &&
    fields(discriminator, ['memcmp']) && fields(discriminator.memcmp, ['offset', 'encoding', 'bytes']) &&
    discriminator.memcmp.offset === 0 && discriminator.memcmp.encoding === 'base64' && discriminator.memcmp.bytes === 'BQ=='
}
function validParams(method, p = []) {
  if (!Array.isArray(p)) return false
  const [v, c] = p
  switch (method) {
    case 'getGenesisHash': return p.length === 0
    case 'getSlot': return p.length <= 1 && config(v)
    case 'getBlockTime': return p.length === 1 && Number.isSafeInteger(v) && v >= 0
    case 'getBlockHeight': return p.length <= 1 && config(v, ['minContextSlot']) && slot(v?.minContextSlot)
    case 'getLatestBlockhash': return p.length <= 1 && config(v, ['minContextSlot']) && slot(v?.minContextSlot)
    case 'getFeeForMessage': return p.length === 2 && typeof v === 'string' && v.length > 0 && v.length <= 1644 &&
      Buffer.from(v, 'base64').toString('base64') === v && config(c, ['minContextSlot']) && slot(c.minContextSlot)
    case 'getBalance': case 'isBlockhashValid': return p.length <= 2 && pubkey(v) && config(c, ['minContextSlot']) && slot(c.minContextSlot)
    case 'getMinimumBalanceForRentExemption': return p.length <= 2 && [0, 9, 137, 165, 166, 170, 428].includes(v) && config(c)
    case 'getMultipleAccounts': return p.length === 2 && Array.isArray(v) && v.length > 0 && v.length <= 10 && v.every(pubkey) &&
      config(c, ['encoding', 'minContextSlot']) && c.encoding === 'base64' && slot(c.minContextSlot)
    case 'getProgramAccounts': return p.length === 2 && sprAssetRegistryQuery(v, c)
    case 'getAccountInfo': return p.length === 2 && pubkey(v) && config(c, ['encoding', 'minContextSlot']) &&
      ['base64', 'jsonParsed'].includes(c.encoding) &&
      (c.minContextSlot === undefined || (Number.isSafeInteger(c.minContextSlot) && c.minContextSlot >= 0))
    case 'getSignatureStatuses': return p.length === 2 && Array.isArray(v) && v.length === 1 && typeof v[0] === 'string' &&
      SIGNATURE.test(v[0]) && fields(c, ['searchTransactionHistory']) && c.searchTransactionHistory === true
    case 'getTransaction': return p.length === 2 && typeof v === 'string' && SIGNATURE.test(v) && config(c, ['maxSupportedTransactionVersion', 'encoding']) &&
      c.commitment !== 'confirmed' && [0, 1].includes(c.maxSupportedTransactionVersion) && (c.encoding === undefined || ['json', 'base64'].includes(c.encoding))
    case 'simulateTransaction': {
      if (p.length !== 2 || !config(c, ['encoding', 'innerInstructions', 'sigVerify', 'replaceRecentBlockhash', 'minContextSlot']) ||
          c.encoding !== 'base64' || ![true, undefined].includes(c.innerInstructions) ||
          ![false, undefined].includes(c.replaceRecentBlockhash) || !slot(c.minContextSlot)) return false
      if (c.sigVerify === true) return ['confirmed', 'finalized'].includes(c.commitment) && signedTransaction(v)
      return c.commitment === 'confirmed' && (unsignedV0(v) || partiallySignedTransaction(v)) && [false, undefined].includes(c.sigVerify)
    }
    case 'sendTransaction': return p.length === 2 && signedTransaction(v) &&
      fields(c, ['encoding', 'skipPreflight', 'preflightCommitment', 'maxRetries', 'minContextSlot']) &&
      c.encoding === 'base64' && c.skipPreflight === false &&
      ['confirmed', 'finalized'].includes(c.preflightCommitment) &&
      Number.isSafeInteger(c.maxRetries) && c.maxRetries >= 0 && c.maxRetries <= 2 && slot(c.minContextSlot)
    default: return false
  }
}
function parseRequest(event) {
  if (event.isBase64Encoded || event.rawQueryString || Object.keys(event.queryStringParameters ?? {}).length ||
      typeof event.body !== 'string' || Buffer.byteLength(event.body) > 4096) return null
  try {
    const r = JSON.parse(event.body)
    if (!fields(r, ['jsonrpc', 'id', 'method', 'params']) || r.jsonrpc !== '2.0' ||
        !(Number.isSafeInteger(r.id) || (typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.id))) || !validParams(r.method, r.params)) return null
    // The SDK omits the default finalized commitment. Bind it explicitly for original receipts.
    if (r.method === 'getTransaction') r.params[1].commitment = 'finalized'
    // Re-encode the validated object. Upstream sees exactly one interpreted method.
    return { jsonrpc: '2.0', id: r.id, method: r.method, params: r.params ?? [] }
  } catch { return null }
}
class TransportFailure extends Error {}
class RateLimited extends Error {}
async function readText(response) {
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
  return Buffer.concat(chunks, size).toString('utf8')
}
async function providerRead(url, request, keys) {
  let response
  try {
    response = await fetch(url, { method: 'POST', body: JSON.stringify(request), headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(6000), redirect: 'manual', credentials: 'omit' })
  } catch { throw new TransportFailure() }
  if (response.status !== 429 && !response.ok) { await response.body?.cancel(); throw Error() }
  // A truncated transport is distinct from a complete but invalid provider reply.
  let raw = ''
  try { if (response.body) raw = await readText(response) }
  catch (e) {
    if (e?.name === 'TypeError' || e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new TransportFailure()
    throw e
  }
  let body
  try { body = JSON.parse(raw) } catch { if (response.status === 429) throw new RateLimited(); throw Error() }
  const rpc = body?.jsonrpc === '2.0'
  if (response.status === 429) {
    // Alchemy may return -32005 when its request budget is exhausted.
    const rateError = [429, -32005, -32429].includes(body?.error?.code) && !body.error?.data?.err
    if (!rpc || (!Object.hasOwn(body, 'result') && (!body.error || rateError))) throw new RateLimited()
  }
  if (!rpc || body.id !== request.id || Object.hasOwn(body, 'result') === Object.hasOwn(body, 'error')) throw Error()
  if (body.error) {
    if (!Number.isSafeInteger(body.error.code)) throw Error()
    return JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: body.error.code, message: 'Trade RPC request failed.' } })
  }
  if (!fields(body, ['jsonrpc', 'id', 'result']) || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw Error()
  const decoded = JSON.stringify(body)
  if (keys.sensitive.some(key => raw.includes(key) || decoded.includes(key))) throw Error()
  // Preserve u64 JSON number tokens and bank evidence, including result.value.err, byte for byte.
  return raw
}
async function jupiterTradeRpc(event, { issuer, identityIssuer, audience, reply, allowAnonymous = false, db }) {
  const request = parseRequest(event)
  if (!request) return reply(400, { error: 'trade_rpc_invalid_request' })
  if (allowAnonymous) {
    const limit = await consumePublicTradeRateLimit(event, Date.now(), db)
    if (limit.state === 'limited') return reply(429, { error: 'trade_rpc_rate_limited' })
    if (limit.state !== 'allowed') return reply(503, { error: 'trade_rpc_public_route_unavailable' })
  } else {
    try { principalFromVerifiedAuthorizer(event, { issuer, identityIssuer, audience, publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS ?? '').split(',') }) }
    catch (e) {
      const reason = typeof e?.diagnosticCode === 'string' && /^auth_[a-z_]+$/.test(e.diagnosticCode)
        ? e.diagnosticCode : e.statusCode === 401 ? 'authentication_required' : 'auth_configuration_required'
      console.warn(JSON.stringify({ type: 'PDAO_WALLET_AUTH_DIAGNOSTIC', route: 'solana-rpc', reason }))
      return reply(e.statusCode === 401 ? 401 : 503, { error: 'trade_rpc_authorization_required' })
    }
  }
  let alchemy
  try { alchemy = await getAlchemyApiKey() }
  catch { return reply(503, { error: 'trade_rpc_unavailable' }) }
  try {
    const keys = { alchemy, sensitive: [alchemy] }
    const url = `https://solana-mainnet.g.alchemy.com/v2/${alchemy}`
    const body = await providerRead(url, request, keys)
    return { ...reply(200, null), body }
  } catch (e) { return reply(e instanceof RateLimited ? 429 : 502, { error: 'trade_rpc_provider_unavailable' }) }
}

module.exports = { jupiterTradeRpc }

