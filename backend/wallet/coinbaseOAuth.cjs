// Coinbase read-only account import. OAuth tokens never leave this invocation.
const {
  createHash, randomBytes, randomUUID, timingSafeEqual, createCipheriv, createDecipheriv,
} = require('node:crypto')
const ROOT = '/v1/exchange/coinbase'
const ORIGIN = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
const CALLBACK = ORIGIN + ROOT + '/callback'
const AUTHORIZE = 'https://login.coinbase.com/oauth2/auth'
const TOKEN = 'https://login.coinbase.com/oauth2/token'
const SCOPES = ['wallet:user:read', 'wallet:accounts:read']
const COOKIE = '__Host-pdao-coinbase'
const WEB_ORIGINS = new Set(['https://pdaowallet.com', 'https://www.pdaowallet.com',
  'https://wallet.privatedao.org',
  'https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://main.d2iwf2bo6lci0r.amplifyapp.com'])
const CHROME_ID = 'abaojepdpaahppmjjiaclbpldkccpide'
const FIREFOX_RETURN = 'https://704ca187eca8e2f38b2f77f9e55aaa295e52d542.extensions.allizom.org/coinbase-import'
const FIREFOX_ANDROID_RETURN = 'https://pdaowallet.com/coinbase-import'
const NATIVE_RETURN = 'com.pdaowallet://auth.pdaowallet.com/capacitor/com.pdaowallet/callback'
const TTL = 600
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const firefoxExtensionId = /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isFirefoxExtensionOrigin(value) {
  return typeof value === 'string' && firefoxExtensionId.test(value)
}
const random = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value).digest('hex')
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const terminal = status => ['complete', 'failed', 'cancelled'].includes(status)
const reply = (statusCode, data) => ({ statusCode, headers: {
  'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
}, body: JSON.stringify(data) })
const page = (statusCode, ok) => ({ statusCode, headers: {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
}, cookies: [`${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`],
body: '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
  '<title>PrivateDAO account import</title><h1>' + (ok ? 'Account read finished' : 'Account import was not completed') +
  '</h1><p>Return to PDAO Wallet to check this import. No signing or trading permission was requested.</p></html>' })
function completionPage(row, proof) {
  const result = page(200, false)
  const payload = { type: 'pdao-coinbase-complete', attemptId: row.id, proof }
  if (row.surface === 'chrome') {
    const url = new URL(`https://${CHROME_ID}.chromiumapp.org/coinbase-import`)
    url.search = new URLSearchParams({ pdao_cex_attempt: row.id, pdao_cex_proof: proof }).toString()
    return { ...result, statusCode: 302, headers: { ...result.headers, location: url.href }, body: '' }
  }
  if (row.surface === 'firefox') {
    const url = new URL(FIREFOX_RETURN)
    url.search = new URLSearchParams({ pdao_cex_attempt: row.id, pdao_cex_proof: proof }).toString()
    return { ...result, statusCode: 302, headers: { ...result.headers, location: url.href }, body: '' }
  }
  if (row.surface === 'firefox-android') {
    const url = new URL(FIREFOX_ANDROID_RETURN)
    url.search = new URLSearchParams({ pdao_cex_attempt: row.id, pdao_cex_proof: proof }).toString()
    return { ...result, statusCode: 302, headers: { ...result.headers, location: url.href }, body: '' }
  }
  let content
  if (row.surface === 'android') {
    const url = new URL(NATIVE_RETURN)
    url.search = new URLSearchParams({ pdao_cex_attempt: row.id, pdao_cex_proof: proof }).toString()
    content = `<p><a href="${url.href.replaceAll('&', '&amp;')}">Return to PDAO Wallet</a></p>`
  } else {
    // Only the wallet window that opened consent receives this one-use proof.
    // It is never exposed by the authenticated polling endpoint.
    const script = `const message = ${JSON.stringify(payload)};` +
      `if(window.opener)window.opener.postMessage(message,${JSON.stringify(row.returnOrigin)});`
    const digest = createHash('sha256').update(script).digest('base64')
    result.headers['content-security-policy'] =
      `default-src 'none'; script-src 'sha256-${digest}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
    const returnUrl = new URL(row.returnOrigin + '/')
    returnUrl.hash = new URLSearchParams({ pdao_cex_attempt: row.id, pdao_cex_proof: proof }).toString()
    content = `<p>Return to the wallet window that opened Coinbase, then complete this import there.</p>` +
      `<p>If the window could not be notified, <a href="${returnUrl.href.replaceAll('&', '&amp;')}">return to PDAO Wallet</a>` +
      ' and open Wallets, then Import exchange account.</p>' + `<script>${script}</script>`
  }
  result.body = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<title>PrivateDAO account consent</title><h1>Return to your signed-in wallet</h1>' + content + '</html>'
  return result
}
function seal(value, config, context) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.encryptionKey, 'base64'), iv)
  cipher.setAAD(Buffer.from(context))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64')).join('.')
}
function unseal(value, config, context) {
  const parts = value.split('.').map(part => Buffer.from(part, 'base64'))
  if (parts.length !== 3) throw new Error('Invalid encrypted import')
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(config.encryptionKey, 'base64'), parts[0])
  cipher.setAAD(Buffer.from(context)); cipher.setAuthTag(parts[1])
  return JSON.parse(Buffer.concat([cipher.update(parts[2]), cipher.final()]).toString())
}
function configured(config) {
  return typeof config.clientId === 'string' && /^[A-Za-z0-9_-]{10,256}$/.test(config.clientId) &&
    typeof config.clientSecret === 'string' && config.clientSecret.length >= 16 &&
    typeof config.encryptionKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(config.encryptionKey) &&
    Buffer.from(config.encryptionKey, 'base64').length === 32
}
function safeText(value, max = 100) {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error('Invalid provider field')
  return value
}
function requestBody(event) {
  if (event.isBase64Encoded || typeof event.body !== 'string' || Buffer.byteLength(event.body) > 4096) return null
  try {
    const value = JSON.parse(event.body)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}
async function boundedJson(response, max) {
  if (!response.ok || !response.body) throw new Error('Provider request failed')
  const reader = response.body.getReader()
  let size = 0
  const chunks = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > max) throw new Error('Provider response too large')
      chunks.push(Buffer.from(value))
    }
  } finally { await reader.cancel().catch(() => {}) }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
async function readAccounts(code, verifier, config, fetchImpl) {
  const signal = AbortSignal.timeout(20_000)
  const token = await boundedJson(await fetchImpl(TOKEN, { method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: config.clientId,
      client_secret: config.clientSecret, redirect_uri: CALLBACK, code_verifier: verifier }).toString(),
  }), 32_768)
  const granted = typeof token.scope === 'string' ? token.scope.split(/[ ,]+/).filter(Boolean) : []
  if (token.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(token.expires_in) || token.expires_in <= 0 ||
      granted.length !== SCOPES.length || !SCOPES.every(scope => granted.includes(scope)))
    throw new Error('Unexpected OAuth scope')
  const accessToken = safeText(token.access_token, 8192)
  // No offline_access is requested. Ignore and never persist any refresh token.
  const get = async path => boundedJson(await fetchImpl('https://api.coinbase.com' + path, {
    method: 'GET', redirect: 'error', signal, headers: { authorization: `Bearer ${accessToken}`,
      accept: 'application/json', 'CB-VERSION': '2019-08-15' },
  }), 262_144)
  const profile = await get('/v2/user')
  const providerAccountId = safeText(profile.data?.id)
  const holdings = [], ids = new Set(), visited = new Set()
  let path = '/v2/accounts?limit=100'
  while (path) {
    if (visited.has(path) || visited.size >= 10) throw new Error('Provider pagination limit')
    visited.add(path)
    const result = await get(path)
    if (!Array.isArray(result.data)) throw new Error('Invalid provider accounts')
    for (const account of result.data) {
      const id = safeText(account?.id), asset = safeText(account?.balance?.currency, 24)
      const amount = account?.balance?.amount
      if (ids.has(id) || !/^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(asset) || account.currency?.code !== asset ||
          typeof amount !== 'string' || !/^(?:0|[1-9]\d{0,39})(?:\.\d{1,30})?$/.test(amount))
        throw new Error('Invalid provider balance')
      ids.add(id); holdings.push({ asset, amount, account: id })
    }
    if (holdings.length > 1000) throw new Error('Provider account limit')
    if (result.pagination?.next_uri === null) path = ''
    else {
      const next = new URL(safeText(result.pagination?.next_uri, 2048), 'https://api.coinbase.com')
      if (next.origin !== 'https://api.coinbase.com' || next.pathname !== '/v2/accounts' ||
          next.username || next.password || next.hash ||
          [...next.searchParams.keys()].some(key => !['limit', 'starting_after', 'ending_before', 'order'].includes(key)) ||
          (next.searchParams.has('limit') && (!/^\d+$/.test(next.searchParams.get('limit')) || Number(next.searchParams.get('limit')) > 100)))
        throw new Error('Unexpected provider pagination')
      path = next.pathname + next.search
    }
  }
  if (!holdings.length) throw new Error('No authorized accounts')
  return { providerAccountId, holdings }
}

function createCoinbaseOAuthRouter({ authSubject, store, getConfig, fetchImpl = fetch, now = () => Math.floor(Date.now() / 1000) }) {
  return async event => {
    const method = event.requestContext?.http?.method || event.httpMethod
    const path = event.rawPath || event.path || '/'
    if (!path.startsWith(ROOT + '/')) return null
    const launch = method === 'GET' && path === ROOT + '/launch'
    const callback = method === 'GET' && path === ROOT + '/callback'
    const sub = launch || callback ? '' : authSubject(event)
    if (!launch && !callback && !sub) return reply(401, { error: 'authentication_required' })
    let config
    try { config = await getConfig() } catch { return reply(503, { error: 'account_import_unavailable' }) }
    if (!configured(config)) return reply(503, { error: 'coinbase_registration_required' })
    if ((launch || callback) && event.requestContext?.domainName !== new URL(ORIGIN).hostname)
      return page(400, false)
    try {
      if (method === 'POST' && path === ROOT + '/authorizations') {
        const body = requestBody(event)
        if (!body || Object.keys(body).join(',') !== 'surface') return reply(400, { error: 'invalid_request' })
        const surface = body.surface
        const returnOrigin = event.headers?.origin || event.headers?.Origin
        if (!(surface === 'web' && WEB_ORIGINS.has(returnOrigin)) &&
            !(surface === 'android' && returnOrigin === 'https://localhost') &&
            !(surface === 'chrome' && returnOrigin === `chrome-extension://${CHROME_ID}`) &&
            !(['firefox', 'firefox-android'].includes(surface) && isFirefoxExtensionOrigin(returnOrigin)))
          return reply(400, { error: 'unsupported_consent_origin' })
        const id = randomUUID(), state = `${id}.${random()}`, verifier = random(), cookie = random(), ticket = random()
        const record = { id, sub, surface, returnOrigin, status: 'created', revision: 0, expiresAt: now() + TTL,
          stateHash: hash(state), cookieHash: hash(cookie), ticketHash: hash(ticket),
          secret: seal({ state, verifier, cookie, ticket }, config, id + ':' + sub) }
        const existing = await store.create(record, now())
        if (existing) return reply(409, { error: 'authorization_in_progress', attemptId: existing })
        return reply(201, { attemptId: id, launchUrl: `${ORIGIN}${ROOT}/launch?id=${id}&ticket=${ticket}`,
          expiresAt: record.expiresAt, scopes: SCOPES })
      }
      const match = path.match(/^\/v1\/exchange\/coinbase\/authorizations\/([0-9a-f-]{36})(\/(?:cancel|complete))?$/)
      if (match && uuid.test(match[1])) {
        const row = await store.get(match[1])
        if (!row || row.sub !== sub) return reply(404, { error: 'authorization_not_found' })
        if (row.expiresAt <= now()) return reply(410, { error: 'authorization_expired' })
        if (method === 'POST' && match[2] === '/cancel') {
          if (!terminal(row.status)) await store.move(row, { status: 'cancelled', secret: null, result: null })
          return reply(200, { status: terminal(row.status) ? row.status : 'cancelled' })
        }
        if (method === 'POST' && match[2] === '/complete') {
          const body = requestBody(event)
          if (!body || Object.keys(body).join(',') !== 'proof' ||
              typeof body.proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.proof) ||
              !equal(hash(body.proof), row.proofHash)) return reply(403, { error: 'consent_completion_required' })
          if (row.status === 'complete') return reply(200, { completed: true })
          if (row.status !== 'awaiting_completion') return reply(409, { error: 'authorization_not_ready' })
          const context = row.id + ':' + row.sub
          const secret = unseal(row.secret, config, context)
          const processing = await store.move(row, { status: 'processing', secret: null })
          try {
            const result = await readAccounts(secret.code, secret.verifier, config, fetchImpl)
            const snapshot = { version: 1, id: row.id, accountScope: row.sub, provider: 'coinbase', label: 'Coinbase account',
              importedAt: new Date(now() * 1000).toISOString(), asOf: new Date(now() * 1000).toISOString(),
              kind: 'authorized-account', canSign: false, canTrade: false, ...result }
            if (row.expiresAt <= now()) throw new Error('Expired import')
            await store.move(processing, { status: 'complete', result: seal(snapshot, config, context) })
            return reply(200, { completed: true })
          } catch {
            await store.move(processing, { status: 'failed', result: null }).catch(() => {})
            return reply(503, { error: 'account_import_unavailable' })
          }
        }
        if (method !== 'GET' || match[2]) return reply(405, { error: 'method_not_allowed' })
        const output = { attemptId: row.id, status: row.status, expiresAt: row.expiresAt }
        if (row.status === 'created') {
          const secret = unseal(row.secret, config, row.id + ':' + row.sub)
          output.launchUrl = `${ORIGIN}${ROOT}/launch?id=${row.id}&ticket=${secret.ticket}`
        }
        if (row.status === 'complete') output.snapshot = unseal(row.result, config, row.id + ':' + row.sub)
        return reply(200, output)
      }
      if (launch || callback) {
        const query = new URLSearchParams(event.rawQueryString || '')
        if ([...query.keys()].some(key => query.getAll(key).length !== 1)) return page(400, false)
        const state = query.get('state') || ''
        const id = launch ? query.get('id') : state.split('.')[0]
        if (!uuid.test(id || '')) return page(400, false)
        const row = await store.get(id)
        if (!row || row.expiresAt <= now()) return page(400, false)
        const context = id + ':' + row.sub
        if (launch) {
          if (row.status !== 'created' || !equal(hash(query.get('ticket') || ''), row.ticketHash)) return page(400, false)
          const secret = unseal(row.secret, config, context)
          await store.move(row, { status: 'pending' })
          const url = new URL(AUTHORIZE)
          url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: CALLBACK,
            response_type: 'code', scope: SCOPES.join(','), state: secret.state,
            code_challenge: createHash('sha256').update(secret.verifier).digest('base64url'),
            code_challenge_method: 'S256' }).toString()
          return { statusCode: 302, headers: { location: url.href, 'cache-control': 'no-store',
            'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'" },
          cookies: [`${COOKIE}=${secret.cookie}; Path=/; Max-Age=${TTL}; Secure; HttpOnly; SameSite=Lax`], body: '' }
        }
        const cookies = (event.cookies || [event.headers?.cookie || event.headers?.Cookie || '']).join('; ')
          .split(';').map(value => value.trim()).filter(value => value.startsWith(COOKIE + '='))
        if (cookies.length !== 1 || row.status !== 'pending' || !equal(hash(state), row.stateHash) ||
            !equal(hash(cookies[0].slice(COOKIE.length + 1)), row.cookieHash)) return page(400, false)
        if (query.has('error')) {
          await store.move(row, { status: 'cancelled', secret: null })
          return page(200, false)
        }
        const code = query.get('code')
        if (!code || code.length > 4096 || /[\u0000-\u001f]/.test(code)) return page(400, false)
        const secret = unseal(row.secret, config, context)
        const proof = random()
        await store.move(row, { status: 'awaiting_completion', proofHash: hash(proof),
          secret: seal({ code, verifier: secret.verifier }, config, context) })
        return completionPage(row, proof)
      }
      return reply(404, { error: 'not_found' })
    } catch {
      // No provider bodies, codes, tokens, callback queries or account data in logs.
      return launch || callback ? page(400, false) : reply(503, { error: 'account_import_unavailable' })
    }
  }
}

function createDynamoOAuthStore(db, table, sdk) {
  const { PutItemCommand, GetItemCommand } = sdk
  const key = id => ({ pk: { S: 'COINBASE_IMPORT#' + id } })
  const lock = sub => ({ pk: { S: 'COINBASE_IMPORT_LOCK#' + hash(sub) } })
  const item = row => ({ ...key(row.id), revision: { N: String(row.revision) },
    expiresAt: { N: String(row.expiresAt) }, record: { S: JSON.stringify(row) } })
  return {
    async create(row, time) {
      try {
        await db.send(new PutItemCommand({ TableName: table, Item: { ...lock(row.sub), attemptId: { S: row.id },
          expiresAt: { N: String(row.expiresAt) } }, ConditionExpression: 'attribute_not_exists(pk) OR expiresAt <= :now',
          ExpressionAttributeValues: { ':now': { N: String(time) } } }))
      } catch (error) {
        if (error.name !== 'ConditionalCheckFailedException') throw error
        const found = await db.send(new GetItemCommand({ TableName: table, Key: lock(row.sub), ConsistentRead: true }))
        if (!found.Item?.attemptId?.S) throw new Error('Missing import lock')
        return found.Item.attemptId.S
      }
      // A failed second write keeps the bounded owner lock until expiry (fails closed).
      await db.send(new PutItemCommand({ TableName: table, Item: item(row), ConditionExpression: 'attribute_not_exists(pk)' }))
      return null
    },
    async get(id) {
      const { Item } = await db.send(new GetItemCommand({ TableName: table, Key: key(id), ConsistentRead: true }))
      return Item?.record?.S ? JSON.parse(Item.record.S) : null
    },
    async move(row, patch) {
      const next = { ...row, ...patch, revision: row.revision + 1 }
      await db.send(new PutItemCommand({ TableName: table, Item: item(next),
        ConditionExpression: 'revision = :revision', ExpressionAttributeValues: { ':revision': { N: String(row.revision) } } }))
      if (terminal(next.status)) {
        await db.send(new PutItemCommand({ TableName: table, Item: { ...lock(row.sub),
          attemptId: { S: row.id }, expiresAt: { N: '0' } },
          ConditionExpression: 'attemptId = :id', ExpressionAttributeValues: { ':id': { S: row.id } } })).catch(() => {})
      }
      return next
    },
  }
}
module.exports = { createCoinbaseOAuthRouter, createDynamoOAuthStore, ROOT, CALLBACK, FIREFOX_RETURN, FIREFOX_ANDROID_RETURN, SCOPES }
