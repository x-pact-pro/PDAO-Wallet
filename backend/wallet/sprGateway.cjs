'use strict'

const { randomUUID } = require('node:crypto')
const { ownerKey, principalFromVerifiedAuthorizer } = require('../billing/contract.cjs')
const { methods, requestParams, validResult, units } = require('./sprContract.cjs')

const SECRET_ARN = /^arn:aws:secretsmanager:us-east-1:[0-9]{12}:secret:(?:privatedao|pdao)\/wallet\/[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/
const RESPONSE_BYTES = 256 * 1024
const DAY_MS = 86_400_000
let cachedCredential
let secrets

class SprError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
  }
}
async function credential(arn) {
  if (!SECRET_ARN.test(arn)) throw new SprError(503, 'spr_unavailable')
  if (cachedCredential?.arn === arn && cachedCredential.until > Date.now()) return cachedCredential.key
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
  secrets ??= new SecretsManagerClient({})
  const value = await secrets.send(new GetSecretValueCommand({ SecretId: arn }), { abortSignal: AbortSignal.timeout(4000) })
  const key = JSON.parse(value.SecretString).HELIUS_API_KEY
  if (typeof key !== 'string' || !/^[A-Za-z0-9._~-]{1,256}$/.test(key)) throw new SprError(503, 'spr_unavailable')
  cachedCredential = { arn, key, until: Date.now() + 60_000 }
  return key
}
function parseRequest(event, method) {
  if (event.isBase64Encoded || event.rawQueryString || Object.keys(event.queryStringParameters ?? {}).length ||
      typeof event.body !== 'string' || Buffer.byteLength(event.body) > 8192) return null
  try { return requestParams(method, JSON.parse(event.body)) }
  catch { return null }
}

async function reserveRead(db, table, owner, weight, now) {
  const { TransactWriteItemsCommand } = require('@aws-sdk/client-dynamodb')
  const day = Math.floor(now / DAY_MS)
  const update = (scope, cap) => ({ Update: {
    TableName: table, Key: { pk: { S: `SPR#${day}#${scope}` } },
    UpdateExpression: 'SET expiresAt = :ttl ADD #used :weight',
    ConditionExpression: 'attribute_not_exists(#used) OR #used <= :remaining',
    ExpressionAttributeNames: { '#used': 'usedUnits' },
    ExpressionAttributeValues: {
      ':weight': { N: String(weight) }, ':remaining': { N: String(cap - weight) },
      ':ttl': { N: String((day + 2) * DAY_MS / 1000) },
    },
  } })
  try {
    await db.send(new TransactWriteItemsCommand({ ClientRequestToken: randomUUID(),
      TransactItems: [update(`OWNER#${owner}`, 256), update('GLOBAL', 4096)] }), { abortSignal: AbortSignal.timeout(4000) })
  } catch (error) {
    if (error?.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')) {
      throw new SprError(429, 'spr_quota_exceeded')
    }
    throw new SprError(503, 'spr_unavailable')
  }
}

async function readEnvelope(response) {
  const invalid = () => new SprError(502, 'spr_invalid_response')
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
      Number(response.headers.get('content-length')) > RESPONSE_BYTES || !response.body) {
    await response.body?.cancel()
    throw invalid()
  }
  const chunks = []
  let size = 0
  // Measure decoded bytes as they arrive, including chunked/compressed replies.
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > RESPONSE_BYTES) throw invalid()
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) }
  catch { throw invalid() }
}
async function providerRead(method, params, key) {
  const url = new URL(`/v1/spr/${method}`, 'https://mainnet.helius-rpc.com')
  url.searchParams.set('api-key', key)
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '1', method, params }) })
    if (!response.ok) {
      await response.body?.cancel()
      throw new SprError(502, 'spr_provider_error')
    }
    const envelope = await readEnvelope(response)
    if (envelope?.jsonrpc !== '2.0' || envelope.id !== '1' ||
        Object.hasOwn(envelope, 'error') === Object.hasOwn(envelope, 'result')) throw new SprError(502, 'spr_invalid_response')
    if (envelope.error !== undefined) {
      if (!Number.isInteger(envelope.error?.code) || typeof envelope.error.message !== 'string') throw new SprError(502, 'spr_invalid_response')
      if (envelope.error.code === -32016) throw new SprError(503, 'spr_indexer_behind')
      throw new SprError(502, 'spr_provider_error')
    }
    const result = envelope.result
    if (!validResult(method, params, result) || JSON.stringify(result).includes(key)) throw new SprError(502, 'spr_invalid_response')
    return result
  } catch (error) {
    // Transport, provider and SDK exceptions may contain the credential-bearing URL.
    throw error instanceof SprError ? error : new SprError(502, 'spr_provider_error')
  }
}

async function sprRead(event, method, { db, table, issuer, identityIssuer, audience, reply }) {
  let principal
  try { principal = principalFromVerifiedAuthorizer(event, { issuer, identityIssuer, audience }) }
  catch (error) {
    return error.statusCode === 401 ? reply(401, { error: 'authentication_required' }) : reply(503, { error: 'spr_unavailable' })
  }
  if (!methods.has(method)) return reply(404, { error: 'spr_unknown_method' })
  const arn = process.env.HELIUS_SPR_SECRET_ARN
  if (!arn) return reply(503, { error: 'spr_unconfigured' })
  const params = parseRequest(event, method)
  if (!params) return reply(400, { error: 'spr_invalid_request' })
  try {
    if (!table) throw new SprError(503, 'spr_unavailable')
    const key = await credential(arn)
    const now = Date.now()
    if (principal.expiresAt <= now) return reply(401, { error: 'authentication_required' })
    // An upstream attempt counts even if its response is lost. No tags, cursor, leaf or signature are persisted.
    await reserveRead(db, table, ownerKey(principal, now), units(params), now)
    const result = await providerRead(method, params, key)
    return reply(200, { network: 'mainnet', method, result })
  } catch (error) {
    return error instanceof SprError ? reply(error.status, { error: error.message }) : reply(503, { error: 'spr_unavailable' })
  }
}

module.exports = { sprRead }
