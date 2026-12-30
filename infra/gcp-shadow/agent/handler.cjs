'use strict'

const { createHash } = require('node:crypto')

const TABLE = 'pdao-wallet-agent-bot-config'
const PAGE_SIZE = 200
const ALLOWED_ORIGINS = new Set([
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
  'https://wallet.privatedao.org',
])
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
    'access-control-allow-methods': 'GET, OPTIONS',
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
      return reply(res, origin, 204)
    }
    if (method !== 'GET') return reply(res, origin, 405, { error: 'Method not allowed.' })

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

    if (!scopes.has('bots.config.read')) return reply(res, origin, 403, { error: 'Insufficient scope.' })
    if (parts[0] !== 'v1' || parts[1] !== 'bots') return reply(res, origin, 404, { error: 'Not found.' })

    try {
      if (parts.length === 2) {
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
        const stored = await readItem(firestore, claims.sub, key)
        return stored
          ? reply(res, origin, 200, { botId, settings: stored.value, updatedAt: stored.updatedAt })
          : reply(res, origin, 404, { error: 'Bot settings not found.' })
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
        const stored = await readItem(firestore, claims.sub, itemKey(botId, `FILE#${fileName}`))
        return stored
          ? reply(res, origin, 200, { botId, name: fileName, content: stored.value, updatedAt: stored.updatedAt })
          : reply(res, origin, 404, { error: 'Bot config file not found.' })
      }
      return reply(res, origin, 404, { error: 'Not found.' })
    } catch (error) {
      console.error(JSON.stringify({ event: 'agent_shadow_storage_error', errorName: typeof error?.name === 'string' ? error.name : 'Error' }))
      return reply(res, origin, 500, { error: 'Could not complete the agent configuration request.' })
    }
  }
}

module.exports = { createHandler, documentId, decodeCursor, encodeCursor }
