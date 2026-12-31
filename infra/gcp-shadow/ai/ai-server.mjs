import http from 'node:http'
import { createRequire } from 'node:module'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { trustedGatewayClientIp } from './trusted-client-ip.mjs'

const require = createRequire(import.meta.url)
const { handler } = require('../../backend/ai/handler.cjs')
const issuerList = [...new Set([
  process.env.AUTH_ISSUER || '',
  ...(process.env.AUTH_ISSUER_ALIASES || '').split(','),
].map(value => value.trim().replace(/\/+$/, '')).filter(Boolean))]
const audience = process.env.AUTH_AUDIENCE || 'https://wallet.privatedao.org/api'
const jwks = new Map()
const MAX_BODY_BYTES = 10_000
const allowedOrigins = new Set([
  'https://wallet.privatedao.org',
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
  'https://localhost',
  'chrome-extension://abaojepdpaahppmjjiaclbpldkccpide',
])
const mozExtensionOrigin = /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function corsHeaders(origin) {
  if (!origin) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '300',
    vary: 'Origin',
  }
}

function isAllowedOrigin(origin) {
  return !origin || allowedOrigins.has(origin) || mozExtensionOrigin.test(origin)
}

function json(res, status, body, origin) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...corsHeaders(origin),
  })
  res.end(JSON.stringify(body))
}

function bearerToken(value) {
  if (typeof value !== 'string' || value.length > 8192) return ''
  return /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value)?.[1] || ''
}

async function verifiedClaims(authorization) {
  const token = bearerToken(authorization)
  if (!token || !audience || !issuerList.length) return null
  for (const issuer of issuerList) {
    try {
      let keySet = jwks.get(issuer)
      if (!keySet) {
        keySet = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'))
        jwks.set(issuer, keySet)
      }
      const { payload } = await jwtVerify(token, keySet, {
        issuer: issuer + '/', audience, clockTolerance: 5,
      })
      return payload
    } catch {
      // Try only explicitly configured aliases.
    }
  }
  return null
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body too large'), { statusCode: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const server = http.createServer(async (req, res) => {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
  let pathname
  try { pathname = new URL(req.url || '/', 'http://localhost').pathname }
  catch { return json(res, 400, { error: 'Invalid request path' }, origin) }

  if (req.method === 'GET' && pathname === '/health') {
    return json(res, 200, { status: 'ok', service: 'pdao-wallet-ai-shadow' }, origin)
  }
  if (!['/v1/ai/analysis', '/v1/ai/ask'].includes(pathname)) {
    return json(res, 404, { error: 'Not found' }, origin)
  }
  if (!isAllowedOrigin(origin)) return json(res, 403, { error: 'Unrecognized application origin' })
  if (req.method === 'OPTIONS') {
    if (!origin) return json(res, 403, { error: 'Origin required for preflight' })
    res.writeHead(204, {
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...corsHeaders(origin),
    })
    return res.end()
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' }, origin)
  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') return json(res, 415, { error: 'JSON required' }, origin)

  let body
  try { body = await readBody(req) }
  catch (error) {
    return json(res, error.statusCode || 400, {
      error: error.statusCode === 413 ? 'Request body too large' : 'Invalid request body',
    }, origin)
  }

  const claims = pathname === '/v1/ai/analysis'
    ? await verifiedClaims(req.headers['x-forwarded-authorization']) : null
  const sourceIp = pathname === '/v1/ai/ask'
    ? trustedGatewayClientIp(
      req.headers['x-forwarded-for'], req.headers.forwarded, req.headers['x-pdao-client-ip'],
    ) : ''
  const event = {
    rawPath: pathname,
    path: pathname,
    body,
    headers: { origin, 'content-type': contentType },
    requestContext: {
      http: { method: req.method, sourceIp },
      ...(claims ? { authorizer: { jwt: { claims } } } : {}),
    },
  }

  try {
    const result = await handler(event, { getRemainingTimeInMillis: () => 25_000 })
    const headers = result?.headers || {}
    res.writeHead(Number(result?.statusCode) || 500, {
      'content-type': headers['Content-Type'] || headers['content-type'] || 'application/json; charset=utf-8',
      'cache-control': headers['Cache-Control'] || headers['cache-control'] || 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...corsHeaders(origin),
    })
    res.end(typeof result?.body === 'string' ? result.body : JSON.stringify({ error: 'Invalid AI response' }))
  } catch (error) {
    console.error('PDAO_AI_SHADOW_ERROR', { name: error?.name || 'Error' })
    json(res, 503, { error: 'PDAO Wallet AI is temporarily unavailable' }, origin)
  }
})

server.listen(Number(process.env.PORT || 8080), '0.0.0.0')
