// PDAO Wallet cloud backup API. Stores ciphertext only; never stores mnemonics or plaintext keys.
const { DynamoDBClient, PutItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb')
const { createHash } = require('node:crypto')
const { principalFromVerifiedAuthorizer, unconfiguredBillingStatus } = require('../billing/contract.cjs')
const defaultDb = new DynamoDBClient({})
const TABLE = process.env.TABLE_NAME
const AUDIT_ENABLED = process.env.PDAO_AUDIT_ENABLED !== 'false'
function audit(action, outcome, sub) {
  if (!AUDIT_ENABLED) return
  const subjectTag = typeof sub === 'string' && sub.length
    ? createHash('sha256').update(sub).digest('hex').slice(0, 16) : 'anonymous'
  // Known event vocabulary only. Never log URLs, email, ciphertext, bearer tokens, mnemonic or vaultId.
  console.info(JSON.stringify({ type: 'PDAO_WALLET_SECURITY_EVENT', action, outcome, subjectTag }))
}
const normalizeIssuer = value => String(value || '').replace(/\/+$/, '')
const AUTH_ISSUER = normalizeIssuer(process.env.AUTH_ISSUER)
const AUTH_ISSUER_ALIASES = String(process.env.AUTH_ISSUER_ALIASES || '')
  .split(',').map(normalizeIssuer).filter(Boolean)
const AUTH_ISSUERS = [...new Set([AUTH_ISSUER, ...AUTH_ISSUER_ALIASES].filter(Boolean))]
// Keep the original Auth0 tenant as the stable DynamoDB owner-key namespace.
// This affects account-key continuity only when the issuer itself is verified.
const AUTH_IDENTITY_ISSUER = normalizeIssuer(process.env.AUTH_IDENTITY_ISSUER || AUTH_ISSUER)
const AUTH_ISSUER_URLS = AUTH_ISSUERS.map(issuer => `${issuer}/`)
const AUTH_IDENTITY_ISSUER_URL = AUTH_IDENTITY_ISSUER ? `${AUTH_IDENTITY_ISSUER}/` : ''
const AUTH_AUDIENCE = process.env.AUTH_AUDIENCE || 'https://wallet.privatedao.org/api'
const reply = (statusCode, data) => ({ statusCode,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
  body: JSON.stringify(data) })
const SUPPLY_TEXT = Object.freeze({
  '/api/supply/total.txt': '958972305.484242',
  '/api/supply/circulating.txt': '928972305.484242',
})
const supplyReply = body => ({ statusCode: 200,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
  body })
const validVault = x => typeof x === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(x)
const safeObject = x => x && typeof x === 'object' && !Array.isArray(x)
const authSubject = event => {
  try {
    return principalFromVerifiedAuthorizer(event, {
      issuer: AUTH_ISSUER_URLS,
      identityIssuer: AUTH_IDENTITY_ISSUER_URL,
      audience: AUTH_AUDIENCE,
    }).subject
  } catch {
    return ''
  }
}
const vaultKey = (sub, vaultId) => 'VAULT#' + createHash('sha256').update(sub).digest('hex') + '#' + vaultId
const legacyVaultKey = vaultId => 'VAULT#' + vaultId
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
exports.handler = async (event, runtime = {}) => {
  const db = runtime?.db || defaultDb
  const method = event?.requestContext?.http?.method || event?.httpMethod
  const path = event?.rawPath || event?.path || '/'
  let action = method === 'GET' ? 'vault_read' : 'api_write'
  try {
    if (method === 'GET' && Object.hasOwn(SUPPLY_TEXT, path)) return supplyReply(SUPPLY_TEXT[path])
    if (method === 'POST' && path === '/v1/trade/solana-rpc') {
      const { jupiterTradeRpc } = require('./jupiterRpc.cjs')
      return await jupiterTradeRpc(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, db })
    }
    if (method === 'POST' && path === '/v1/trade/solana-rpc/public') {
      const { jupiterTradeRpc } = require('./jupiterRpc.cjs')
      return await jupiterTradeRpc(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, allowAnonymous: true, db })
    }
    if (method === 'POST' && path === '/v1/trade/evm-rpc') {
      const { evmTradeRpc } = require('./evmTradeRpc.cjs')
      return await evmTradeRpc(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, db })
    }
    if (method === 'POST' && path === '/v1/trade/jupiter') {
      const { proxy } = require('./jupiterApi.cjs')
      return await proxy(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, db })
    }
    if (method === 'POST' && path === '/v1/trade/jupiter/public') {
      const { proxy } = require('./jupiterApi.cjs')
      return await proxy(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, allowAnonymous: true, db })
    }
    if ((method === 'GET' && path === '/v1/market/networks') ||
        (method === 'POST' && [
          '/v1/market/assets', '/v1/market/prices', '/v1/market/top-prices', '/v1/market/transfers',
          '/v1/trade/lifi/quote', '/v1/trade/lifi/status',
        ].includes(path))) {
      const { evmMarket } = require('./evmMarket.cjs')
      return await evmMarket(event, { issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply, db })
    }
    if (method === 'POST' && path.startsWith('/v1/spr/')) {
      const { sprRead } = require('./sprGateway.cjs')
      return await sprRead(event, path.slice('/v1/spr/'.length), { db, table: TABLE,
        issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE, reply })
    }
    if (method === 'GET' && path === '/v1/billing/status') {
      // API Gateway verifies the JWT. Never trust a principal, receipt or paid
      // flag from the body/headers. No simulation service or database is invoked.
      try {
        principalFromVerifiedAuthorizer(event, {
          issuer: AUTH_ISSUER_URLS, identityIssuer: AUTH_IDENTITY_ISSUER_URL, audience: AUTH_AUDIENCE,
          publicClientIds: (process.env.BILLING_HUMAN_CLIENT_IDS || '').split(',').map(id => id.trim()),
        })
      } catch (error) {
        return reply(error.statusCode === 503 ? 503 : 401, {
          error: error.statusCode === 503 ? 'billing_unavailable' : 'authentication_required',
        })
      }
      return reply(200, unconfiguredBillingStatus())
    }
    if (path.startsWith('/v1/exchange/coinbase/')) {
      // The renderer bundles this local module into the single-file Lambda.
      const { createCoinbaseOAuthRouter, createDynamoOAuthStore } = require('./coinbaseOAuth.cjs')
      const { getCoinbaseConfig } = require('./coinbaseConfig.cjs')
      return await createCoinbaseOAuthRouter({ authSubject,
        store: createDynamoOAuthStore(db, TABLE, require('@aws-sdk/client-dynamodb')),
        getConfig: getCoinbaseConfig,
      })(event)
    }
    if (method === 'POST' && path === '/v1/vaults') {
      const sub = authSubject(event)
      if (!sub) { audit('vault_write', 'denied', ''); return reply(401, { error: 'authentication_required' }) }
      const body = bodyOf(event)
      const vaultId = body?.vaultId
      const record = body?.wallet || body?.record
      if (!validVault(vaultId) || !validEncryptedRecord(record, vaultId, sub)) {
        audit('vault_write', 'invalid', sub)
        return reply(400, { error: 'invalid_or_unowned_encrypted_vault' })
      }
      try {
        await db.send(new PutItemCommand({ TableName: TABLE, Item: {
          pk: { S: vaultKey(sub, vaultId) }, ownerSub: { S: sub },
          record: { S: JSON.stringify(record) }, createdAt: { S: new Date().toISOString() },
          type: { S: 'PASSKEY_VAULT' }
        }, ConditionExpression: 'attribute_not_exists(pk)' }))
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') { audit('vault_write', 'conflict', sub); return reply(409, { error: 'vault_exists' }) }
        throw error
      }
      audit('vault_write', 'success', sub)
      return reply(201, { stored: true })
    }
    if (method === 'GET' && path.startsWith('/v1/vaults/')) {
      const sub = authSubject(event)
      if (!sub) { audit('vault_read', 'denied', ''); return reply(401, { error: 'authentication_required' }) }
      let vaultId
      try { vaultId = decodeURIComponent(path.slice('/v1/vaults/'.length)) }
      catch { audit('vault_read', 'invalid', sub); return reply(400, { error: 'invalid_vault' }) }
      if (!validVault(vaultId)) { audit('vault_read', 'invalid', sub); return reply(400, { error: 'invalid_vault' }) }
      const key = vaultKey(sub, vaultId)
      let found = await db.send(new GetItemCommand({ TableName: TABLE,
        Key: { pk: { S: key } }, ConsistentRead: true }))
      // One-way, owner-verified migration preserves existing backups without retaining the global namespace.
      if (!found.Item?.record?.S) {
        const legacy = await db.send(new GetItemCommand({ TableName: TABLE,
          Key: { pk: { S: legacyVaultKey(vaultId) } }, ConsistentRead: true }))
        if (legacy.Item?.record?.S && legacy.Item?.ownerSub?.S === sub) {
          const migrated = { ...legacy.Item, pk: { S: key }, migratedAt: { S: new Date().toISOString() } }
          if (process.env.PDAO_API_SHADOW_READ_ONLY !== 'true') {
            try {
              await db.send(new PutItemCommand({ TableName: TABLE, Item: migrated,
                ConditionExpression: 'attribute_not_exists(pk)' }))
            } catch (error) {
              if (error?.name !== 'ConditionalCheckFailedException') throw error
            }
          }
          found = { Item: migrated }
        }
      }
      // Legacy records without an ownerSub must not be exposed to any authenticated user.
      if (!found.Item?.record?.S || found.Item?.ownerSub?.S !== sub) { audit('vault_read', 'not_found', sub); return reply(404, { error: 'vault_not_found' }) }
      const record = JSON.parse(found.Item.record.S)
      if (!validEncryptedRecord(record, vaultId, sub)) { audit('vault_read', 'not_found', sub); return reply(404, { error: 'vault_not_found' }) }
      audit('vault_read', 'success', sub)
      return reply(200, { wallet: record })
    }
    if (path === '/v1/cards/early-access' && (method === 'GET' || method === 'POST')) {
      action = method === 'GET' ? 'card_early_access_read' : 'card_early_access_write'
      const sub = authSubject(event)
      if (!sub) { audit(action, 'denied', ''); return reply(401, { error: 'authentication_required' }) }
      const type = 'CARD_EARLY_ACCESS'
      const key = { pk: { S: type + '#' + createHash('sha256').update(sub).digest('hex') } }
      if (method === 'POST') {
        try {
          await db.send(new PutItemCommand({ TableName: TABLE,
            Item: { ...key, ownerSub: { S: sub }, type: { S: type }, createdAt: { S: new Date().toISOString() } },
            ConditionExpression: 'attribute_not_exists(pk)' }))
        } catch (error) {
          if (error?.name !== 'ConditionalCheckFailedException') throw error
        }
      }
      // Confirm both new and duplicate enrollments with the same owner-bound status read.
      const { Item } = await db.send(new GetItemCommand({ TableName: TABLE, Key: key, ConsistentRead: true }))
      if (Item && (Item.ownerSub?.S !== sub || Item.type?.S !== type)) throw new Error('Invalid Card enrollment')
      if (!Item && method === 'POST') throw new Error('Card enrollment missing after write')
      audit(action, 'success', sub)
      return reply(200, { enrolled: Boolean(Item) })
    }
    if (method === 'POST' && path === '/v1/early-access') {
      const body = bodyOf(event)
      const email = String(body?.email || '').trim().toLowerCase()
      const name = String(body?.name || '').replace(/[<>\r\n\t]/g, ' ').trim().slice(0, 100)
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
        if (error?.name === 'ConditionalCheckFailedException') { audit('early_access', 'accepted', ''); return reply(202, { received: true }) }
        throw error
      }
      audit('early_access', 'accepted', '')
      return reply(202, { received: true })
    }
    return reply(404, { error: 'not_found' })
  } catch (error) {
    audit(action, 'internal_error', '')
    console.error('wallet_api_failure', { name: error?.name })
    return reply(500, { error: 'internal_error' })
  }
}
