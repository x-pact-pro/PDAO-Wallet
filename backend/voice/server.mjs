import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { createAuthenticator, createQuota } from './access.mjs'
import { createNovaClient, openNovaConversation } from './nova.mjs'

const protocol = 'pdao.voice.v1'
const ticketPath = '/v1/voice/tickets'
const socketPath = '/v1/voice'
const ticketLifetime = 30_000
const callLifetime = 120_000
const maximumPayload = 8192
const audioBytesPerSecond = 32_000
const maxSessions = 8
const maxTickets = 32
const locale = /^(?:en|fr|it|de|es|pt|hi)(?:-[A-Z]{2})?$/

function startOptions(value) {
  if (!value || value.type !== 'start' || !['ask', 'bot'].includes(value.role) || typeof value.language !== 'string' ||
      !locale.test(value.language) || (value.captions !== undefined && typeof value.captions !== 'boolean') ||
      Object.keys(value).some(key => !['type', 'role', 'language', 'captions', 'policy'].includes(key))) return null
  if (value.policy !== undefined) {
    if (value.role !== 'bot' || !value.policy || Array.isArray(value.policy) || typeof value.policy !== 'object' ||
        Object.entries(value.policy).some(([key, amount]) => !['maxOrderUsd', 'dailyBudgetUsd'].includes(key) ||
          typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1_000_000)) return null
  }
  return { role: value.role, language: value.language, captions: value.captions === true, policy: value.policy }
}

function modelError(error) {
  if (/throttl/i.test(error?.name)) return 'busy'
  if (/accessdenied|credentialsprovider|resourcenotfound/i.test(error?.name)) return 'unavailable'
  return 'upstream_error'
}

export function createVoiceServer({ origins, authenticate, reserveQuota, openConversation }) {
  const tickets = new Map()
  const active = new Set()
  let pending = 0
  const wss = new WebSocketServer({ noServer: true, maxPayload: maximumPayload, perMessageDeflate: false,
    handleProtocols: offered => offered.has(protocol) && protocol })
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 8000, maxHeaderSize: 8192 }, async (request, reply) => {
    const origin = request.headers.origin
    const respond = (status, body) => {
      reply.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', Vary: 'Origin',
        ...(origins.has(origin) && { 'Access-Control-Allow-Origin': origin }) })
      reply.end(JSON.stringify(body))
    }
    if (request.url !== ticketPath) return respond(404, { error: 'not_found' })
    if (!origins.has(origin)) return respond(403, { error: 'forbidden_origin' })
    if (request.method === 'OPTIONS') {
      reply.writeHead(204, { Vary: 'Origin', 'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' })
      return reply.end()
    }
    if (request.method !== 'POST') return respond(405, { error: 'method_not_allowed' })
    if (request.headers['transfer-encoding'] || ![undefined, '0'].includes(request.headers['content-length'])) {
      return respond(400, { error: 'unexpected_body' })
    }
    const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1]
    if (!token || token.length > 6000) return respond(401, { error: 'unauthorized' })
    if (pending >= 8) return respond(429, { error: 'busy' })
    pending++
    try {
      let user
      try { user = await authenticate(token) } catch { return respond(401, { error: 'unauthorized' }) }
      const expiresAt = Math.min(user.expiry, Date.now() + ticketLifetime)
      if (!(expiresAt > Date.now())) return respond(401, { error: 'unauthorized' })
      for (const [id, ticket] of tickets) if (ticket.expiresAt <= Date.now()) tickets.delete(id)
      if (tickets.size >= maxTickets || active.has(user.subject)) return respond(429, { error: 'busy' })
      if (!await reserveQuota(user.subject)) return respond(429, { error: 'quota_exceeded' })
      if (reply.destroyed) return
      if (tickets.size >= maxTickets || active.has(user.subject)) return respond(429, { error: 'busy' })
      const ticket = randomBytes(32).toString('base64url')
      tickets.set(ticket, { origin, expiresAt, subject: user.subject, sessionExpiry: user.expiry })
      return respond(201, { ticket })
    } catch {
      return respond(503, { error: 'quota_unavailable' })
    } finally { pending-- }
  })
  server.maxConnections = 80
  server.on('upgrade', (request, socket, head) => {
    const reject = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    const origin = request.headers.origin
    if (request.url !== socketPath || !origins.has(origin)) return reject(403, 'Forbidden')
    const offered = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim()) ?? []
    const key = offered.find(value => /^pdao\.ticket\.[A-Za-z0-9_-]{43}$/.test(value))?.slice('pdao.ticket.'.length)
    if (offered.length !== 2 || !offered.includes(protocol) || !key) return reject(401, 'Unauthorized')
    const ticket = tickets.get(key)
    if (!ticket || ticket.origin !== origin || ticket.expiresAt <= Date.now()) return reject(401, 'Unauthorized')
    tickets.delete(key)
    if (active.size >= maxSessions || active.has(ticket.subject)) return reject(429, 'Too Many Requests')
    wss.handleUpgrade(request, socket, head, ws => {
      active.add(ticket.subject)
      bindConversation(ws, openConversation, ticket.sessionExpiry, () => active.delete(ticket.subject))
    })
  })
  return server
}

function bindConversation(ws, openConversation, expiry, release) {
  let phase = 'awaiting_start'
  let model
  let idle
  let last = performance.now()
  let allowance = audioBytesPerSecond
  let released = false
  const releaseOnce = () => {
    if (released) return
    released = true
    release()
  }
  const controller = new AbortController()
  const admission = setTimeout(() => finish('start_timeout'), 10_000)
  const lifetime = setTimeout(() => finish('session_limit'), Math.max(1, Math.min(callLifetime, expiry - Date.now())))
  const send = (value, binary = false) => {
    if (ws.readyState !== WebSocket.OPEN || phase === 'closed') return
    if (ws.bufferedAmount > 192_000) return finish('slow_client', false)
    ws.send(binary ? value : JSON.stringify(value), { binary })
  }
  const finish = (code, notify = true) => {
    if (phase === 'closed') return
    if (code && notify && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', code }))
    phase = 'closed'
    clearTimeout(admission)
    clearTimeout(lifetime)
    clearTimeout(idle)
    if (model) {
      model.stop()
      const force = setTimeout(() => { controller.abort(); releaseOnce() }, 1000)
      const settled = () => { clearTimeout(force); controller.abort(); releaseOnce() }
      model.done.then(settled, settled)
    } else { controller.abort(); releaseOnce() }
    if (ws.readyState === WebSocket.OPEN) ws.close(code ? 1008 : 1000)
    const endSocket = setTimeout(() => ws.terminate(), 1500)
    endSocket.unref()
    ws.once('close', () => clearTimeout(endSocket))
  }
  const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => finish('idle_timeout'), 15_000) }
  ws.on('close', () => finish())
  ws.on('error', () => finish())
  ws.on('message', (data, binary) => {
    if (phase === 'closed') return
    if (binary) {
      if (phase !== 'ready' || !data.length || data.length % 2 !== 0) return finish('invalid_audio')
      const now = performance.now()
      allowance = Math.min(audioBytesPerSecond, allowance + (now - last) * audioBytesPerSecond / 1000)
      last = now
      if (data.length > allowance + 1024) return finish('audio_rate_exceeded')
      allowance -= data.length
      if (!model.sendAudio(data)) return finish('upstream_backpressure')
      return resetIdle()
    }
    let event
    try { event = data.length <= 1024 ? JSON.parse(data.toString('utf8')) : null } catch { return finish('invalid_message') }
    if (event?.type === 'stop') return finish()
    const options = phase === 'awaiting_start' ? startOptions(event) : null
    if (!options) return finish('invalid_start')
    phase = 'starting'
    clearTimeout(admission)
    resetIdle()
    try {
      model = openConversation(options, {
        signal: controller.signal,
        ready: () => {
          if (phase !== 'starting') return
          phase = 'ready'
          send({ type: 'ready' })
          resetIdle()
        },
        audio: bytes => send(bytes, true),
        interrupted: () => send({ type: 'interrupted' }),
        caption: options.captions ? (role, text) => send({ type: 'caption', role, text }) : undefined,
      })
      model.done.then(() => finish(), error => finish(modelError(error)))
    } catch (error) { finish(modelError(error)) }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const local = env.VOICE_LOCAL_DEV === '1'
  const origins = new Set((env.VOICE_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean))
  if (!origins.size || [...origins].some(value => {
    const url = new URL(value)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    const canonical = url.protocol === 'chrome-extension:' ? /^chrome-extension:\/\/[a-p]{32}$/.test(value) : url.origin === value
    return !canonical || (local && !loopback) || !(url.protocol === 'https:' || url.protocol === 'chrome-extension:' ||
      (local && loopback && url.protocol === 'http:'))
  })) throw new Error('Configure exact trusted VOICE_ALLOWED_ORIGINS')
  const region = env.AWS_REGION || 'us-east-1'
  const bedrock = createNovaClient(region)
  const server = createVoiceServer({ origins, authenticate: createAuthenticator(env.AUTH_ISSUER, env.AUTH_AUDIENCE),
    reserveQuota: createQuota({ region, local, table: env.VOICE_QUOTA_TABLE }),
    openConversation: (options, callbacks) => openNovaConversation(bedrock, options, callbacks) })
  const port = Number(env.VOICE_PORT ?? 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid VOICE_PORT')
  server.listen(port, '127.0.0.1', () => console.log(`Wallet voice listening on loopback port ${port}`))
}
