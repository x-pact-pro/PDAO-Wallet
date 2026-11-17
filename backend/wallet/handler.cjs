// PDAO Wallet cloud backup API. Stores ciphertext only; never stores mnemonics or plaintext keys.
const { DynamoDBClient, PutItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb')
const { createHash } = require('node:crypto')
const db = new DynamoDBClient({})
const TABLE = process.env.TABLE_NAME
const reply = (statusCode, data) => ({ statusCode,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
  body: JSON.stringify(data) })
const validVault = x => typeof x === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(x)
const safeObject = x => x && typeof x === 'object' && !Array.isArray(x)
const authSubject = event => {
  const sub = event?.requestContext?.authorizer?.jwt?.claims?.sub
  return typeof sub === 'string' && sub.length > 0 && sub.length <= 256 ? sub : ''
}
const bodyOf = event => {
  if (typeof event.body !== 'string' || event.body.length > 160000) return null
  try { const value = JSON.parse(event.body); return safeObject(value) ? value : null }
  catch { return null }
}
const KEYS = new Set(['id','label','mode','ownerSub','ethereumAddress','solanaAddress',
  'encrypted','salt','iv','createdAt','version','protection','credentialId','vaultId'])
function validEncryptedRecord(record, vaultId, sub) {
  if (!safeObject(record) || Object.keys(record).some(x => !KEYS.has(x))) return false
  if (record.version !== 2 || record.protection !== 'passkey' || record.ownerSub !== sub || record.vaultId !== vaultId) return false
  if (typeof record.credentialId !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(record.credentialId)) return false
  if (typeof record.encrypted !== 'string' || !/^[A-Za-z0-9+/=]{32,150000}$/.test(record.encrypted)) return false
  if (typeof record.iv !== 'string' || !/^[A-Za-z0-9+/=]{12,64}$/.test(record.iv)) return false
  if (typeof record.solanaAddress !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(record.solanaAddress)) return false
  if (typeof record.ethereumAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(record.ethereumAddress)) return false
  if (typeof record.id !== 'string' || record.id.length > 100) return false
  return JSON.stringify(record).length <= 120000
}
exports.handler = async event => {
  const method = event?.requestContext?.http?.method || event?.httpMethod
  const path = event?.rawPath || event?.path || '/'
  try {
    if (method === 'POST' && path === '/v1/vaults') {
      const sub = authSubject(event)
      if (!sub) return reply(401, { error: 'authentication_required' })
      const body = bodyOf(event)
      const vaultId = body?.vaultId
      const record = body?.wallet || body?.record
      if (!validVault(vaultId) || !validEncryptedRecord(record, vaultId, sub))
        return reply(400, { error: 'invalid_or_unowned_encrypted_vault' })
      try {
        await db.send(new PutItemCommand({ TableName: TABLE, Item: {
          pk: { S: 'VAULT#' + vaultId }, ownerSub: { S: sub },
          record: { S: JSON.stringify(record) }, createdAt: { S: new Date().toISOString() },
          type: { S: 'PASSKEY_VAULT' }
        }, ConditionExpression: 'attribute_not_exists(pk)' }))
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') return reply(409, { error: 'vault_exists' })
        throw error
      }
      return reply(201, { stored: true })
    }
    if (method === 'GET' && path.startsWith('/v1/vaults/')) {
      const sub = authSubject(event)
      if (!sub) return reply(401, { error: 'authentication_required' })
      const vaultId = decodeURIComponent(path.slice('/v1/vaults/'.length))
      if (!validVault(vaultId)) return reply(400, { error: 'invalid_vault' })
      const found = await db.send(new GetItemCommand({ TableName: TABLE,
        Key: { pk: { S: 'VAULT#' + vaultId } }, ConsistentRead: true }))
      // Legacy records without an ownerSub must not be exposed to any authenticated user.
      if (!found.Item?.record?.S || found.Item?.ownerSub?.S !== sub) return reply(404, { error: 'vault_not_found' })
      const record = JSON.parse(found.Item.record.S)
      if (!validEncryptedRecord(record, vaultId, sub)) return reply(404, { error: 'vault_not_found' })
      return reply(200, { wallet: record })
    }
    if (method === 'POST' && path === '/v1/early-access') {
      const body = bodyOf(event)
      const email = String(body?.email || '').trim().toLowerCase()
      const name = String(body?.name || '').trim().slice(0, 100)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
        return reply(400, { error: 'invalid_email' })
      const id = createHash('sha256').update(email).digest('hex')
      try {
        await db.send(new PutItemCommand({ TableName: TABLE, Item: {
          pk: { S: 'EARLY#' + id }, email: { S: email },
          name: { S: name || 'PDAO Wallet user' }, createdAt: { S: new Date().toISOString() },
          status: { S: 'EARLY_ACCESS' }, source: { S: 'wallet.privatedao.org' }
        }, ConditionExpression: 'attribute_not_exists(pk)' }))
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') return reply(200, { registered: true, existing: true })
        throw error
      }
      return reply(201, { registered: true })
    }
    return reply(404, { error: 'not_found' })
  } catch (error) {
    console.error('wallet_api_failure', { method, path, name: error?.name })
    return reply(500, { error: 'internal_error' })
  }
}
