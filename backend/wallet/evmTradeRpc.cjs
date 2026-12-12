'use strict'

const { principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')
const { getAlchemyApiKey } = require('./providerSecrets.cjs')

const CHAINS = Object.freeze({
  1: 'eth-mainnet',
  8453: 'base-mainnet',
  42161: 'arb-mainnet',
  4663: 'robinhood-mainnet',
  5042: 'arc-mainnet',
})
const MAX_BODY_BYTES = 160 * 1024
const MAX_RESPONSE_BYTES = 512 * 1024
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const HASH = /^0x[0-9a-fA-F]{64}$/
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/
const BLOCK = /^(?:latest|pending|safe|finalized|earliest|0x(?:0|[1-9a-fA-F][0-9a-fA-F]*))$/
const METHODS = new Set([
  'eth_chainId',
  'eth_call',
  'eth_estimateGas',
  'eth_getCode',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_getBlockByNumber',
  'eth_getTransactionCount',
  'eth_getBalance',
  'eth_sendRawTransaction',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_blockNumber',
])

function fields(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key))
}

function blockReference(value) {
  return (typeof value === 'string' && BLOCK.test(value)) ||
    (fields(value, ['blockHash', 'requireCanonical']) && HASH.test(value.blockHash) && value.requireCanonical === true)
}

function validTransaction(value, requireFrom = false) {
  if (!fields(value, ['from', 'to', 'gas', 'gasPrice', 'value', 'data', 'input',
    'maxFeePerGas', 'maxPriorityFeePerGas', 'type', 'accessList'])) return false
  if (value.from !== undefined && !ADDRESS.test(value.from)) return false
  if (value.to !== undefined && !ADDRESS.test(value.to)) return false
  if ((requireFrom && value.from === undefined) || value.to === undefined) return false
  for (const field of ['gas', 'gasPrice', 'value', 'maxFeePerGas', 'maxPriorityFeePerGas', 'type']) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' ||
        value[field].length > 66 || !QUANTITY.test(value[field]))) return false
  }
  const data = value.data ?? value.input
  if (typeof data !== 'string' || data.length > 131_074 || !DATA.test(data)) return false
  if (value.data !== undefined && value.input !== undefined && value.data !== value.input) return false
  if (value.accessList !== undefined && (!Array.isArray(value.accessList) || value.accessList.length > 128)) return false
  return true
}

function validRequest(request) {
  if (!fields(request, ['jsonrpc', 'id', 'method', 'params']) || request.jsonrpc !== '2.0' ||
      !(Number.isSafeInteger(request.id) || (typeof request.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(request.id))) ||
      !METHODS.has(request.method) || !Array.isArray(request.params)) return false
  const params = request.params
  switch (request.method) {
    case 'eth_chainId':
    case 'eth_gasPrice':
    case 'eth_maxPriorityFeePerGas':
    case 'eth_blockNumber':
      return params.length === 0
    case 'eth_call':
      return (params.length === 1 || params.length === 2) && validTransaction(params[0]) &&
        (params[1] === undefined || blockReference(params[1]))
    case 'eth_estimateGas':
      return (params.length === 1 || params.length === 2) && validTransaction(params[0], true) &&
        (params[1] === undefined || (typeof params[1] === 'string' && BLOCK.test(params[1])))
    case 'eth_getCode':
      return params.length === 2 && typeof params[0] === 'string' && ADDRESS.test(params[0]) &&
        blockReference(params[1])
    case 'eth_getBlockByNumber':
      return params.length === 2 && typeof params[0] === 'string' && BLOCK.test(params[0]) && params[1] === false
    case 'eth_getTransactionCount':
    case 'eth_getBalance':
      return params.length === 2 && typeof params[0] === 'string' && ADDRESS.test(params[0]) &&
        blockReference(params[1])
    case 'eth_sendRawTransaction':
      return params.length === 1 && typeof params[0] === 'string' &&
        params[0].length >= 4 && params[0].length <= MAX_BODY_BYTES && /^0x(?:[0-9a-fA-F]{2})+$/.test(params[0])
    case 'eth_getTransactionReceipt':
    case 'eth_getTransactionByHash':
      return params.length === 1 && typeof params[0] === 'string' && HASH.test(params[0])
    default:
      return false
  }
}

function parseBody(event) {
  if (event?.isBase64Encoded || event?.rawQueryString ||
      Object.keys(event?.queryStringParameters ?? {}).length > 0 ||
      typeof event?.body !== 'string' || Buffer.byteLength(event.body) > MAX_BODY_BYTES) return null
  try {
    const request = JSON.parse(event.body)
    return validRequest(request) ? request : null
  } catch { return null }
}

function chainIdFrom(event) {
  const headers = event?.headers ?? {}
  const value = headers['x-pdao-chain-id'] ?? headers['X-Pdao-Chain-Id'] ?? headers['X-PDAO-CHAIN-ID']
  if (typeof value !== 'string' || !/^(?:1|8453|42161|4663|5042)$/.test(value)) return 0
  return Number(value)
}

async function readBody(response) {
  const declared = Number(response.headers.get('content-length'))
  if (!response.body || (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES)) {
    await response.body?.cancel()
    throw Error()
  }
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_RESPONSE_BYTES) throw Error()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

async function evmTradeRpc(event, { issuer, identityIssuer, audience, reply }) {
  try {
    principalFromVerifiedAuthorizer(event, {
      issuer, identityIssuer, audience,
      publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS || '').split(',').map(value => value.trim()),
    })
  } catch (error) {
    const status = error?.statusCode === 401 ? 401 : 503
    return reply(status, { error: status === 401 ? 'authentication_required' : 'trade_rpc_unavailable' })
  }

  const chainId = chainIdFrom(event)
  const request = parseBody(event)
  if (!chainId || !request) return reply(400, { error: 'trade_rpc_invalid_request' })

  let key
  try { key = await getAlchemyApiKey() }
  catch { return reply(503, { error: 'trade_rpc_unavailable' }) }

  const id = request.id
  const url = `https://${CHAINS[chainId]}.g.alchemy.com/v2/${key}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(8000),
      redirect: 'manual',
      credentials: 'omit',
    })
    if (response.status === 429) {
      await response.body?.cancel()
      return reply(429, { error: 'trade_rpc_rate_limited' })
    }
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      return reply(502, { error: 'trade_rpc_provider_unavailable' })
    }
    const raw = await readBody(response)
    if (raw.includes(key)) return reply(502, { error: 'trade_rpc_provider_unavailable' })
    let result
    try { result = JSON.parse(raw) } catch { return reply(502, { error: 'trade_rpc_provider_unavailable' }) }
    if (!result || result.jsonrpc !== '2.0' || result.id !== id ||
        Object.hasOwn(result, 'result') === Object.hasOwn(result, 'error')) {
      return reply(502, { error: 'trade_rpc_provider_unavailable' })
    }
    if (request.method === 'eth_chainId') {
      if (typeof result.result !== 'string' || !QUANTITY.test(result.result) || BigInt(result.result) !== BigInt(chainId)) {
        return reply(502, { error: 'trade_rpc_network_mismatch' })
      }
    }
    if (Object.hasOwn(result, 'error')) {
      const code = Number.isSafeInteger(result.error?.code) ? result.error.code : -32000
      const rateLimited = [-32005, -32429].includes(code)
      return reply(rateLimited ? 429 : 200, {
        jsonrpc: '2.0', id, error: { code, message: 'Alchemy RPC request failed.' },
      })
    }
    if (!fields(result, ['jsonrpc', 'id', 'result'])) return reply(502, { error: 'trade_rpc_provider_unavailable' })
    return { ...reply(200, null), body: raw }
  } catch {
    return reply(502, { error: 'trade_rpc_provider_unavailable' })
  }
}

module.exports = { evmTradeRpc }
