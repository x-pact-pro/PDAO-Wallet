'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Readable } = require('node:stream')
const { createHandler, documentId } = require('./handler.cjs')

class FakeCollection {
  constructor(rows) { this.rows = rows; this.filters = []; this.cursor = null; this.pageSize = Infinity }
  doc(id) {
    return {
      get: async () => this.rows.has(id) ? { exists: true, data: () => this.rows.get(id) } : { exists: false },
      set: async value => { this.rows.set(id, structuredClone(value)) },
      delete: async () => { this.rows.delete(id) },
    }
  }
  where(field, op, value) { this.filters.push([field, op, value]); return this }
  orderBy() { return this }
  startAfter(value) { this.cursor = value; return this }
  limit(value) { this.pageSize = value; return this }
  async get() {
    const get = (obj, path) => path.split('.').reduce((value, key) => value?.[key], obj)
    let docs = [...this.rows.entries()].map(([id, data]) => ({ id, data: () => data }))
    for (const [field, op, expected] of this.filters) {
      docs = docs.filter(doc => {
        const actual = get(doc.data(), field)
        if (op === '==') return actual === expected
        if (op === '>=') return actual >= expected
        if (op === '<') return actual < expected
        return false
      })
    }
    if (this.cursor) docs = docs.filter(doc => get(doc.data(), 'item.resourceKey.S') > this.cursor)
    docs.sort((a, b) => get(a.data(), 'item.resourceKey.S').localeCompare(get(b.data(), 'item.resourceKey.S')))
    return { docs: docs.slice(0, this.pageSize) }
  }
}

class FakeFirestore {
  constructor() { this.rows = new Map() }
  collection() { return new FakeCollection(this.rows) }
  put(agentSub, resourceKey, value) {
    this.rows.set(documentId(agentSub, resourceKey), {
      table: 'pdao-wallet-agent-bot-config',
      item: {
        agentSub: { S: agentSub },
        resourceKey: { S: resourceKey },
        jsonValue: { S: JSON.stringify(value) },
        updatedAt: { S: '2026-12-30T20:00:00.000Z' },
      },
    })
  }
}

function invoke(handler, { method = 'GET', url, headers = {}, body }) {
  const response = { status: null, headers: {}, body: '' }
  response.writeHead = (status, values) => { response.status = status; response.headers = values }
  response.end = body => { response.body = body || '' }
  const request = Readable.from(body === undefined ? [] : [body])
  request.method = method
  request.url = url
  request.headers = headers
  return Promise.resolve(handler(request, response)).then(() => ({
    ...response,
    json: response.body ? JSON.parse(response.body) : null,
  }))
}

function setup() {
  const firestore = new FakeFirestore()
  const verifyToken = async token => token === 'valid'
    ? { sub: 'agent-a', azp: 'client-a', exp: 1780000000, scope: 'agent.identity.read bots.config.read' }
    : token === 'valid-write'
      ? { sub: 'agent-a', azp: 'client-a', exp: 1780000000, scope: 'agent.identity.read bots.config.read bots.config.write' }
    : token === 'no-read'
      ? { sub: 'agent-a', scope: 'agent.identity.read' }
      : null
  const handler = createHandler({ firestore, verifyToken })
  return { firestore, handler }
}

test('requires the forwarded JWT; never falls back to caller Authorization', async () => {
  const { handler } = setup()
  const result = await invoke(handler, { url: '/v1/bots', headers: { authorization: 'Bearer valid' } })
  assert.equal(result.status, 401)
})

test('checks separate identity and bot-read scopes', async () => {
  const { handler } = setup()
  const identity = await invoke(handler, { url: '/v1/agent/identity', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(identity.status, 200)
  assert.equal(identity.json.agentId, 'agent-a')
  const denied = await invoke(handler, { url: '/v1/bots', headers: { 'x-forwarded-authorization': 'Bearer no-read' } })
  assert.equal(denied.status, 403)
})

test('bot listing is partitioned by verified subject', async () => {
  const { firestore, handler } = setup()
  firestore.put('agent-a', 'BOT#alpha#SETTINGS', { name: 'A' })
  firestore.put('agent-b', 'BOT#private#SETTINGS', { name: 'B' })
  const result = await invoke(handler, { url: '/v1/bots', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(result.status, 200)
  assert.deepEqual(result.json.resources.map(item => item.key), ['BOT#alpha#SETTINGS'])
})

test('settings and JSON files are read only from the verified subject partition', async () => {
  const { firestore, handler } = setup()
  firestore.put('agent-a', 'BOT#alpha#SETTINGS', { name: 'alpha', network: 'Solana Mainnet' })
  firestore.put('agent-a', 'BOT#alpha#FILE#policy.json', { maxOrder: '10' })
  const settings = await invoke(handler, { url: '/v1/bots/alpha/settings', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(settings.status, 200)
  assert.equal(settings.json.settings.name, 'alpha')
  const file = await invoke(handler, { url: '/v1/bots/alpha/files/policy.json', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(file.status, 200)
  assert.deepEqual(file.json.content, { maxOrder: '10' })
  const wrongOwner = await invoke(handler, { url: '/v1/bots/private/settings', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(wrongOwner.status, 404)
})

test('matches production write, validation, and delete behavior', async () => {
  const { handler } = setup()
  const denied = await invoke(handler, {
    method: 'PUT', url: '/v1/bots/alpha/settings',
    headers: { 'content-type': 'application/json', 'x-forwarded-authorization': 'Bearer valid' },
    body: JSON.stringify({ name: 'alpha' }),
  })
  assert.equal(denied.status, 403)
  const saved = await invoke(handler, {
    method: 'PUT', url: '/v1/bots/alpha/settings',
    headers: { 'content-type': 'application/json', 'x-forwarded-authorization': 'Bearer valid-write' },
    body: JSON.stringify({ name: 'alpha', network: 'Solana Mainnet', maxOrder: '10' }),
  })
  assert.equal(saved.status, 201)
  const read = await invoke(handler, { url: '/v1/bots/alpha/settings', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.deepEqual(read.json.settings, { name: 'alpha', network: 'Solana Mainnet', maxOrder: '10' })
  const file = await invoke(handler, {
    method: 'PUT', url: '/v1/bots/alpha/files/policy.json',
    headers: { 'content-type': 'application/json', 'x-forwarded-authorization': 'Bearer valid-write' },
    body: JSON.stringify({ content: { dailyBudget: '25', privacyMode: 'mixed' } }),
  })
  assert.equal(file.status, 201)
  const rejectedSecret = await invoke(handler, {
    method: 'PUT', url: '/v1/bots/alpha/files/secret.json',
    headers: { 'content-type': 'application/json', 'x-forwarded-authorization': 'Bearer valid-write' },
    body: JSON.stringify({ content: { strategy: 'api_key=sk_live_forbidden123' } }),
  })
  assert.equal(rejectedSecret.status, 400)
  const removed = await invoke(handler, {
    method: 'DELETE', url: '/v1/bots/alpha/settings',
    headers: { 'x-forwarded-authorization': 'Bearer valid-write' },
  })
  assert.equal(removed.status, 204)
  const missing = await invoke(handler, { url: '/v1/bots/alpha/settings', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(missing.status, 404)
})

test('rejects invalid file names, unsupported methods, and unknown origins', async () => {
  const { handler } = setup()
  const unsupported = await invoke(handler, { method: 'POST', url: '/v1/bots/alpha/settings', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(unsupported.status, 405)
  const invalidFile = await invoke(handler, { url: '/v1/bots/alpha/files/../secret.json', headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.notEqual(invalidFile.status, 200)
  const secretLikeBotId = await invoke(handler, { url: `/v1/bots/${'1'.repeat(64)}/settings`, headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(secretLikeBotId.status, 400)
  const secretLikeFile = await invoke(handler, { url: `/v1/bots/alpha/files/${'1'.repeat(64)}.json`, headers: { 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(secretLikeFile.status, 400)
  const origin = await invoke(handler, { url: '/v1/bots', headers: { origin: 'https://evil.example', 'x-forwarded-authorization': 'Bearer valid' } })
  assert.equal(origin.status, 403)
})

test('accepts only the configured browser origin for CORS preflight', async () => {
  const { handler } = setup()
  const ok = await invoke(handler, { method: 'OPTIONS', url: '/v1/bots', headers: { origin: 'https://pdaowallet.com' } })
  assert.equal(ok.status, 204)
  assert.equal(ok.headers['access-control-allow-origin'], 'https://pdaowallet.com')
  const bad = await invoke(handler, { method: 'OPTIONS', url: '/v1/bots', headers: { origin: 'https://evil.example' } })
  assert.equal(bad.status, 403)
})
