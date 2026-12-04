'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')

const SECRET = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:(?:privatedao\/wallet\/[A-Za-z0-9/_+=.@-]+|pdao\/agent-exchange\/solana-rpc)-[A-Za-z0-9]{6}$/
const HELIUS_SECRET = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:(?:privatedao|pdao)\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/
const KEY = /^[A-Za-z0-9_-]{16,256}$/
const SHYFT_KEY = /^[\x21-\x7e]{1,512}$/
const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/
const LIMIT = 512 * 1024
let cached
let loading
let secrets

function fields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k))
}
function config(value = {}, extra = []) {
  return fields(value, ['commitment', ...extra]) && [undefined, 'confirmed', 'finalized'].includes(value.commitment)
}
function pubkey(key) { return typeof key === 'string' && PUBKEY.test(key) }
function unsignedV0(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 1644) return false
  const bytes = Buffer.from(encoded, 'base64')
  // The Trade inspector accepts exactly one unsigned signer slot on a v0 message.
  return bytes.toString('base64') === encoded && bytes.length >= 136 && bytes.length <= 1232 &&
    bytes[0] === 1 && bytes.subarray(1, 65).every(byte => byte === 0) && bytes[65] === 0x80 && bytes[66] === 1
}
function validParams(method, p = []) {
  if (!Array.isArray(p)) return false
  const [v, c] = p
  switch (method) {
    case 'getGenesisHash': return p.length === 0
    case 'getBlockHeight': return p.length <= 1 && config(v)
    case 'getBalance': case 'isBlockhashValid': return p.length <= 2 && pubkey(v) && config(c)
    case 'getMinimumBalanceForRentExemption': return p.length <= 2 && [0, 137, 165, 166, 170].includes(v) && config(c)
    case 'getMultipleAccounts': return p.length === 2 && Array.isArray(v) && v.length > 0 && v.length <= 4 && v.every(pubkey) &&
      config(c, ['encoding']) && c.encoding === 'base64'
    case 'getAccountInfo': return p.length === 2 && pubkey(v) && config(c, ['encoding', 'minContextSlot']) &&
      ['base64', 'jsonParsed'].includes(c.encoding) &&
      (c.minContextSlot === undefined || (Number.isSafeInteger(c.minContextSlot) && c.minContextSlot >= 0))
    case 'getSignatureStatuses': return p.length === 2 && Array.isArray(v) && v.length === 1 && typeof v[0] === 'string' &&
      SIGNATURE.test(v[0]) && fields(c, ['searchTransactionHistory']) && c.searchTransactionHistory === true
    case 'getTransaction': return p.length === 2 && typeof v === 'string' && SIGNATURE.test(v) && config(c, ['maxSupportedTransactionVersion', 'encoding']) &&
      c.commitment !== 'confirmed' && c.maxSupportedTransactionVersion === 0 && (c.encoding === undefined || c.encoding === 'json')
    case 'simulateTransaction': return p.length === 2 && unsignedV0(v) && config(c, ['encoding', 'innerInstructions', 'sigVerify', 'replaceRecentBlockhash']) &&
      c.commitment === 'confirmed' && c.encoding === 'base64' && c.innerInstructions === true &&
      [false, undefined].includes(c.sigVerify) && [false, undefined].includes(c.replaceRecentBlockhash)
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
async function credentials(arn) {
  if (!SECRET.test(arn)) throw Error()
  if (cached?.arn === arn && cached.until > Date.now()) return cached.keys
  if (loading?.arn === arn) return loading.promise
  const promise = loadKeys(arn)
  loading = { arn, promise }
  try { return await promise } finally { if (loading?.promise === promise) loading = undefined }
}
async function loadKeys(arn) {
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
  secrets ??= new SecretsManagerClient({})
  const readSecret = async secretArn => secrets.send(new GetSecretValueCommand({ SecretId: secretArn }), { abortSignal: AbortSignal.timeout(3000) })
  const parseSecret = secret => {
    let value
    try { value = JSON.parse(secret.SecretString) }
    catch {
      value = Object.create(null)
      for (const row of String(secret.SecretString ?? '').split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(row)
        if (!match) continue
        const raw = match[2]
        value[match[1]] = raw.length >= 2 && ((raw[0] === '"' && raw.at(-1) === '"') || (raw[0] === "'" && raw.at(-1) === "'"))
          ? raw.slice(1, -1) : raw.replace(/\s+#.*$/, '')
      }
    }
    return value
  }
  const secret = await readSecret(arn)
  const value = parseSecret(secret)
  const allowed = ['HELIUS_API_KEY', 'ALCHEMY_API_KEY', 'SHYFT_API_KEY', 'AGENT_GATEWAY_SOLANA_RPC_PRIMARY', 'AGENT_GATEWAY_SOLANA_WS_PRIMARY']
  if (!fields(value, allowed)) throw Error()
  let helius = value.HELIUS_API_KEY
  const alchemy = value.ALCHEMY_API_KEY
  const shyft = value.SHYFT_API_KEY
  const quicknode = value.AGENT_GATEWAY_SOLANA_RPC_PRIMARY
  if (helius !== undefined && (typeof helius !== 'string' || !KEY.test(helius))) throw Error()
  if (typeof alchemy !== 'string' || !KEY.test(alchemy)) throw Error()
  if (shyft !== undefined && (typeof shyft !== 'string' || !SHYFT_KEY.test(shyft))) throw Error()
  if (quicknode !== undefined) {
    if (typeof quicknode !== 'string') throw Error()
    const endpoint = new URL(quicknode)
    const supportedPath = endpoint.pathname === '/' || /^\/[A-Za-z0-9_-]{16,256}$/.test(endpoint.pathname)
    if (endpoint.protocol !== 'https:' || !/^[-a-z0-9]+\.solana-mainnet\.quiknode\.pro$/i.test(endpoint.hostname) ||
        !supportedPath || endpoint.search || endpoint.hash || endpoint.username || endpoint.password || endpoint.port) throw Error()
  }
  const heliusArn = process.env.HELIUS_SPR_SECRET_ARN
  if (helius === undefined && heliusArn) {
    if (!HELIUS_SECRET.test(heliusArn)) throw Error()
    const heliusSecret = parseSecret(await readSecret(heliusArn))
    if (!fields(heliusSecret, ['HELIUS_API_KEY']) || typeof heliusSecret.HELIUS_API_KEY !== 'string' ||
        !KEY.test(heliusSecret.HELIUS_API_KEY)) throw Error()
    helius = heliusSecret.HELIUS_API_KEY
  }
  const keys = { helius, quicknode, shyft, alchemy, sensitive: [helius, quicknode, shyft, alchemy].filter(Boolean) }
  cached = { arn, keys, until: Date.now() + 60_000 }
  return keys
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
    // Helius documents -32005 for HTTP 429. RPC errors at HTTP 200 are final.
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
async function jupiterRead(event, { issuer, identityIssuer, audience, reply }) {
  try { principalFromVerifiedAuthorizer(event, { issuer, identityIssuer, audience, publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS ?? '').split(',') }) }
  catch (e) {
    const reason = typeof e?.diagnosticCode === 'string' && /^auth_[a-z_]+$/.test(e.diagnosticCode)
      ? e.diagnosticCode : e.statusCode === 401 ? 'authentication_required' : 'auth_configuration_required'
    console.warn(JSON.stringify({ type: 'PDAO_WALLET_AUTH_DIAGNOSTIC', route: 'solana-rpc', reason }))
    return reply(e.statusCode === 401 ? 401 : 503, { error: 'trade_rpc_authorization_required' })
  }
  const request = parseRequest(event)
  if (!request) return reply(400, { error: 'trade_rpc_invalid_request' })
  let keys
  try { keys = await credentials(process.env.JUPITER_TRADE_RPC_SECRET_ARN) }
  catch { return reply(503, { error: 'trade_rpc_unavailable' }) }
  try {
    const providers = [
      ...(keys.helius ? [`https://mainnet.helius-rpc.com/?api-key=${keys.helius}`] : []),
      ...(keys.shyft ? [`https://rpc.shyft.to/?api_key=${encodeURIComponent(keys.shyft)}`] : []),
      ...(keys.quicknode ? [keys.quicknode] : []),
      `https://solana-mainnet.g.alchemy.com/v2/${keys.alchemy}`,
    ]
    let body
    for (let index = 0; index < providers.length; index++) {
      try { body = await providerRead(providers[index], request, keys); break }
      catch (e) {
        if (!(e instanceof TransportFailure || e instanceof RateLimited) || index === providers.length - 1) throw e
      }
    }
    return { ...reply(200, null), body }
  } catch (e) { return reply(e instanceof RateLimited ? 429 : 502, { error: 'trade_rpc_provider_unavailable' }) }
}

module.exports = { jupiterRead }
