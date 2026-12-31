'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')
const { consumePublicTradeRateLimit } = require('./publicTradeRateLimit.cjs')
const { getSecretString, validSecretReference } = require('./secretStore.cjs')
const { isPdaoChristmasSwapOfferActive, PDAO_JUPITER_STANDARD_FEE_BPS } = require('./pdaoSwapFeePolicy.cjs')

const SECRET = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:privatedao\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/
const JUPITER_KEY = /^jup_[A-Za-z0-9_-]{8,200}$/
const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const LIMIT = 512 * 1024
let cachedJupiter
let loadingJupiter
let recentTokensCache
let tokenMetadataCache = new Map()

function fields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k))
}
function loadBody(event) {
  if (event.isBase64Encoded || event.rawQueryString || Object.keys(event.queryStringParameters ?? {}).length ||
      typeof event.body !== 'string' || Buffer.byteLength(event.body) > 16_384) return null
  try { const body = JSON.parse(event.body); return fields(body, ['action', 'query']) ? body : null }
  catch { return null }
}
function orderQuery(value, { build, now = Date.now() }) {
  if (typeof value !== 'string' || value.length > 4096) return false
  const params = new URLSearchParams(value)
  const allowed = new Set(['inputMint', 'outputMint', 'amount', 'taker', 'slippageBps', 'excludeDexes',
    ...(build ? ['computeUnitPricePercentile', 'platformFeeBps', 'feeAccount', 'pdaoChristmasOffer'] : [])])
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
  if (slippage !== null && !(build && slippage === 'rtse') &&
      (!/^(0|[1-9]\d{0,3})$/.test(slippage) || Number(slippage) > 9990)) return false
  const dexes = params.get('excludeDexes')
  if (dexes !== null && !/^[A-Za-z0-9 ,_-]{1,128}$/.test(dexes)) return false
  const percentile = params.get('computeUnitPricePercentile')
  if (percentile !== null && !['medium', 'high', 'veryHigh'].includes(percentile)) return false
  const platformFeeBps = params.get('platformFeeBps'), feeAccount = params.get('feeAccount')
  if (build !== (taker !== null)) return false
  if (build) {
    const christmasOffer = params.get('pdaoChristmasOffer')
    if (christmasOffer !== null && christmasOffer !== '1') return false
    const expectedFee = christmasOffer === '1' && isPdaoChristmasSwapOfferActive(now) ? 0 : PDAO_JUPITER_STANDARD_FEE_BPS
    const validFee = christmasOffer === '1'
      ? platformFeeBps === String(expectedFee) && (expectedFee === 0 ? feeAccount === null : PUBKEY.test(feeAccount ?? ''))
      : platformFeeBps === String(PDAO_JUPITER_STANDARD_FEE_BPS) && PUBKEY.test(feeAccount ?? '')
    if (percentile === null || slippage === null || !validFee) return false
  }
  return true
}
function validRequest(body, now = Date.now()) {
  if (!body) return false
  if (body.action === 'order' || body.action === 'build')
    return Object.keys(body).sort().join(',') === 'action,query' && orderQuery(body.query, { build: body.action === 'build', now })
  if (body.action === 'token-search') return Object.keys(body).sort().join(',') === 'action,query' &&
    typeof body.query === 'string' && body.query.length >= 1 && body.query.length <= 64 &&
    /^[\p{L}\p{M}\p{N}$ _.-]+$/u.test(body.query) && !/^\s|\s$/.test(body.query)
  if (body.action === 'token-recent') return Object.keys(body).sort().join(',') === 'action'
  return false
}
async function jupiterCredentials(reference) {
  if (process.env.PDAO_SECRET_BACKEND === 'google'
    ? !validSecretReference(reference)
    : !SECRET.test(reference)) throw Error()
  if (cachedJupiter?.arn === reference && cachedJupiter.until > Date.now()) return cachedJupiter.key
  if (loadingJupiter?.arn === reference) return loadingJupiter.promise
  const promise = loadKey(reference)
  loadingJupiter = { arn: reference, promise }
  try { return await promise } finally { if (loadingJupiter?.promise === promise) loadingJupiter = undefined }
}
async function loadKey(reference) {
  const value = JSON.parse(await getSecretString(reference, { timeoutMs: 3000 }))
  if (!fields(value, ['JUP_API']) || typeof value.JUP_API !== 'string' || !JUPITER_KEY.test(value.JUP_API)) throw Error()
  cachedJupiter = { arn: reference, key: value.JUP_API, until: Date.now() + 60_000 }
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
function tokenListResult(raw, { recent = false } = {}) {
  let body
  try { body = JSON.parse(raw) } catch { throw Error() }
  if (!Array.isArray(body) || body.length > 100) throw Error()
  const tokens = []
  for (const item of body) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || !PUBKEY.test(item.id) ||
        typeof item.name !== 'string' || item.name.length < 1 || item.name.length > 100 ||
        typeof item.symbol !== 'string' || item.symbol.length < 1 || item.symbol.length > 32 ||
        !Number.isInteger(item.decimals) || item.decimals < 0 || item.decimals > 255) continue
    const token = { address: item.id, name: item.name.replace(/[\u0000-\u001f\u007f]/g, '').trim(),
      symbol: item.symbol.replace(/[\u0000-\u001f\u007f]/g, '').trim(), decimals: item.decimals }
    if (!token.name || !token.symbol) continue
    if (typeof item.icon === 'string' && item.icon.length <= 1024 &&
        /^https:\/\/(?:static|img)\.jup\.ag\/[A-Za-z0-9/_?&=.%+-]+$/.test(item.icon) ||
        typeof item.icon === 'string' && item.icon.length <= 1024 &&
        /^https:\/\/static\.datapi\.jup\.ag\/[A-Za-z0-9/_?&=.%+-]+$/.test(item.icon))
      token.image = item.icon
    if ((typeof item.usdPrice === 'number' || typeof item.usdPrice === 'string') &&
        /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(String(item.usdPrice)) &&
        Number.isFinite(Number(item.usdPrice)) && Number(item.usdPrice) > 0 && Number(item.usdPrice) <= 1e12)
      token.priceUsd = Number(item.usdPrice)
    if (typeof item.isVerified === 'boolean') token.verified = item.isVerified
    if (Number.isFinite(item.organicScore) && item.organicScore >= 0 && item.organicScore <= 100)
      token.organicScore = item.organicScore
    if (typeof item.organicScoreLabel === 'string' &&
        ['high', 'medium', 'low', 'unknown'].includes(item.organicScoreLabel.toLowerCase()))
      token.organicScoreLabel = item.organicScoreLabel.toLowerCase()
    if (item.audit && typeof item.audit === 'object' && !Array.isArray(item.audit)) {
      const audit = {}
      for (const field of ['mintAuthorityDisabled', 'freezeAuthorityDisabled', 'topHoldersPercentage', 'isSus'])
        if (typeof item.audit[field] === 'boolean' ||
            field === 'topHoldersPercentage' && Number.isFinite(item.audit[field]) &&
            item.audit[field] >= 0 && item.audit[field] <= 100)
          audit[field] = item.audit[field]
      if (Object.keys(audit).length) token.audit = audit
    }
    if (recent) token.recent = true
    tokens.push(token)
    if (tokens.length === (recent ? 50 : 100)) break
  }
  return tokens
}
async function lookupTokenMetadata(mints) {
  if (!Array.isArray(mints) || mints.length > 100 ||
      mints.some(mint => typeof mint !== 'string' || !PUBKEY.test(mint))) throw Error()
  const unique = [...new Set(mints)]
  const result = new Map()
  const pending = []
  for (const mint of unique) {
    const cachedToken = tokenMetadataCache.get(mint)
    if (cachedToken?.until > Date.now()) result.set(mint, cachedToken.token)
    else {
      tokenMetadataCache.delete(mint)
      pending.push(mint)
    }
  }
  if (!pending.length) return result

  const key = await jupiterCredentials(process.env.PDAO_SECRET_BACKEND === 'google'
    ? process.env.JUPITER_API_SECRET_ID
    : process.env.JUPITER_API_SECRET_ARN)
  const url = `https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(pending.join(','))}`
  let upstream
  try {
    upstream = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'x-api-key': key },
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
      credentials: 'omit',
    })
  } catch { throw Error() }
  const contentType = upstream.headers.get('content-type') ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType) ||
      upstream.status < 200 || upstream.status >= 300) {
    await upstream.body?.cancel()
    throw Error()
  }
  const tokens = tokenListResult(await readText(upstream, key))
  const requested = new Set(pending)
  const expiresAt = Date.now() + 24 * 60 * 60_000
  for (const token of tokens) {
    if (!requested.has(token.address)) continue
    result.set(token.address, token)
    tokenMetadataCache.set(token.address, { token, until: expiresAt })
  }
  if (tokenMetadataCache.size > 10_000) {
    for (const [mint, value] of tokenMetadataCache) {
      if (value.until <= Date.now()) tokenMetadataCache.delete(mint)
      if (tokenMetadataCache.size <= 10_000) break
    }
  }
  return result
}
async function proxy(event, { issuer, identityIssuer, audience, reply, allowAnonymous = false, db }) {
  const body = loadBody(event)
  const feePolicyCapturedAt = Date.now()
  const buildParams = body?.action === 'build' && typeof body.query === 'string' ? new URLSearchParams(body.query) : null
  if (buildParams?.get('pdaoChristmasOffer') === '1') {
    const expectedFeeBps = isPdaoChristmasSwapOfferActive(feePolicyCapturedAt) ? 0 : PDAO_JUPITER_STANDARD_FEE_BPS
    if (buildParams.get('platformFeeBps') !== String(expectedFeeBps))
      return reply(409, { error: 'jupiter_fee_policy_refresh_quote', platformFeeBps: expectedFeeBps })
  }
  if (!validRequest(body, feePolicyCapturedAt)) return reply(400, { error: 'jupiter_invalid_request' })
  if (allowAnonymous) {
    const limit = await consumePublicTradeRateLimit(event, Date.now(), db)
    if (limit.state === 'limited') return reply(429, { error: 'jupiter_rate_limited' })
    if (limit.state !== 'allowed') return reply(503, { error: 'jupiter_public_route_unavailable' })
  } else {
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
  }
  const tokenRecent = body.action === 'token-recent'
  if (tokenRecent && recentTokensCache?.until > Date.now())
    return reply(200, recentTokensCache.body)
  const tokenSearch = body.action === 'token-search'
  const tokenAction = tokenSearch || tokenRecent
  let key
  let url
  let headers
  if (tokenAction) {
    try { key = await jupiterCredentials(process.env.PDAO_SECRET_BACKEND === 'google'
      ? process.env.JUPITER_API_SECRET_ID
      : process.env.JUPITER_API_SECRET_ARN) }
    catch { return reply(503, { error: 'token_metadata_unavailable' }) }
    url = tokenSearch
      ? `https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(body.query)}`
      : 'https://api.jup.ag/tokens/v2/recent'
    headers = { accept: 'application/json', 'x-api-key': key }
  } else {
    try { key = await jupiterCredentials(process.env.PDAO_SECRET_BACKEND === 'google'
      ? process.env.JUPITER_API_SECRET_ID
      : process.env.JUPITER_API_SECRET_ARN) }
    catch { return reply(503, { error: 'jupiter_swap_unavailable' }) }
    const path = body.action === 'build' ? 'build' : 'order'
    url = `https://api.jup.ag/swap/v2/${path}?${body.query}`
    headers = { accept: 'application/json', 'x-api-key': key }
  }
  if (body.action === 'build') {
    const currentBuildParams = new URLSearchParams(body.query)
    if (currentBuildParams.get('pdaoChristmasOffer') === '1') {
      const expectedFeeBps = isPdaoChristmasSwapOfferActive(Date.now()) ? 0 : PDAO_JUPITER_STANDARD_FEE_BPS
      if (currentBuildParams.get('platformFeeBps') !== String(expectedFeeBps))
        return reply(409, { error: 'jupiter_fee_policy_refresh_quote', platformFeeBps: expectedFeeBps })
    }
  }
  let upstream
  try { upstream = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000), redirect: 'manual', credentials: 'omit' }) }
  catch { return reply(502, { error: tokenAction ? 'token_metadata_provider_unavailable' : 'jupiter_swap_provider_unavailable' }) }
  try {
    const contentType = upstream.headers.get('content-type') ?? ''
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      await upstream.body?.cancel()
      return reply(502, { error: tokenAction ? 'token_metadata_provider_unavailable' : 'jupiter_swap_provider_unavailable' })
    }
    const responseBody = await readText(upstream, key)
    if (tokenAction) {
      if (upstream.status < 200 || upstream.status >= 300) return reply(upstream.status, { error: 'token_metadata_provider_unavailable' })
      try {
        const result = {
          provider: 'jupiter',
          tokens: tokenListResult(responseBody, { recent: tokenRecent }),
          capturedAt: new Date().toISOString(),
        }
        if (tokenRecent) recentTokensCache = { body: result, until: Date.now() + 30_000 }
        return reply(200, result)
      }
      catch { return reply(502, { error: 'token_metadata_provider_unavailable' }) }
    }
    return { ...reply(upstream.status, null), body: responseBody }
  } catch { return reply(502, { error: tokenAction ? 'token_metadata_provider_unavailable' : 'jupiter_swap_provider_unavailable' }) }
}

module.exports = { proxy, lookupTokenMetadata }
