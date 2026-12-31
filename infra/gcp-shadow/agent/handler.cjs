'use strict'

const { createHash } = require('node:crypto')

const TABLE = 'pdao-wallet-agent-bot-config'
const PAGE_SIZE = 200
const MAX_BODY_BYTES = 32_768
const ALLOWED_ORIGINS = new Set([
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
  'https://wallet.privatedao.org',
])
const ALLOWED_METHODS = new Set(['GET', 'PUT', 'DELETE'])
const botFields = new Set(['name', 'network', 'strategy', 'tokens', 'maxOrder', 'dailyBudget', 'slippage', 'stopLoss', 'takeProfit', 'privacyMode', 'teamBots'])
const numericLimits = { maxOrder: 1_000_000, dailyBudget: 1_000_000, slippage: 10_000, stopLoss: 1_000, takeProfit: 1_000 }
const secretTextShape = /-----BEGIN [A-Z ]*(?:PRIVATE|SECRET) KEY-----|(?:^|[\s,;=])(?:api[_-]?key|private[_-]?key|secret|mnemonic|seed|password|access[_-]?token)\s*[:=]|(?:^|[\s,;=])(?:sk|pk|rk)_(?:live|test|prod)_[A-Za-z0-9_-]{8,}(?:$|[\s,;])/i
const hexSecretShape = /^(?:0x)?[a-f0-9]{64}$/i
const base58SecretShape = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/

const headersFor = origin => ({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  ...(origin && ALLOWED_ORIGINS.has(origin) ? {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '300',
    vary: 'Origin',
  } : {}),
})

function reply(res, origin, status, body) {
  res.writeHead(status, headersFor(origin))
  res.end(body === undefined ? '' : JSON.stringify(body))
}

function parsePath(req) {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    const parts = url.pathname.split('/').slice(1).map(part => decodeURIComponent(part))
    return { url, parts }
  } catch {
    return null
  }
}

function bearerToken(value) {
  if (typeof value !== 'string' || value.length > 8192) return ''
  return /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value)?.[1] || ''
}

function scopeSet(claims) {
  const scopes = new Set()
  for (const raw of [claims?.scope, claims?.scp, claims?.scopes]) {
    const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s+/) : []
    for (const value of values) if (typeof value === 'string' && value.trim()) scopes.add(value.trim())
  }
  return scopes
}

const itemKey = (botId, suffix) => `BOT#${botId}#${suffix}`
const documentId = (agentSub, resourceKey) => createHash('sha256')
  .update(TABLE).update('\0').update(agentSub).update('\0').update(resourceKey).digest('hex')

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) && !hasSecretShape(value)
}

function validFile(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}\.json$/.test(value) &&
    !value.includes('..') && !hasSecretShape(value.replace(/\.json$/i, ''))
}

function hasSecretShape(value) {
  if (typeof value !== 'string') return false
  const normalized = value.trim()
  return secretTextShape.test(normalized) || hexSecretShape.test(normalized) || base58SecretShape.test(normalized)
}

const safeText = (value, maximum) => typeof value === 'string' && value.length <= maximum &&
  !/[\u0000-\u001f]/.test(value) && !hasSecretShape(value)

function validateSettings(value) {
  const entries = Object.entries(value)
  if (!entries.length || entries.some(([key]) => !botFields.has(key))) return 'Use only the supported bot setting fields.'
  for (const [key, entry] of entries) {
    if (key === 'network' && !['Solana Mainnet', 'Base', 'Ethereum'].includes(entry)) return 'Unsupported bot network.'
    if (key === 'privacyMode' && !['public_only', 'private_only', 'mixed'].includes(entry)) return 'Unsupported privacy setting.'
    if (key === 'teamBots') {
      const teamFields = new Set(['id', 'name', 'role', 'strategy', 'scope', 'enabled', 'routeId'])
      if (!Array.isArray(entry) || entry.length > 25) return 'The team bot list is invalid.'
      const ids = new Set()
      for (const bot of entry) {
        if (!bot || typeof bot !== 'object' || Array.isArray(bot) || Object.keys(bot).some(field => !teamFields.has(field)))
          return 'A team bot entry has unsupported fields.'
        if (!validId(bot.id) || ids.has(bot.id)) return 'A team bot identifier is invalid or repeated.'
        ids.add(bot.id)
        for (const field of ['name', 'role', 'strategy', 'scope'])
          if (!safeText(bot[field], 120)) return 'A team bot text value is invalid.'
        if (typeof bot.enabled !== 'boolean' || (bot.routeId !== undefined && !safeText(bot.routeId, 160)))
          return 'A team bot route setting is invalid.'
      }
    }
    if (['name', 'strategy', 'tokens'].includes(key) && !safeText(entry, key === 'tokens' ? 512 : 120))
      return 'A bot setting has an invalid text value.'
    if (Object.hasOwn(numericLimits, key)) {
      if (typeof entry !== 'string' || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(entry.trim()))
        return 'A numeric bot setting must be a non-negative number encoded as text.'
      const parsed = Number(entry)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > numericLimits[key])
        return 'A numeric bot setting exceeds its allowed range.'
    }
  }
  return null
}

async function parseBody(req, maxBytes = MAX_BODY_BYTES) {
  const contentType = req.headers?.['content-type'] || ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return { unsupported: true }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > maxBytes) return { tooLarge: true }
      chunks.push(bytes)
    }
  } catch {
    return { error: 'A JSON body is required.' }
  }
  if (!chunks.length) return { error: 'A JSON body is required.' }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'A JSON object is required.' }
    return { value }
  } catch {
    return { error: 'The request body is not valid JSON.' }
  }
}

function decodeCursor(token, prefix) {
  if (token === null) return { resourceKey: null }
  if (typeof token !== 'string' || token.length < 1 || token.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(token))
    return { error: true }
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) ||
      Object.keys(decoded).length !== 1 || typeof decoded.resourceKey !== 'string' ||
      decoded.resourceKey.length > 512 || !decoded.resourceKey.startsWith(prefix)) return { error: true }
    return { resourceKey: decoded.resourceKey }
  } catch {
    return { error: true }
  }
}

function encodeCursor(resourceKey, prefix) {
  if (typeof resourceKey !== 'string' || !resourceKey.startsWith(prefix)) throw new Error('invalid_cursor_key')
  return Buffer.from(JSON.stringify({ resourceKey })).toString('base64url')
}

function storedValue(snapshot, agentSub, resourceKey) {
  if (!snapshot?.exists) return null
  const data = snapshot.data()
  const item = data?.item
  if (data?.table !== TABLE || item?.agentSub?.S !== agentSub || item?.resourceKey?.S !== resourceKey ||
      typeof item?.jsonValue?.S !== 'string') return null
  return { value: JSON.parse(item.jsonValue.S), updatedAt: item.updatedAt?.S ?? null }
}

async function readItem(firestore, agentSub, resourceKey) {
  const ref = firestore.collection('walletItems').doc(documentId(agentSub, resourceKey))
  return storedValue(await ref.get(), agentSub, resourceKey)
}

async function writeItem(firestore, agentSub, resourceKey, value) {
  const ref = firestore.collection('walletItems').doc(documentId(agentSub, resourceKey))
  await ref.set({
    table: TABLE,
    item: {
      agentSub: { S: agentSub },
      resourceKey: { S: resourceKey },
      jsonValue: { S: JSON.stringify(value) },
      updatedAt: { S: new Date().toISOString() },
    },
  })
}

async function deleteItem(firestore, agentSub, resourceKey) {
  await firestore.collection('walletItems').doc(documentId(agentSub, resourceKey)).delete()
}

async function listItems(firestore, agentSub, prefix, cursor) {
  let query = firestore.collection('walletItems')
    .where('table', '==', TABLE)
    .where('item.agentSub.S', '==', agentSub)
    .where('item.resourceKey.S', '>=', prefix)
    .where('item.resourceKey.S', '<', `${prefix}\uf8ff`)
    .orderBy('item.resourceKey.S')
  if (cursor) query = query.startAfter(cursor)
  const result = await query.limit(PAGE_SIZE + 1).get()
  const docs = result.docs || []
  const visible = docs.slice(0, PAGE_SIZE)
  const items = visible.map(doc => doc.data()).filter(row => row?.table === TABLE &&
    row.item?.agentSub?.S === agentSub && typeof row.item?.resourceKey?.S === 'string' &&
    row.item.resourceKey.S.startsWith(prefix)).map(row => row.item)
  const hasMore = docs.length > PAGE_SIZE
  return {
    items,
    nextCursor: hasMore && items.length ? encodeCursor(items.at(-1).resourceKey.S, prefix) : null,
  }
}

function createHandler({ firestore, verifyToken }) {
  if (!firestore || typeof firestore.collection !== 'function') throw new TypeError('firestore_required')
  if (typeof verifyToken !== 'function') throw new TypeError('verify_token_required')

  return async function handle(req, res) {
    const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : ''
    const parsed = parsePath(req)
    if (!parsed) return reply(res, origin, 400, { error: 'Invalid request path.' })
    const { url, parts } = parsed
    const pathname = url.pathname
    const method = String(req.method || '').toUpperCase()

    if (origin && !ALLOWED_ORIGINS.has(origin)) return reply(res, '', 403, { error: 'Unrecognized application origin.' })
    if (pathname === '/health' && method === 'GET') return reply(res, origin, 200, { status: 'ok', service: 'pdao-wallet-agent-shadow' })
    if (method === 'OPTIONS') {
      if (!origin) return reply(res, '', 403, { error: 'Origin required for preflight.' })
      const requestedMethod = String(req.headers?.['access-control-request-method'] || '').toUpperCase()
      const requestedHeaders = String(req.headers?.['access-control-request-headers'] || '')
        .split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
      if ((requestedMethod && !ALLOWED_METHODS.has(requestedMethod)) ||
          requestedHeaders.some(header => !['authorization', 'content-type'].includes(header)))
        return reply(res, origin, 403, { error: 'CORS preflight rejected.' })
      return reply(res, origin, 204)
    }

    // API Gateway authenticates the caller and forwards the original JWT in this header.
    // Do not fall back to Authorization, X-Forwarded-For, or gateway identity claims.
    const token = bearerToken(req.headers?.['x-forwarded-authorization'])
    const claims = token ? await verifyToken(token) : null
    if (!claims || typeof claims.sub !== 'string' || claims.sub.length < 1 || claims.sub.length > 256)
      return reply(res, origin, 401, { error: 'Unauthorized.' })

    const scopes = scopeSet(claims)
    if (pathname === '/v1/agent/identity') {
      if (!scopes.has('agent.identity.read')) return reply(res, origin, 403, { error: 'Insufficient scope.' })
      return reply(res, origin, 200, {
        authenticated: true,
        agentId: claims.sub,
        clientId: typeof claims.azp === 'string' ? claims.azp : null,
        scopes: [...scopes],
        expiresAt: Number.isFinite(Number(claims.exp)) ? Number(claims.exp) : null,
      })
    }

    if (parts[0] !== 'v1' || parts[1] !== 'bots') return reply(res, origin, 404, { error: 'Not found.' })
    if (!ALLOWED_METHODS.has(method)) return reply(res, origin, 405, { error: 'Method not allowed.' })
    const writing = method === 'PUT' || method === 'DELETE'
    if (!scopes.has(writing ? 'bots.config.write' : 'bots.config.read'))
      return reply(res, origin, 403, { error: 'Insufficient scope.' })

    try {
      if (parts.length === 2 && method === 'GET') {
        const prefix = 'BOT#'
        const decoded = decodeCursor(url.searchParams.get('cursor'), prefix)
        if (decoded.error) return reply(res, origin, 400, { error: 'The page cursor is invalid.' })
        const page = await listItems(firestore, claims.sub, prefix, decoded.resourceKey)
        const resources = page.items.map(item => ({ key: item.resourceKey.S, updatedAt: item.updatedAt?.S ?? null }))
        return reply(res, origin, 200, {
          resources,
          truncated: Boolean(page.nextCursor),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        })
      }

      const botId = parts[2]
      if (!validId(botId)) return reply(res, origin, 400, { error: 'Invalid bot id.' })
      if (parts.length === 4 && parts[3] === 'settings') {
        const key = itemKey(botId, 'SETTINGS')
        if (method === 'GET') {
          const stored = await readItem(firestore, claims.sub, key)
          return stored
            ? reply(res, origin, 200, { botId, settings: stored.value, updatedAt: stored.updatedAt })
            : reply(res, origin, 404, { error: 'Bot settings not found.' })
        }
        if (method === 'DELETE') {
          await deleteItem(firestore, claims.sub, key)
          return reply(res, origin, 204)
        }
        const parsed = await parseBody(req)
        if (parsed.unsupported) return reply(res, origin, 415, { error: 'Use application/json.' })
        if (parsed.tooLarge) return reply(res, origin, 413, { error: 'The settings document is too large.' })
        if (parsed.error) return reply(res, origin, 400, { error: parsed.error })
        const invalid = validateSettings(parsed.value)
        if (invalid) return reply(res, origin, 400, { error: invalid })
        await writeItem(firestore, claims.sub, key, parsed.value)
        return reply(res, origin, 201, { botId, saved: true })
      }

      if (parts.length === 4 && parts[3] === 'files') {
        const prefix = `${itemKey(botId, 'FILE')}#`
        const decoded = decodeCursor(url.searchParams.get('cursor'), prefix)
        if (decoded.error) return reply(res, origin, 400, { error: 'The page cursor is invalid.' })
        const page = await listItems(firestore, claims.sub, prefix, decoded.resourceKey)
        const files = page.items.map(item => ({
          name: item.resourceKey.S.slice(prefix.length),
          updatedAt: item.updatedAt?.S ?? null,
        }))
        return reply(res, origin, 200, {
          botId,
          files,
          truncated: Boolean(page.nextCursor),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        })
      }

      if (parts.length === 5 && parts[3] === 'files') {
        const fileName = parts[4]
        if (!validFile(fileName)) return reply(res, origin, 400, { error: 'Invalid bot config filename.' })
        const key = itemKey(botId, `FILE#${fileName}`)
        if (method === 'GET') {
          const stored = await readItem(firestore, claims.sub, key)
          return stored
            ? reply(res, origin, 200, { botId, name: fileName, content: stored.value, updatedAt: stored.updatedAt })
            : reply(res, origin, 404, { error: 'Bot config file not found.' })
        }
        if (method === 'DELETE') {
          await deleteItem(firestore, claims.sub, key)
          return reply(res, origin, 204)
        }
        const parsed = await parseBody(req)
        if (parsed.unsupported) return reply(res, origin, 415, { error: 'Use application/json.' })
        if (parsed.tooLarge) return reply(res, origin, 413, { error: 'The bot config file is too large.' })
        if (parsed.error) return reply(res, origin, 400, { error: parsed.error })
        const content = parsed.value.content
        if (!content || typeof content !== 'object' || Array.isArray(content))
          return reply(res, origin, 400, { error: 'Bot config files must contain a JSON object.' })
        const invalid = validateSettings(content)
        if (invalid) return reply(res, origin, 400, { error: invalid })
        await writeItem(firestore, claims.sub, key, content)
        return reply(res, origin, 201, { botId, name: fileName, saved: true })
      }
      return reply(res, origin, 404, { error: 'Not found.' })
    } catch (error) {
      console.error(JSON.stringify({ event: 'agent_shadow_storage_error', errorName: typeof error?.name === 'string' ? error.name : 'Error' }))
      return reply(res, origin, 500, { error: 'Could not complete the agent configuration request.' })
    }
  }
}

module.exports = { createHandler, documentId, decodeCursor, encodeCursor, validateSettings }
