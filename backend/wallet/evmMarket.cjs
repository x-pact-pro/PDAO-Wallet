'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')
const { getAlchemyApiKey } = require('./providerSecrets.cjs')
const { getSecretString, validSecretReference } = require('./secretStore.cjs')
const { PDAO_SWAP_OFFER_ENDS_AT, pdaoLifiSpotFeeBpsAt } = require('./pdaoSwapFeePolicy.cjs')

const SECRET = /^arn:aws:secretsmanager:us-east-1:\d{12}:secret:privatedao\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/
const LIFI_API_KEY = /^[\x21-\x7e]{8,512}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SOLANA_MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const SOLANA_TOKEN_PROGRAMS = Object.freeze({
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA': 'SPL Token',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb': 'Token-2022',
})
const NON_FUNGIBLE_DAS_INTERFACES = new Set([
  'V1_NFT', 'V1_PRINT', 'LEGACY_NFT', 'V2_NFT', 'ProgrammableNFT',
  'MplCoreAsset', 'MplBubblegumV2', 'MplCoreCollection', 'MplCoreGroup',
  'Custom', 'Identity', 'Executable',
])
const TX_HASH = /^0x[0-9a-fA-F]{64}$/
const UINT = /^(0|[1-9][0-9]{0,77})$/
const HEX_UINT = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/
const NATIVE = '0x0000000000000000000000000000000000000000'
const ARC_USDC = '0x3600000000000000000000000000000000000000'
const CHAIN_ID = Object.freeze({
  1: { id: 1, name: 'Ethereum', slug: 'ethereum', alchemy: 'eth-mainnet', nativeSymbol: 'ETH' },
  8453: { id: 8453, name: 'Base', slug: 'base', alchemy: 'base-mainnet', nativeSymbol: 'ETH' },
  42161: { id: 42161, name: 'Arbitrum One', slug: 'arbitrum', alchemy: 'arb-mainnet', nativeSymbol: 'ETH' },
  4663: { id: 4663, name: 'Robinhood Chain', slug: 'robinhood', alchemy: 'robinhood-mainnet', nativeSymbol: 'ETH' },
  5042: { id: 5042, name: 'Arc', slug: 'arc', alchemy: 'arc-mainnet', nativeSymbol: 'USDC' },
})
const MAX_BODY_BYTES = 32 * 1024
const MAX_UPSTREAM_BYTES = 1024 * 1024
const MAX_SOLANA_DAS_BYTES = 4 * 1024 * 1024
const BALANCE_PAGE_SIZE = 30
const SOLANA_ASSET_PAGE_SIZE = 1000
const SOLANA_ASSET_MAX_PAGE = 100
const TRANSFER_PAGE_SIZE = 100
const TRANSFER_BLOCK_WINDOW = 500_000
const PRICE_TOKEN_LIMIT = 20
const TOP_MARKET_SYMBOLS = new Set(['BTC', 'ETH', 'USDT', 'XRP', 'SOL', 'USDC', 'DOGE'])
const ALLOWED_TRANSFER_CATEGORIES = new Set(['external', 'erc20', 'internal'])
const LIFI_INTEGRATOR = 'pdao-wallet'
const LIFI_INTEGRATOR_FEE = '0.0025'
const SLIPPAGE_SCALE = 1_000_000n

const UINT256_MAX = (1n << 256n) - 1n
function positiveBaseUnits(value) {
  return typeof value === 'string' && UINT.test(value) && value !== '0' && BigInt(value) <= UINT256_MAX
}
function exactDecimalFraction(value) {
  if (typeof value !== 'string' || value.length > 128) return null
  const parts = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value)
  if (!parts) return null
  const exponent = Number(parts[3] ?? 0)
  if (Math.abs(exponent) > 256) return null
  const fraction = parts[2] ?? ''
  const places = fraction.length - exponent
  const digits = BigInt(parts[1] + fraction)
  return places >= 0
    ? { numerator: digits, denominator: 10n ** BigInt(places) }
    : { numerator: digits * 10n ** BigInt(-places), denominator: 1n }
}

let lifiSecretCache
let lifiSecretLoad
let lifiChainCache
let lifiChainLoad
let priceCache = new Map()
let topPriceCache = new Map()
let tokenMetadataCache = new Map()
const solanaMetadataCache = new Map()
const DECIMAL_PRICE = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const MAX_PRICE_AGE_MS = 5 * 60_000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function object(value) {
  return isObject(value) ? value : {}
}
function exactFields(value, allowed) {
  return isObject(value) && Object.keys(value).every(key => allowed.includes(key))
}
function safeString(value, max = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
}
function safeName(value, max) {
  return safeString(value, max) ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : ''
}
function validChainId(value) {
  return Number.isSafeInteger(value) && Object.hasOwn(CHAIN_ID, value)
}
function validAddress(value) {
  return typeof value === 'string' && ADDRESS.test(value)
}
function sameAddress(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}
function bodyOf(event) {
  if (event?.isBase64Encoded || event?.rawQueryString ||
      Object.keys(event?.queryStringParameters ?? {}).length > 0 ||
      typeof event?.body !== 'string' || Buffer.byteLength(event.body) > MAX_BODY_BYTES) return null
  try {
    const body = JSON.parse(event.body)
    return isObject(body) ? body : null
  } catch { return null }
}
function parseBlock(value, allowLatest = false) {
  if (allowLatest && value === 'latest') return 'latest'
  return typeof value === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(value)
}
function maxAgeCache(cache, maxEntries, ttlMs) {
  const now = Date.now()
  for (const [key, value] of cache) if (!value || value.until <= now) cache.delete(key)
  while (cache.size >= maxEntries) cache.delete(cache.keys().next().value)
  return ttlMs
}
async function readLimited(response, limit) {
  const declared = Number(response.headers.get('content-length'))
  if (!response.body || (Number.isFinite(declared) && declared > limit)) {
    await response.body?.cancel()
    throw Error()
  }
  let length = 0
  const chunks = []
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > limit) throw Error()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length).toString('utf8')
}
function parseJsonPreservingLargeIntegers(raw) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < raw.length;) {
    const char = raw[index]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      index++
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index++
      continue
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(index))
      if (match) {
        const number = match[0]
        const integerDigits = number[0] === '-' ? number.slice(1) : number
        out += !/[.eE]/.test(number) && integerDigits.length > 15 ? JSON.stringify(number) : number
        index += number.length
        continue
      }
    }
    out += char
    index++
  }
  return JSON.parse(out)
}
async function fetchJson(url, { method = 'GET', body, headers = {}, limit = MAX_UPSTREAM_BYTES, timeout = 7000, parse = JSON.parse } = {}) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'manual',
      credentials: 'omit',
    })
  } catch { throw Object.assign(Error(), { providerFailure: true }) }
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(Error(), {
      providerStatus: response.status === 429 ? 429 : [400, 404].includes(response.status) ? 400 : 502,
    })
  }
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    throw Error()
  }
  let raw
  try { raw = await readLimited(response, limit) }
  catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.name === 'TypeError')
      throw Object.assign(Error(), { providerFailure: true })
    throw error
  }
  let value
  try { value = parse(raw) } catch { throw Error() }
  return { value, raw }
}
async function alchemyRequest(chainId, method, params, key, timeout = 7000) {
  const chain = CHAIN_ID[chainId]
  if (!chain) throw Error()
  const url = `https://${chain.alchemy}.g.alchemy.com/v2/${key}`
  const id = Date.now() % 2_000_000_000
  const { value, raw } = await fetchJson(url, {
    method: 'POST',
    body: { jsonrpc: '2.0', id, method, params },
    headers: { 'content-type': 'application/json' },
    timeout,
  })
  if (raw.includes(key) || value?.id !== id || value?.jsonrpc !== '2.0' ||
      Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error')) throw Error()
  if (value.error) throw Object.assign(Error(), {
    providerStatus: [-32005, -32429].includes(value.error.code) ? 429 : 502,
  })
  return value.result
}
async function alchemyTokenPrices(chainId, addresses) {
  const chain = CHAIN_ID[chainId]
  if (!chain || !Array.isArray(addresses) || addresses.length > 25) throw Error()
  const key = await getAlchemyApiKey()
  const { value, raw } = await fetchJson(`https://api.g.alchemy.com/prices/v1/${key}/tokens/by-address`, {
    method: 'POST',
    body: { addresses: addresses.map(address => ({ network: chain.alchemy, address })), currency: 'USD' },
    headers: { 'content-type': 'application/json' },
    timeout: 7000,
  })
  if (raw.includes(key) || !Array.isArray(value.data) || value.data.length > addresses.length) throw Error()
  const requested = new Set(addresses.map(address => address.toLowerCase()))
  const prices = new Map()
  for (const row of value.data) {
    if (!isObject(row) || row.network !== chain.alchemy || !validAddress(row.address) ||
        !requested.has(row.address.toLowerCase()) || !Array.isArray(row.prices)) continue
    const usd = row.prices.find(price => isObject(price) &&
      typeof price.currency === 'string' && price.currency.toUpperCase() === 'USD')
    const observedAt = typeof usd?.lastUpdatedAt === 'string' ? Date.parse(usd.lastUpdatedAt) : NaN
    const ageMs = Date.now() - observedAt
    const priceUsd = typeof usd?.value === 'string' && DECIMAL_PRICE.test(usd.value) &&
      Number.isFinite(Number(usd.value)) && Number(usd.value) > 0 && Number(usd.value) <= 1e12 &&
      Number.isFinite(observedAt) && ageMs >= -60_000 && ageMs <= MAX_PRICE_AGE_MS
      ? usd.value : undefined
    if (priceUsd !== undefined) prices.set(row.address.toLowerCase(), {
      address: row.address, priceUsd, provider: 'alchemy', observedAt: new Date(observedAt).toISOString(),
    })
  }
  return prices
}
async function alchemySolanaTokenPrices(addresses) {
  if (!Array.isArray(addresses) || addresses.length > PRICE_TOKEN_LIMIT ||
      addresses.some(address => !validSolanaAddress(address))) throw Error()
  const key = await getAlchemyApiKey()
  const { value, raw } = await fetchJson(`https://api.g.alchemy.com/prices/v1/${key}/tokens/by-address`, {
    method: 'POST',
    body: { addresses: addresses.map(address => ({ network: 'solana-mainnet', address })), currency: 'USD' },
    headers: { 'content-type': 'application/json' },
    timeout: 7000,
  })
  if (raw.includes(key) || !Array.isArray(value.data) || value.data.length > addresses.length) throw Error()
  const requested = new Set(addresses)
  const prices = new Map()
  for (const row of value.data) {
    if (!isObject(row) || row.network !== 'solana-mainnet' || !validSolanaAddress(row.address) ||
        !requested.has(row.address) || !Array.isArray(row.prices)) continue
    const usd = row.prices.find(price => isObject(price) &&
      typeof price.currency === 'string' && price.currency.toUpperCase() === 'USD')
    const observedAt = typeof usd?.lastUpdatedAt === 'string' ? Date.parse(usd.lastUpdatedAt) : NaN
    const ageMs = Date.now() - observedAt
    const priceUsd = typeof usd?.value === 'string' && DECIMAL_PRICE.test(usd.value) &&
      Number.isFinite(Number(usd.value)) && Number(usd.value) > 0 && Number(usd.value) <= 1e12 &&
      Number.isFinite(observedAt) && ageMs >= -60_000 && ageMs <= MAX_PRICE_AGE_MS
      ? usd.value : undefined
    if (priceUsd !== undefined) prices.set(row.address, {
      address: row.address, priceUsd, provider: 'alchemy', observedAt: new Date(observedAt).toISOString(),
    })
  }
  return prices
}
function authorize(event, { issuer, identityIssuer, audience }) {
  try {
    principalFromVerifiedAuthorizer(event, {
      issuer, identityIssuer, audience,
      publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS || '').split(',').map(id => id.trim()),
    })
    return 0
  } catch (error) {
    const reason = typeof error?.diagnosticCode === 'string' &&
      /^auth_[a-z_]+$/.test(error.diagnosticCode)
      ? error.diagnosticCode
      : error?.statusCode === 401 ? 'authentication_required' : 'auth_configuration_required'
    marketDiagnostic('auth', reason)
    return error?.statusCode === 401 ? 401 : 503
  }
}
function authError(status, reply) {
  return reply(status, { error: status === 401 ? 'authentication_required' : 'market_backend_unavailable' })
}
function marketDiagnostic(phase, reason) {
  // Diagnostic vocabulary is intentionally fixed. Never log a request, address,
  // token, claim, provider URL, key, or raw upstream error.
  console.warn(JSON.stringify({
    type: 'PDAO_WALLET_MARKET_DIAGNOSTIC',
    phase,
    reason,
  }))
}
async function alchemyForRequest() {
  try { return await getAlchemyApiKey() } catch { throw Object.assign(Error(), { configurationFailure: true }) }
}
async function lifiApiKey() {
  const reference = process.env.PDAO_SECRET_BACKEND === 'google'
    ? process.env.LIFI_API_SECRET_ID || ''
    : process.env.LIFI_API_SECRET_ARN || ''
  if (process.env.PDAO_SECRET_BACKEND === 'google'
    ? !validSecretReference(reference)
    : !SECRET.test(reference)) throw Object.assign(Error(), { configurationFailure: true })
  if (lifiSecretCache?.arn === reference && lifiSecretCache.until > Date.now()) return lifiSecretCache.key
  if (lifiSecretLoad?.arn === reference) return lifiSecretLoad.promise
  const promise = readLifiApiKey(reference)
  lifiSecretLoad = { arn: reference, promise }
  try { return await promise }
  catch { throw Object.assign(Error(), { configurationFailure: true }) }
  finally { if (lifiSecretLoad?.promise === promise) lifiSecretLoad = undefined }
}
async function readLifiApiKey(reference) {
  let values
  try { values = JSON.parse(await getSecretString(reference, { timeoutMs: 3000 })) } catch { throw Error() }
  if (!exactFields(values, ['LIFI_API_KEY']) || typeof values.LIFI_API_KEY !== 'string' ||
      !LIFI_API_KEY.test(values.LIFI_API_KEY)) throw Error()
  lifiSecretCache = { arn: reference, key: values.LIFI_API_KEY, until: Date.now() + 60_000 }
  return values.LIFI_API_KEY
}

async function lifiChains() {
  if (lifiChainCache?.until > Date.now()) return lifiChainCache.chains
  if (lifiChainLoad) return lifiChainLoad
  const promise = (async () => {
    const { value } = await fetchJson('https://li.quest/v1/chains?chainTypes=EVM', { limit: 512 * 1024 })
    const rows = Array.isArray(value?.chains) ? value.chains : []
    const accepted = new Map()
    for (const row of rows) {
      if (!validChainId(row?.id) || row.chainType !== 'EVM' || row.mainnet !== true ||
          !validAddress(row.diamondAddress) || row.nativeToken?.chainId !== row.id ||
          !validAddress(row.nativeToken?.address)) continue
      accepted.set(row.id, {
        id: row.id, name: safeName(row.name, 80),
        diamondAddress: row.diamondAddress,
        permit2: validAddress(row.permit2) ? row.permit2 : '',
        permit2Proxy: validAddress(row.permit2Proxy) ? row.permit2Proxy : '',
        nativeToken: sanitizeToken(row.nativeToken, row.id),
      })
    }
    lifiChainCache = { chains: accepted, until: Date.now() + 60_000 }
    return accepted
  })()
  lifiChainLoad = promise
  try { return await promise } finally { if (lifiChainLoad === promise) lifiChainLoad = undefined }
}
function sanitizeToken(row, chainId) {
  if (!isObject(row) || row.chainId !== chainId || !validAddress(row.address) ||
      !Number.isInteger(row.decimals) || row.decimals < 0 || row.decimals > 36) return null
  const symbol = safeName(row.symbol, 32)
  const name = safeName(row.name, 100)
  if (!symbol || !name) return null
  const priceUSD = typeof row.priceUSD === 'string' && DECIMAL_PRICE.test(row.priceUSD) &&
    Number.isFinite(Number(row.priceUSD)) ? row.priceUSD : undefined
  return {
    chainId, address: row.address, symbol, name, decimals: row.decimals,
    ...(priceUSD === undefined ? {} : { priceUSD }),
    ...(safeString(row.verificationStatus, 32) ? { verificationStatus: row.verificationStatus } : {}),
  }
}
async function requireLifiChain(chainId) {
  if (!validChainId(chainId)) throw Object.assign(Error(), { invalidRequest: true })
  const chains = await lifiChains()
  const chain = chains.get(chainId)
  if (!chain) throw Object.assign(Error(), { unsupportedRoute: true })
  return chain
}
async function lifiToken(chainId, address) {
  if (!validAddress(address)) throw Object.assign(Error(), { invalidRequest: true })
  const key = `${chainId}:${address.toLowerCase()}`
  const cached = tokenMetadataCache.get(key)
  if (cached?.until > Date.now()) return cached.token
  const url = new URL('https://li.quest/v1/token')
  url.searchParams.set('chain', String(chainId))
  url.searchParams.set('token', address)
  let value
  try { ({ value } = await fetchJson(url.toString(), { limit: 128 * 1024 })) }
  catch (error) {
    if (error?.providerStatus === 400)
      throw Object.assign(Error(), { invalidToken: true })
    throw error
  }
  const token = sanitizeToken(value, chainId)
  if (!token || !sameAddress(token.address, address) || value.verificationStatus === 'flagged')
    throw Object.assign(Error(), { invalidToken: true })
  maxAgeCache(tokenMetadataCache, 2000, 10 * 60_000)
  tokenMetadataCache.set(key, { token, until: Date.now() + 10 * 60_000 })
  return token
}
function validRequestQuote(body) {
  if (!exactFields(body, ['fromChainId', 'toChainId', 'fromToken', 'toToken', 'fromAddress', 'toAddress',
    'fromAmount', 'toAmount', 'slippage']) ||
      !validChainId(body.fromChainId) || !validChainId(body.toChainId) ||
      !validAddress(body.fromToken) || !validAddress(body.toToken) ||
      !validAddress(body.fromAddress) || !validAddress(body.toAddress) ||
      (body.fromAmount !== undefined && !positiveBaseUnits(body.fromAmount)) ||
      (body.toAmount !== undefined && !positiveBaseUnits(body.toAmount)) ||
      (body.fromAmount === undefined) === (body.toAmount === undefined) ||
      (body.slippage !== undefined && (!Number.isFinite(body.slippage) || body.slippage < 0.0001 || body.slippage > 0.05))) return false
  return true
}
function slippageParts(value) {
  const slippage = value ?? 0.005
  if (!Number.isFinite(slippage) || slippage < 0.0001 || slippage > 0.05) return null
  const scaled = Math.round(slippage * Number(SLIPPAGE_SCALE))
  if (Math.abs(slippage - scaled / Number(SLIPPAGE_SCALE)) > 1e-12) return null
  return { value: slippage, scaled: BigInt(scaled) }
}
function hasConfiguredIntegratorFee(estimate, fromChainId, fromTokenAddress, expectedFeeBps) {
  if (!positiveBaseUnits(estimate?.fromAmount) || ![0, 25].includes(expectedFeeBps)) return false
  if (expectedFeeBps === 0) {
    if (estimate.feeCosts !== undefined && (!Array.isArray(estimate.feeCosts) || estimate.feeCosts.length > 32)) return false
    const fees = estimate.feeCosts ?? []
    if (fees.some(cost => !isObject(cost))) return false
    // Confirm no fee split in the route still assigns anything to PDAO.
    for (const cost of fees) {
      if (cost.feeSplit === undefined) continue
      const split = cost.feeSplit
      if (!isObject(split) || typeof split.integratorFee !== 'string' || !UINT.test(split.integratorFee) ||
          BigInt(split.integratorFee) > 0n || !Array.isArray(split.recipients) || split.recipients.length > 8) return false
      if (split.recipients.some(recipient => isObject(recipient) && recipient.name === LIFI_INTEGRATOR &&
          recipient.type === 'FIXED' && typeof recipient.fee === 'string' && UINT.test(recipient.fee) &&
          BigInt(recipient.fee) > 0n)) return false
    }
    const fixedFees = fees.filter(cost => cost.name === 'LIFI Fixed Fee')
    if (fixedFees.length === 0) return true
    if (fixedFees.length !== 1) return false
    // LI.FI may still charge its own fixed provider fee during the offer. Keep
    // it visible only when the response proves the entire amount goes to LI.FI.
    const cost = fixedFees[0]
    const percentage = exactDecimalFraction(cost.percentage)
    const split = cost.feeSplit
    if (cost.included !== true || !isObject(cost.token) || cost.token.chainId !== fromChainId ||
        !sameAddress(cost.token.address, fromTokenAddress) || !positiveBaseUnits(cost.amount) ||
        BigInt(cost.amount) > BigInt(estimate.fromAmount) || !percentage || !isObject(split) ||
        split.lifiFee !== cost.amount || split.integratorFee !== '0' || split.recipients.length !== 1) return false
    const providerRecipient = split.recipients[0]
    if (!isObject(providerRecipient) || providerRecipient.name !== 'lifi' || providerRecipient.type !== 'FIXED' ||
        providerRecipient.fee !== split.lifiFee) return false
    const difference = percentage.numerator * BigInt(estimate.fromAmount) -
      BigInt(cost.amount) * percentage.denominator
    const distance = difference < 0n ? -difference : difference
    return distance * 100_000_000n <= BigInt(estimate.fromAmount) * percentage.denominator
  }
  if (!Array.isArray(estimate.feeCosts) || estimate.feeCosts.length > 32) return false
  const fixedFees = estimate.feeCosts.filter(cost => isObject(cost) && cost.name === 'LIFI Fixed Fee')
  if (fixedFees.length !== 1) return false
  const cost = fixedFees[0]
  const percentage = exactDecimalFraction(cost.percentage)
  if (cost.included !== true || !isObject(cost.token) || cost.token.chainId !== fromChainId ||
      !sameAddress(cost.token.address, fromTokenAddress) ||
      !positiveBaseUnits(cost.amount) || BigInt(cost.amount) > BigInt(estimate.fromAmount) ||
      !percentage) return false

  // Some LI.FI routes report the PDAO fee together with LI.FI's share in one
  // fixed-fee row. Validate the split recipient and exact 25 bps PDAO portion;
  // the row's percentage is the combined amount paid by the user.
  if (cost.feeSplit !== undefined) {
    const split = cost.feeSplit
    if (!isObject(split) || !Array.isArray(split.recipients) || split.recipients.length > 8 ||
        typeof split.lifiFee !== 'string' || !UINT.test(split.lifiFee) ||
        typeof split.integratorFee !== 'string' || !UINT.test(split.integratorFee)) return false
    const feeNumerator = BigInt(estimate.fromAmount) * BigInt(expectedFeeBps)
    const expectedFee = feeNumerator / 10_000n
    const roundedUpFee = (feeNumerator + 9_999n) / 10_000n
    const actualFee = BigInt(split.integratorFee)
    const integratorRecipients = split.recipients.filter(recipient =>
      isObject(recipient) && recipient.name === LIFI_INTEGRATOR && recipient.type === 'FIXED' &&
      typeof recipient.fee === 'string' && UINT.test(recipient.fee))
    const lifiRecipients = split.recipients.filter(recipient =>
      isObject(recipient) && recipient.name === 'lifi' && recipient.type === 'FIXED' &&
      typeof recipient.fee === 'string' && UINT.test(recipient.fee))
    if (actualFee <= 0n || (actualFee !== expectedFee && actualFee !== roundedUpFee) ||
        split.recipients.length !== 2 || integratorRecipients.length !== 1 ||
        BigInt(integratorRecipients[0].fee) !== actualFee || lifiRecipients.length !== 1 ||
        BigInt(lifiRecipients[0].fee) !== BigInt(split.lifiFee) ||
        BigInt(cost.amount) !== BigInt(split.lifiFee) + actualFee) return false
    // Preserve the provider's existing 1e-8 percentage tolerance, using exact
    // base-unit and decimal arithmetic even above Number.MAX_SAFE_INTEGER.
    const difference = percentage.numerator * BigInt(estimate.fromAmount) -
      BigInt(cost.amount) * percentage.denominator
    const distance = difference < 0n ? -difference : difference
    if (distance * 100_000_000n > BigInt(estimate.fromAmount) * percentage.denominator) return false
    return true
  }

  // A combined percentage without its fee split cannot prove that PDAO is
  // the recipient. Do not present LI.FI's provider fee as PDAO revenue.
  return false
}
function validQuote(value, body, fromChain, fromToken, toToken, expectedFeeBps) {
  const action = value?.action
  const estimate = value?.estimate
  const tx = value?.transactionRequest
  const slippage = slippageParts(body.slippage)
  if (!isObject(action) || !isObject(estimate) || !isObject(tx) ||
      !slippage || !positiveBaseUnits(action.fromAmount) || !positiveBaseUnits(estimate.fromAmount) ||
      !positiveBaseUnits(estimate.toAmount) || !positiveBaseUnits(estimate.toAmountMin) ||
      !hasConfiguredIntegratorFee(estimate, body.fromChainId, body.fromToken, expectedFeeBps) ||
      action.fromChainId !== body.fromChainId || action.toChainId !== body.toChainId ||
      action.fromToken?.chainId !== body.fromChainId || !sameAddress(action.fromToken?.address, body.fromToken) ||
      action.toToken?.chainId !== body.toChainId || !sameAddress(action.toToken?.address, body.toToken) ||
      !sameAddress(action.fromAddress, body.fromAddress) || !sameAddress(action.toAddress, body.toAddress) ||
      action.fromAmount !== estimate.fromAmount ||
      (body.fromAmount !== undefined && (action.fromAmount !== body.fromAmount || estimate.fromAmount !== body.fromAmount)) ||
      (body.toAmount !== undefined && action.toAmount !== body.toAmount) ||
      BigInt(estimate.toAmountMin) > BigInt(estimate.toAmount) ||
      BigInt(estimate.toAmountMin) * SLIPPAGE_SCALE <
        BigInt(estimate.toAmount) * (SLIPPAGE_SCALE - slippage.scaled) ||
      tx.chainId !== body.fromChainId || !sameAddress(tx.from, body.fromAddress) ||
      !validAddress(tx.to) || !HEX_DATA.test(tx.data || '') || tx.data.length > 262_146 ||
      (tx.value !== undefined && (typeof tx.value !== 'string' || !/^(?:0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})|(?:0|[1-9]\d{0,77}))$/.test(tx.value)))) return false
  const trustedTargets = [fromChain.diamondAddress].filter(validAddress)
  if (!trustedTargets.some(target => sameAddress(target, tx.to))) return false
  const nativeInput = sameAddress(fromToken.address, NATIVE)
  const transactionValue = tx.value === undefined ? 0n : BigInt(tx.value)
  if ((nativeInput && transactionValue !== BigInt(estimate.fromAmount)) || (!nativeInput && transactionValue !== 0n)) return false
  const approval = estimate.approvalAddress
  const trustedSpenders = [fromChain.diamondAddress, fromChain.permit2, fromChain.permit2Proxy].filter(validAddress)
  if (!validAddress(approval) || (!sameAddress(approval, NATIVE) &&
      !trustedSpenders.some(spender => sameAddress(spender, approval)))) return false
  return true
}
function pickQuote(value, fromToken, toToken) {
  const action = value.action
  const estimate = value.estimate
  const tx = value.transactionRequest
  const allowedStepKeys = ['id', 'type', 'tool', 'toolDetails', 'integrator', 'action', 'estimate', 'transactionRequest']
  const result = Object.create(null)
  for (const key of allowedStepKeys) if (Object.hasOwn(value, key)) result[key] = value[key]
  result.action = {
    fromChainId: action.fromChainId,
    toChainId: action.toChainId,
    fromToken,
    toToken,
    fromAmount: action.fromAmount,
    toAddress: action.toAddress,
    fromAddress: action.fromAddress,
  }
  result.estimate = estimate
  result.transactionRequest = tx
  return result
}
async function quote(event, reply) {
  const body = bodyOf(event)
  if (!validRequestQuote(body)) return reply(400, { error: 'lifi_quote_invalid_request' })
  const feePolicyCapturedAt = Date.now()
  const pdaoFeeBps = pdaoLifiSpotFeeBpsAt(feePolicyCapturedAt, body.fromChainId === body.toChainId)
  try {
    const apiKey = await lifiApiKey()
    const [fromChain, toChain] = await Promise.all([
      requireLifiChain(body.fromChainId), requireLifiChain(body.toChainId),
    ])
    const [fromToken, toToken] = await Promise.all([
      lifiToken(body.fromChainId, body.fromToken), lifiToken(body.toChainId, body.toToken),
    ])
    const url = new URL(`https://li.quest/v1/quote${body.toAmount ? '/toAmount' : ''}`)
    const params = {
      fromChain: String(body.fromChainId),
      toChain: String(body.toChainId),
      fromToken: body.fromToken,
      toToken: body.toToken,
      fromAddress: body.fromAddress,
      toAddress: body.toAddress,
      // `fee` is omitted during the eligible same-network offer. The normal
      // integrator fee resumes automatically at the offer's Cairo midnight.
      integrator: LIFI_INTEGRATOR,
      slippage: String(body.slippage ?? 0.005),
    }
    if (pdaoFeeBps > 0) params.fee = LIFI_INTEGRATOR_FEE
    if (body.fromAmount !== undefined) params.fromAmount = body.fromAmount
    else params.toAmount = body.toAmount
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const { value } = await fetchJson(url.toString(), {
      headers: { 'x-lifi-api-key': apiKey },
      limit: 512 * 1024,
      timeout: 12_000,
    })
    if (!validQuote(value, body, fromChain, fromToken, toToken, pdaoFeeBps))
      return reply(502, { error: 'lifi_quote_validation_failed' })
    // Never return a zero-fee route if network/provider latency crossed the
    // promotion boundary while it was being prepared.
    if (pdaoFeeBps === 0 && pdaoLifiSpotFeeBpsAt(Date.now(), true) !== 0)
      return reply(409, { error: 'lifi_offer_expired_refresh_quote' })
    const result = pickQuote(value, fromToken, toToken)
    if (JSON.stringify(result).length > 400_000) return reply(502, { error: 'lifi_quote_unavailable' })
    return reply(200, {
      provider: 'lifi',
      preparedForUserSigning: true,
      simulationRequired: true,
      quote: result,
      pdaoFeePolicy: {
        platformFeeBps: pdaoFeeBps,
        christmasOfferApplied: pdaoFeeBps === 0,
        capturedAt: new Date(feePolicyCapturedAt).toISOString(),
        promotionEndsAt: PDAO_SWAP_OFFER_ENDS_AT,
      },
      capturedAt: new Date().toISOString(),
    })
  } catch (error) {
    if (error?.invalidRequest) return reply(400, { error: 'lifi_quote_invalid_request' })
    if (error?.configurationFailure) return reply(503, { error: 'lifi_fee_configuration_required' })
    if (error?.invalidToken)
      return reply(400, { error: 'lifi_token_unverified_or_unavailable' })
    if (error?.unsupportedRoute) return reply(422, { error: 'lifi_chain_not_supported' })
    if (error?.providerStatus === 400) return reply(422, { error: 'lifi_route_unavailable' })
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'lifi_quote_unavailable' })
  }
}
async function lifiStatus(event, reply) {
  const body = bodyOf(event)
  if (!exactFields(body, ['txHash', 'fromChainId', 'toChainId']) ||
      !TX_HASH.test(body?.txHash || '') || !validChainId(body?.fromChainId) ||
      !validChainId(body?.toChainId)) return reply(400, { error: 'lifi_status_invalid_request' })
  try {
    await Promise.all([requireLifiChain(body.fromChainId), requireLifiChain(body.toChainId)])
    const url = new URL('https://li.quest/v1/status')
    url.searchParams.set('txHash', body.txHash)
    url.searchParams.set('fromChain', String(body.fromChainId))
    url.searchParams.set('toChain', String(body.toChainId))
    const { value } = await fetchJson(url.toString(), { limit: 128 * 1024 })
    if (!isObject(value?.sending) || !TX_HASH.test(value.sending.txHash || '') ||
        value.sending.txHash.toLowerCase() !== body.txHash.toLowerCase())
      return reply(502, { error: 'lifi_status_validation_failed' })
    const sendingChain = value.sending.chainId
    const receivingChain = value.receiving?.chainId
    if ((sendingChain !== undefined && sendingChain !== body.fromChainId) ||
        (receivingChain !== undefined && receivingChain !== body.toChainId))
      return reply(502, { error: 'lifi_status_validation_failed' })
    return reply(200, {
      provider: 'lifi',
      txHash: body.txHash,
      fromChainId: body.fromChainId,
      toChainId: body.toChainId,
      status: safeName(value.status, 32),
      ...(safeName(value.substatus, 64) ? { substatus: safeName(value.substatus, 64) } : {}),
      ...(safeName(value.substatusMessage, 240) ? { substatusMessage: safeName(value.substatusMessage, 240) } : {}),
      sending: {
        txHash: body.txHash,
        ...(validAddress(value.sending.from) ? { from: value.sending.from } : {}),
        ...(validAddress(value.sending.to) ? { to: value.sending.to } : {}),
        ...(safeString(value.sending.amount, 80) ? { amount: value.sending.amount } : {}),
        ...(safeString(value.sending.token?.symbol, 32) ? { tokenSymbol: value.sending.token.symbol } : {}),
      },
      ...(isObject(value.receiving) ? { receiving: {
        ...(TX_HASH.test(value.receiving.txHash || '') ? { txHash: value.receiving.txHash } : {}),
        ...(validAddress(value.receiving.to) ? { to: value.receiving.to } : {}),
        ...(safeString(value.receiving.amount, 80) ? { amount: value.receiving.amount } : {}),
        ...(safeString(value.receiving.token?.symbol, 32) ? { tokenSymbol: value.receiving.token.symbol } : {}),
      } } : {}),
      capturedAt: new Date().toISOString(),
    })
  } catch (error) {
    if (error?.providerStatus === 400) return reply(404, { error: 'lifi_transaction_not_found' })
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'lifi_status_unavailable' })
  }
}
async function networks(reply) {
  try {
    const supported = await lifiChains()
    return reply(200, {
      networks: Object.values(CHAIN_ID).map(chain => ({
        chainId: chain.id,
        name: chain.name,
        nativeSymbol: chain.nativeSymbol,
        alchemyIndexedBalances: true,
        alchemyIndexedTransfers: true,
        lifiRoutes: supported.has(chain.id),
        marketData: 'alchemy',
        marketDataFallback: 'lifi',
      })),
      capturedAt: new Date().toISOString(),
    })
  } catch { return reply(502, { error: 'market_networks_unavailable' }) }
}
function decimalBalance(raw, decimals) {
  try {
    const value = BigInt(raw)
    if (value < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return ''
    if (decimals === 0) return value.toString()
    const base = 10n ** BigInt(decimals)
    const whole = value / base
    const fraction = (value % base).toString().padStart(decimals, '0').replace(/0+$/, '')
    return fraction ? `${whole}.${fraction}` : whole.toString()
  } catch { return '' }
}
function tokenMetadata(value, chainId, address) {
  if (!isObject(value) || !sameAddress(address, value.contractAddress) ||
      !Number.isInteger(value.decimals) || value.decimals < 0 || value.decimals > 36) return null
  const name = safeName(value.name, 100)
  const symbol = safeName(value.symbol, 32)
  const logo = typeof value.logo === 'string' &&
    /^https:\/\/static\.alchemyapi\.io\/images\/assets\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9]+)?$/.test(value.logo)
    ? value.logo : ''
  return { chainId, address, name, symbol, decimals: value.decimals, ...(logo ? { logo } : {}) }
}
async function getTokenMetadata(chainId, address, key) {
  const cacheKey = `${chainId}:${address.toLowerCase()}`
  const cached = tokenMetadataCache.get(`alchemy:${cacheKey}`)
  if (cached?.until > Date.now()) return cached.token
  try {
    const value = await alchemyRequest(chainId, 'alchemy_getTokenMetadata', [address], key, 4000)
    const token = tokenMetadata(value, chainId, address)
    if (!token) return null
    maxAgeCache(tokenMetadataCache, 2000, 6 * 60 * 60_000)
    tokenMetadataCache.set(`alchemy:${cacheKey}`, { token, until: Date.now() + 6 * 60 * 60_000 })
    return token
  } catch { return null }
}
async function mapLimit(values, limit, mapper) {
  const result = new Array(values.length)
  let index = 0
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (true) {
      const current = index++
      if (current >= values.length) return
      result[current] = await mapper(values[current], current)
    }
  }))
  return result
}
async function assets(event, reply) {
  const body = bodyOf(event)
  if (body?.network === 'solana') return solanaAssets(body, reply)
  if (body?.network === 'solana-native') return solanaNativeBalance(body, reply)
  if (!exactFields(body, ['chainId', 'address', 'pageKey', 'includeZero']) ||
      !validChainId(body?.chainId) || !validAddress(body?.address) ||
      (body?.pageKey !== undefined && (!safeString(body.pageKey, 4096) || /[^\x21-\x7e]/.test(body.pageKey))) ||
      (body?.includeZero !== undefined && typeof body.includeZero !== 'boolean'))
    return reply(400, { error: 'market_assets_invalid_request' })
  let key
  try { key = await alchemyForRequest() }
  catch { return reply(503, { error: 'market_backend_unavailable' }) }
  try {
    const pageOptions = { maxCount: BALANCE_PAGE_SIZE, ...(body.pageKey ? { pageKey: body.pageKey } : {}) }
    const [nativeBalance, tokenResult, blockNumber, arcUsdcBalance] = await Promise.all([
      alchemyRequest(body.chainId, 'eth_getBalance', [body.address, 'latest'], key),
      alchemyRequest(body.chainId, 'alchemy_getTokenBalances', [body.address, 'erc20', pageOptions], key),
      alchemyRequest(body.chainId, 'eth_blockNumber', [], key),
      body.chainId === 5042
        ? alchemyRequest(body.chainId, 'eth_call', [{
          to: ARC_USDC, data: `0x70a08231${body.address.slice(2).toLowerCase().padStart(64, '0')}`,
        }, 'latest'], key)
        : Promise.resolve(null),
    ])
    if (typeof nativeBalance !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(nativeBalance) ||
        !HEX_UINT.test(blockNumber) || !isObject(tokenResult) ||
        !Array.isArray(tokenResult.tokenBalances) || tokenResult.tokenBalances.length > BALANCE_PAGE_SIZE ||
        (body.chainId === 5042 && (typeof arcUsdcBalance !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(arcUsdcBalance))))
      throw Error()
    const balances = tokenResult.tokenBalances.filter(row =>
      isObject(row) && validAddress(row.contractAddress) &&
      typeof row.tokenBalance === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(row.tokenBalance) &&
      (body.includeZero === true || BigInt(row.tokenBalance) > 0n))
    const metadata = await mapLimit(balances, 8, async row => ({
      row, token: await getTokenMetadata(body.chainId, row.contractAddress, key),
    }))
    const tokens = metadata.map(({ row, token }) => ({
      address: row.contractAddress,
      balanceRaw: BigInt(row.tokenBalance).toString(),
      ...(token ? { metadata: token, balance: decimalBalance(row.tokenBalance, token.decimals) } : { metadataAvailable: false }),
    }))
    const nextPageKey = safeString(tokenResult.pageKey, 4096) ? tokenResult.pageKey : ''
    return reply(200, {
      chainId: body.chainId,
      address: body.address,
      provider: 'alchemy',
      blockNumber,
      native: {
        symbol: CHAIN_ID[body.chainId].nativeSymbol,
        balanceRaw: BigInt(nativeBalance).toString(),
        balance: decimalBalance(nativeBalance, 18),
      },
      tokens,
      ...(body.chainId === 5042 ? {
        arcUsdc: {
          address: ARC_USDC,
          symbol: 'USDC',
          name: 'USD Coin',
          decimals: 6,
          balanceRaw: BigInt(arcUsdcBalance).toString(),
          balance: decimalBalance(arcUsdcBalance, 6),
        },
      } : {}),
      ...(nextPageKey ? { nextPageKey } : {}),
      capturedAt: new Date().toISOString(),
    })
  } catch (error) {
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_assets_unavailable' })
  }
}
function validSolanaAddress(address) {
  if (typeof address !== 'string' || !SOLANA_ADDRESS.test(address)) return false
  let value = 0n
  for (const char of address) {
    const digit = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(char)
    if (digit < 0) return false
    value = value * 58n + BigInt(digit)
  }
  let bytes = value === 0n ? 0 : Math.ceil(value.toString(2).length / 8)
  for (const char of address) {
    if (char !== '1') break
    bytes++
  }
  return bytes === 32
}
function dasBalance(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined
  return typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) ? value : undefined
}
function dasMetadata(asset) {
  const content = object(asset?.content)
  const metadata = object(content.metadata)
  const info = object(asset?.token_info)
  const symbol = safeName(info.symbol || metadata.symbol, 32)
  const name = safeName(metadata.name || info.name, 100)
  const files = Array.isArray(content.files) ? content.files : []
  const imageCandidates = [
    object(content.links).image,
    metadata.image,
    ...files.flatMap(file => [object(file).cdn_uri, object(file).uri]),
  ]
  const image = imageCandidates.find(value => {
    if (!safeString(value, 2048) || !value.startsWith('https://')) return false
    try {
      const host = new URL(value).hostname.toLowerCase()
      return host !== 'helius-rpc.com' && !host.endsWith('.helius-rpc.com') &&
        host !== 'helius.xyz' && !host.endsWith('.helius.xyz')
    } catch { return false }
  }) || ''
  return {
    ...(name ? { name } : {}),
    ...(symbol ? { symbol } : {}),
    ...(image ? { imageUrl: image } : {}),
  }
}
function sanitizeDasAsset(asset, owner) {
  if (!isObject(asset) || !validSolanaAddress(asset.id) ||
      !['FungibleAsset', 'FungibleToken'].includes(asset.interface)) return null
  const info = object(asset.token_info)
  const balanceRaw = dasBalance(info.balance)
  const decimals = info.decimals
  if (balanceRaw === undefined || (decimals !== undefined &&
      (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)) ||
      !Object.hasOwn(SOLANA_TOKEN_PROGRAMS, info.token_program)) return null
  const cacheKey = asset.id
  const freshMetadata = dasMetadata(asset)
  const old = solanaMetadataCache.get(cacheKey)
  const metadata = {
    ...(old?.until > Date.now() ? old.metadata : {}),
    ...freshMetadata,
  }
  if (Object.keys(freshMetadata).length) {
    maxAgeCache(solanaMetadataCache, 10_000, 24 * 60 * 60_000)
    solanaMetadataCache.set(cacheKey, { metadata, until: Date.now() + 24 * 60 * 60_000 })
  }
  return {
    mint: asset.id,
    balanceRaw,
    ...(Number.isInteger(decimals) ? { decimals } : {}),
    source: SOLANA_TOKEN_PROGRAMS[info.token_program],
    ...(metadata.name ? { name: metadata.name } : {}),
    ...(metadata.symbol ? { symbol: metadata.symbol } : {}),
    ...(metadata.imageUrl ? { imageUrl: metadata.imageUrl } : {}),
    owner,
  }
}
function enrichSolanaMetadata(asset, token) {
  if (!isObject(token) || token.address !== asset.mint ||
      (Number.isInteger(asset.decimals) && token.decimals !== asset.decimals)) return
  const cacheKey = asset.mint
  const old = solanaMetadataCache.get(cacheKey)
  const cached = old?.until > Date.now() ? old.metadata : {}
  const metadata = {
    ...cached,
    ...(cached.name ? {} : token.name ? { name: token.name } : {}),
    ...(cached.symbol ? {} : token.symbol ? { symbol: token.symbol } : {}),
    ...(cached.imageUrl ? {} : token.image ? { imageUrl: token.image } : {}),
  }
  if (Object.keys(metadata).length) {
    maxAgeCache(solanaMetadataCache, 10_000, 24 * 60 * 60_000)
    solanaMetadataCache.set(cacheKey, { metadata, until: Date.now() + 24 * 60 * 60_000 })
  }
  asset.name ||= metadata.name
  asset.symbol ||= metadata.symbol
  asset.imageUrl ||= metadata.imageUrl
}
async function alchemySolanaRequest(method, params, key, { limit = MAX_UPSTREAM_BYTES, parse = JSON.parse } = {}) {
  const id = Date.now() % 2_000_000_000
  const url = `https://solana-mainnet.g.alchemy.com/v2/${key}`
  const { value, raw } = await fetchJson(url, {
    method: 'POST', body: { jsonrpc: '2.0', id, method, params },
    headers: { 'content-type': 'application/json' }, limit, timeout: 12_000, parse,
  })
  if (raw.includes(key) || value?.jsonrpc !== '2.0' || value?.id !== id ||
      Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error'))
    throw Error()
  if (value.error) throw Object.assign(Error(), { providerStatus: [-32005, -32429].includes(value.error.code) ? 429 : 502 })
  return value.result
}
async function solanaAssets(body, reply) {
  if (!exactFields(body, ['network', 'address', 'page']) || !validSolanaAddress(body?.address) ||
      (body?.page !== undefined && (!Number.isSafeInteger(body.page) || body.page < 1 || body.page > SOLANA_ASSET_MAX_PAGE))) {
    marketDiagnostic('request', 'invalid_solana_assets_request')
    return reply(400, { error: 'market_assets_invalid_request' })
  }
  let alchemy
  try { alchemy = await getAlchemyApiKey() }
  catch {
    marketDiagnostic('provider_setup', 'alchemy_secret_unavailable')
    return reply(503, { error: 'market_backend_unavailable' })
  }
  const page = body.page ?? 1
  try {
    const result = await alchemySolanaRequest('getAssetsByOwner_v2', {
      ownerAddress: body.address,
      page,
      limit: SOLANA_ASSET_PAGE_SIZE,
      options: { showFungible: true, showNativeBalance: true },
    }, alchemy, { limit: MAX_SOLANA_DAS_BYTES, parse: parseJsonPreservingLargeIntegers })
    const inventory = isObject(result?.assets) ? result.assets : result
    const lastIndexedSlot = inventory?.last_indexed_slot ?? result?.last_indexed_slot
    if (!isObject(inventory) || !Array.isArray(inventory.items) ||
        inventory.items.length > SOLANA_ASSET_PAGE_SIZE ||
        !Number.isSafeInteger(inventory.page) || inventory.page !== page ||
        !Number.isSafeInteger(inventory.limit) || inventory.limit < 1 || inventory.limit > SOLANA_ASSET_PAGE_SIZE ||
        !Number.isSafeInteger(inventory.total) || inventory.total < 0 ||
        (lastIndexedSlot !== undefined &&
          (!Number.isSafeInteger(lastIndexedSlot) || lastIndexedSlot < 0)))
      throw Error()
    const assets = []
    let invalid = 0
    for (const row of inventory.items) {
      // getAssetsByOwner returns NFTs and other DAS asset types alongside
      // fungible tokens. showFungible enables fungible rows; it does not filter
      // the response to fungibles. Known non-fungible interfaces are expected
      // and must not make a healthy fungible-token inventory look incomplete.
      if (isObject(row) && NON_FUNGIBLE_DAS_INTERFACES.has(row.interface)) continue
      const asset = sanitizeDasAsset(row, body.address)
      if (asset) {
        if (asset.balanceRaw !== '0') assets.push(asset)
      } else invalid++
    }
    // Alchemy remains authoritative for the owner inventory, mint, amount and
    // token program. Jupiter only fills missing descriptive metadata by exact
    // mint, and a provider failure never changes the balance response.
    if (process.env.JUPITER_API_SECRET_ARN) {
      const missingMetadata = assets
        .filter(asset => !asset.name || !asset.symbol || !asset.imageUrl)
        .slice(0, 100)
        .map(asset => asset.mint)
      if (missingMetadata.length) {
        try {
          const { lookupTokenMetadata } = require('./jupiterApi.cjs')
          const metadata = await lookupTokenMetadata(missingMetadata)
          for (const asset of assets) enrichSolanaMetadata(asset, metadata.get(asset.mint))
        } catch {
          // Metadata is optional. Preserve the validated Alchemy asset page.
        }
      }
    }
    const nextPage = page * inventory.limit < inventory.total ? page + 1 : undefined
    return reply(200, {
      network: 'solana-mainnet',
      address: body.address,
      provider: 'alchemy-das',
      page,
      total: inventory.total,
      ...(lastIndexedSlot !== undefined ? { lastIndexedSlot } : {}),
      assets,
      ...(nextPage ? { nextPage } : {}),
      ...(invalid ? { partial: true } : {}),
      capturedAt: new Date().toISOString(),
    })
  } catch (error) {
    marketDiagnostic('alchemy_das', error?.providerStatus === 429
      ? 'provider_throttled'
      : error?.providerStatus === 400 ? 'provider_rejected_request'
        : error?.providerFailure ? 'provider_network_failure'
          : 'provider_response_invalid')
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_assets_unavailable' })
  }
}
async function alchemySolanaNative(address, key) {
  const [genesis, result] = await Promise.all([
    alchemySolanaRequest('getGenesisHash', [], key, { timeout: 7000 }),
    alchemySolanaRequest('getBalance', [address, { commitment: 'confirmed' }], key, {
      timeout: 7000, parse: parseJsonPreservingLargeIntegers,
    }),
  ])
  const balance = dasBalance(object(result).value)
  if (genesis !== SOLANA_MAINNET_GENESIS || !isObject(result) ||
      !Number.isSafeInteger(result.context?.slot) || balance === undefined)
    throw Error()
  return { symbol: 'SOL', balanceRaw: balance, balance: decimalBalance(balance, 9), slot: result.context.slot }
}
async function solanaNativeBalance(body, reply) {
  if (!exactFields(body, ['network', 'address']) || !validSolanaAddress(body?.address))
    return reply(400, { error: 'market_assets_invalid_request' })
  let key
  try { key = await getAlchemyApiKey() }
  catch { return reply(503, { error: 'market_backend_unavailable' }) }
  try {
    const native = await alchemySolanaNative(body.address, key)
    return reply(200, { network: 'solana-mainnet', address: body.address, provider: 'alchemy',
      native, capturedAt: new Date().toISOString() })
  } catch (error) {
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_assets_unavailable' })
  }
}
function validPriceRequest(body) {
  if (exactFields(body, ['network', 'tokens']) && body.network === 'solana-mainnet' &&
      Array.isArray(body.tokens) && body.tokens.length >= 1 && body.tokens.length <= PRICE_TOKEN_LIMIT)
    return body.tokens.every(validSolanaAddress)
  return exactFields(body, ['chainId', 'tokens']) && validChainId(body.chainId) &&
    Array.isArray(body.tokens) && body.tokens.length >= 1 && body.tokens.length <= PRICE_TOKEN_LIMIT &&
    body.tokens.every(validAddress)
}
async function prices(event, reply) {
  const body = bodyOf(event)
  if (!validPriceRequest(body)) return reply(400, { error: 'market_prices_invalid_request' })
  const solana = body.network === 'solana-mainnet'
  const identity = address => solana ? address : address.toLowerCase()
  const network = solana ? body.network : CHAIN_ID[body.chainId].alchemy
  const tokens = [...new Map(body.tokens.map(address => [identity(address), address])).values()]
  try {
    let alchemyPrices = new Map()
    const uncachedTokens = tokens.filter(address => {
      const cached = priceCache.get(`${network}:${identity(address)}`)
      return !cached || cached.until <= Date.now()
    })
    if (uncachedTokens.length) {
      try {
        alchemyPrices = solana
          ? await alchemySolanaTokenPrices(uncachedTokens)
          : await alchemyTokenPrices(body.chainId, uncachedTokens)
      }
      catch {
        // LI.FI remains a bounded EVM display-price fallback. Solana token
        // discovery supplies a Jupiter price fallback in the wallet client.
      }
    }
    const rows = await mapLimit(tokens, 8, async address => {
      const key = `${network}:${identity(address)}`
      const cached = priceCache.get(key)
      if (cached?.until > Date.now()) return cached.price
      let price = alchemyPrices.get(identity(address)) ?? null
      if (!price && !solana) {
        const url = new URL('https://li.quest/v1/token')
        url.searchParams.set('chain', String(body.chainId))
        url.searchParams.set('token', address)
        try {
          const { value } = await fetchJson(url.toString(), { limit: 128 * 1024 })
          const token = sanitizeToken(value, body.chainId)
          const priceUsd = token?.priceUSD
          if (token && sameAddress(token.address, address) && priceUsd !== undefined && Number(priceUsd) > 0) {
            price = {
              address: token.address,
              priceUsd,
              ...(token.verificationStatus ? { verificationStatus: token.verificationStatus } : {}),
              provider: 'lifi',
              observedAt: new Date().toISOString(),
            }
          }
        } catch (error) {
          if (error?.providerStatus === 429 || error?.providerStatus === 502) throw error
        }
      }
      maxAgeCache(priceCache, 1000, 15_000)
      priceCache.set(key, { price, until: Date.now() + 15_000 })
      return price
    })
    const prices = rows.filter(Boolean)
    const returned = new Set(prices.map(item => identity(item.address)))
    const providers = new Set(prices.map(item => item.provider))
    return reply(200, {
      ...(solana ? { network } : { chainId: body.chainId }),
      ...(!solana ? { network } : {}),
      provider: providers.size === 1 ? [...providers][0] : providers.size ? 'mixed' : 'alchemy',
      prices,
      missingTokens: tokens.filter(address => !returned.has(identity(address))),
      capturedAt: new Date().toISOString(),
      cacheSeconds: 15,
    })
  } catch (error) {
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_prices_unavailable' })
  }
}
function validTopMarketRequest(body) {
  return exactFields(body, ['symbols']) && Array.isArray(body.symbols) &&
    body.symbols.length >= 1 && body.symbols.length <= TOP_MARKET_SYMBOLS.size &&
    body.symbols.every(symbol => typeof symbol === 'string' && TOP_MARKET_SYMBOLS.has(symbol)) &&
    new Set(body.symbols).size === body.symbols.length
}
async function topMarketPrices(event, reply) {
  const body = bodyOf(event)
  if (!validTopMarketRequest(body)) return reply(400, { error: 'market_prices_invalid_request' })
  const symbols = body.symbols
  const now = Date.now()
  const rows = new Map()
  const uncached = []
  for (const symbol of symbols) {
    const cached = topPriceCache.get(symbol)
    if (cached?.until > now) rows.set(symbol, cached.value)
    else uncached.push(symbol)
  }
  if (uncached.length) {
    try {
      const key = await getAlchemyApiKey()
      const url = new URL(`https://api.g.alchemy.com/prices/v1/${key}/tokens/by-symbol`)
      url.searchParams.set('symbols', uncached.join(','))
      url.searchParams.set('currency', 'USD')
      const { value, raw } = await fetchJson(url.toString(), { limit: 128 * 1024, timeout: 7000 })
      if (raw.includes(key) || !Array.isArray(value.data) || value.data.length > uncached.length) throw Error()
      const requested = new Set(uncached)
      const returned = new Set()
      for (const row of value.data) {
        const symbol = row?.symbol
        if (!isObject(row) || typeof symbol !== 'string' || !requested.has(symbol) || returned.has(symbol) ||
            !Array.isArray(row.prices) || row.prices.length > 10) continue
        returned.add(symbol)
        const usd = row.prices.find(price => isObject(price) &&
          typeof price.currency === 'string' && price.currency.toUpperCase() === 'USD')
        const observedAt = typeof usd?.lastUpdatedAt === 'string' ? Date.parse(usd.lastUpdatedAt) : NaN
        const ageMs = Date.now() - observedAt
        const priceUsd = typeof usd?.value === 'string' && DECIMAL_PRICE.test(usd.value) &&
          Number.isFinite(Number(usd.value)) && Number(usd.value) > 0 && Number(usd.value) <= 1e12 &&
          Number.isFinite(observedAt) && ageMs >= -60_000 && ageMs <= MAX_PRICE_AGE_MS
          ? usd.value : null
        const result = priceUsd === null ? null : {
          symbol, priceUsd, provider: 'alchemy', observedAt: new Date(observedAt).toISOString(),
        }
        maxAgeCache(topPriceCache, TOP_MARKET_SYMBOLS.size, 30_000)
        topPriceCache.set(symbol, { value: result, until: Date.now() + 30_000 })
        if (result) rows.set(symbol, result)
      }
      for (const symbol of uncached) {
        if (!returned.has(symbol)) {
          maxAgeCache(topPriceCache, TOP_MARKET_SYMBOLS.size, 30_000)
          topPriceCache.set(symbol, { value: null, until: Date.now() + 15_000 })
        }
      }
    } catch (error) {
      return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_prices_unavailable' })
    }
  }
  const prices = symbols.map(symbol => rows.get(symbol)).filter(Boolean)
  const priced = new Set(prices.map(row => row.symbol))
  return reply(200, { provider: 'alchemy', prices,
    missingSymbols: symbols.filter(symbol => !priced.has(symbol)),
    capturedAt: new Date().toISOString(), cacheSeconds: 30 })
}
function validTransferCursor(value) {
  return value === undefined || (exactFields(value, ['outgoing', 'incoming']) &&
    ['outgoing', 'incoming'].every(key =>
      value[key] === undefined || (safeString(value[key], 4096) && !/[^\x21-\x7e]/.test(value[key]))))
}
function normalizeTransfer(row, direction, chainId) {
  if (!isObject(row) || !TX_HASH.test(row.hash || '') ||
      !validAddress(row.from) || !validAddress(row.to) ||
      typeof row.blockNum !== 'string' || !HEX_UINT.test(row.blockNum) ||
      !ALLOWED_TRANSFER_CATEGORIES.has(row.category)) return null
  const rawValue = row.rawContract?.value
  const rawDecimals = row.rawContract?.decimal
  if (typeof rawValue !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(rawValue) ||
      typeof rawDecimals !== 'string' || !/^0x[0-9a-fA-F]{1,2}$/.test(rawDecimals)) return null
  const decimals = Number.parseInt(rawDecimals.slice(2), 16)
  if (decimals < 0 || decimals > 36) return null
  const tokenAddress = validAddress(row.rawContract?.address) ? row.rawContract.address : null
  const timestamp = typeof row.metadata?.blockTimestamp === 'string' &&
    Number.isFinite(Date.parse(row.metadata.blockTimestamp)) ? row.metadata.blockTimestamp : undefined
  const amount = decimalBalance(rawValue, decimals)
  return {
    chainId,
    hash: row.hash,
    blockNumber: row.blockNum,
    from: row.from,
    to: row.to,
    amountRaw: BigInt(rawValue).toString(),
    amount,
    decimals,
    asset: safeName(row.asset, 32),
    category: row.category,
    direction,
    ...(tokenAddress ? { tokenAddress } : {}),
    ...(timestamp ? { timestamp } : {}),
  }
}
async function transferPage(key, chainId, address, direction, fromBlock, toBlock, pageKey, categories) {
  const filter = {
    fromBlock,
    toBlock,
    ...(direction === 'outgoing' ? { fromAddress: address } : { toAddress: address }),
    category: categories,
    excludeZeroValue: true,
    withMetadata: true,
    maxCount: TRANSFER_PAGE_SIZE,
    ...(pageKey ? { pageKey } : {}),
  }
  const result = await alchemyRequest(chainId, 'alchemy_getAssetTransfers', [filter], key)
  if (!isObject(result) || !Array.isArray(result.transfers) || result.transfers.length > TRANSFER_PAGE_SIZE ||
      (result.pageKey !== undefined && typeof result.pageKey !== 'string')) throw Error()
  return {
    rows: result.transfers.map(row => normalizeTransfer(row, direction, chainId)).filter(Boolean),
    pageKey: safeString(result.pageKey, 4096) ? result.pageKey : '',
  }
}
async function transfers(event, reply) {
  const body = bodyOf(event)
  if (!exactFields(body, ['chainId', 'address', 'fromBlock', 'toBlock', 'cursor', 'categories']) ||
      !validChainId(body?.chainId) || !validAddress(body?.address) ||
      (body.fromBlock !== undefined && !parseBlock(body.fromBlock)) ||
      (body.toBlock !== undefined && !parseBlock(body.toBlock, true)) ||
      !validTransferCursor(body.cursor) ||
      (body.categories !== undefined && (!Array.isArray(body.categories) || body.categories.length < 1 ||
        body.categories.length > 3 || !body.categories.every(category => ALLOWED_TRANSFER_CATEGORIES.has(category)))) ||
      (body.categories?.includes('internal') && body.chainId === 4663))
    return reply(400, { error: 'market_transfers_invalid_request' })
  let key
  try { key = await alchemyForRequest() }
  catch { return reply(503, { error: 'market_backend_unavailable' }) }
  try {
    const latest = await alchemyRequest(body.chainId, 'eth_blockNumber', [], key)
    if (!HEX_UINT.test(latest)) throw Error()
    const latestNumber = BigInt(latest)
    const toBlock = body.toBlock ?? 'latest'
    const toNumber = toBlock === 'latest' ? latestNumber : BigInt(toBlock)
    const fromNumber = body.fromBlock === undefined
      ? (latestNumber > 10_000n ? latestNumber - 10_000n : 0n)
      : BigInt(body.fromBlock)
    if (fromNumber > toNumber || toNumber > latestNumber || toNumber - fromNumber > BigInt(TRANSFER_BLOCK_WINDOW))
      return reply(400, { error: 'market_transfers_block_range_invalid' })
    const fromBlock = `0x${fromNumber.toString(16)}`
    const safeToBlock = `0x${toNumber.toString(16)}`
    const categories = body.categories ?? ['external', 'erc20']
    const [outgoing, incoming] = await Promise.all([
      transferPage(key, body.chainId, body.address, 'outgoing', fromBlock, safeToBlock,
        body.cursor?.outgoing, categories),
      transferPage(key, body.chainId, body.address, 'incoming', fromBlock, safeToBlock,
        body.cursor?.incoming, categories),
    ])
    const unique = new Map()
    for (const row of [...outgoing.rows, ...incoming.rows]) {
      const key = `${row.hash.toLowerCase()}:${row.category}:${row.tokenAddress?.toLowerCase() ?? ''}:${row.direction}`
      unique.set(key, row)
    }
    const rows = [...unique.values()].sort((a, b) =>
      BigInt(a.blockNumber) === BigInt(b.blockNumber)
        ? b.hash.localeCompare(a.hash)
        : BigInt(a.blockNumber) > BigInt(b.blockNumber) ? -1 : 1)
    return reply(200, {
      chainId: body.chainId,
      address: body.address,
      provider: 'alchemy',
      fromBlock,
      toBlock: safeToBlock,
      transfers: rows,
      ...(outgoing.pageKey || incoming.pageKey ? {
        nextCursor: {
          ...(outgoing.pageKey ? { outgoing: outgoing.pageKey } : {}),
          ...(incoming.pageKey ? { incoming: incoming.pageKey } : {}),
        },
      } : {}),
      capturedAt: new Date().toISOString(),
    })
  } catch (error) {
    return reply(error?.providerStatus === 429 ? 429 : 502, { error: 'market_transfers_unavailable' })
  }
}
async function evmMarket(event, { issuer, identityIssuer, audience, reply }) {
  const auth = authorize(event, { issuer, identityIssuer, audience })
  if (auth) return authError(auth, reply)
  const method = event?.requestContext?.http?.method || event?.httpMethod
  const path = event?.rawPath || event?.path || '/'
  if (method === 'GET' && path === '/v1/market/networks') return networks(reply)
  if (method === 'POST' && path === '/v1/market/assets') return assets(event, reply)
  if (method === 'POST' && path === '/v1/market/prices') return prices(event, reply)
  if (method === 'POST' && path === '/v1/market/top-prices') return topMarketPrices(event, reply)
  if (method === 'POST' && path === '/v1/market/transfers') return transfers(event, reply)
  if (method === 'POST' && path === '/v1/trade/lifi/quote') return quote(event, reply)
  if (method === 'POST' && path === '/v1/trade/lifi/status') return lifiStatus(event, reply)
  return reply(404, { error: 'not_found' })
}

module.exports = { evmMarket }
