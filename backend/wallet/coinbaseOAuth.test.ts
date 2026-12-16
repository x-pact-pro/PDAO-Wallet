import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createCoinbaseOAuthRouter, createDynamoOAuthStore, ROOT, CALLBACK, FIREFOX_RETURN, FIREFOX_ANDROID_RETURN, SCOPES } = require('./coinbaseOAuth.cjs')
const origin = new URL(CALLBACK).origin
const owner = 'auth0|synthetic-owner'
const config = { clientId: 'synthetic-client-id', clientSecret: 'synthetic-server-client-secret',
  encryptionKey: Buffer.alloc(32, 19).toString('base64') }
type Row = Record<string, any>
function setup(options: { config?: object; fetchImpl?: typeof fetch } = {}) {
  let clock = Math.floor(Date.now() / 1000)
  const rows = new Map<string, Row>(), locks = new Map<string, { id: string; expiry: number }>()
  const store = {
    async create(row: Row, time: number) {
      const lock = locks.get(row.sub)
      if (lock && lock.expiry > time) return lock.id
      locks.set(row.sub, { id: row.id, expiry: row.expiresAt })
      rows.set(row.id, structuredClone(row)); return null
    },
    async get(id: string) { return rows.has(id) ? structuredClone(rows.get(id)) : null },
    async move(row: Row, patch: Row) {
      const before = rows.get(row.id)
      if (!before || before.revision !== row.revision) throw new Error('ConditionalCheckFailedException')
      const next = { ...row, ...patch, revision: row.revision + 1 }
      rows.set(row.id, structuredClone(next))
      if (['complete', 'failed', 'cancelled'].includes(next.status)) locks.delete(next.sub)
      return next
    },
  }
  const fetchImpl = vi.fn(options.fetchImpl ?? (async (url: any) => {
    if (String(url).endsWith('/oauth2/token')) return Response.json({
      access_token: 'synthetic-provider-access-token', refresh_token: 'synthetic-never-persist-refresh',
      token_type: 'bearer', expires_in: 3600, scope: SCOPES.join(' '),
    })
    if (String(url).endsWith('/v2/user')) return Response.json({ data: { id: 'synthetic-coinbase-owner' } })
    return Response.json({ data: [{ id: 'synthetic-BTC-wallet', currency: { code: 'BTC' },
      balance: { amount: '9007199254740993.00000001', currency: 'BTC' } }], pagination: { next_uri: null } })
  }))
  const router = createCoinbaseOAuthRouter({
    // The real handler injects authSubject after issuer/audience/expiry checks.
    authSubject: (event: any) => event.validatedSubject ?? '', store,
    getConfig: async () => options.config ?? config, fetchImpl, now: () => clock,
  })
  const event = (method: string, path: string, sub = owner, extra = {}) => ({
    rawPath: path.split('?')[0], rawQueryString: path.split('?')[1] ?? '', validatedSubject: sub,
    headers: { origin: 'https://pdaowallet.com' }, body: '{"surface":"web"}',
    requestContext: { domainName: new URL(origin).hostname, http: { method } }, ...extra,
  })
  const call = (method: string, path: string, sub = owner, extra = {}) => router(event(method, path, sub, extra))
  const start = async (extra = {}) => {
    const response = await call('POST', ROOT + '/authorizations', owner, extra)
    expect(response.statusCode).toBe(201)
    const data = JSON.parse(response.body)
    const launched = await call('GET', new URL(data.launchUrl).pathname + new URL(data.launchUrl).search, '')
    expect(launched.statusCode).toBe(302)
    const authorization = new URL(launched.headers.location)
    return { ...data, authorization, cookie: launched.cookies[0].split(';')[0],
      callback: ROOT + '/callback?state=' + encodeURIComponent(authorization.searchParams.get('state')!) + '&code=synthetic-code' }
  }
  const consent = async (flow: any) => {
    const callback = await call('GET', flow.callback, '', { cookies: [flow.cookie] })
    expect(callback.statusCode).toBe(200)
    const proof = JSON.parse(callback.body.match(/const message = (\{[^;]+\});/)![1]).proof
    return { callback, proof }
  }
  const complete = (flow: any, proof: string) => call('POST', `${ROOT}/authorizations/${flow.attemptId}/complete`,
    owner, { body: JSON.stringify({ proof }) })
  return { call, start, consent, complete, fetchImpl, rows, store, expire: () => { clock += 601 } }
}
it('uses real start/launch/callback/status routing, S256 and server-only tokens; owner reviews exact balances', async () => {
  const fixture = setup(), flow = await fixture.start()
  expect(flow.authorization.origin + flow.authorization.pathname).toBe('https://login.coinbase.com/oauth2/auth')
  expect(flow.authorization.searchParams.get('redirect_uri')).toBe(CALLBACK)
  expect(flow.authorization.searchParams.get('scope')).toBe('wallet:user:read,wallet:accounts:read')
  expect(flow.authorization.searchParams.get('code_challenge_method')).toBe('S256')
  expect(flow.cookie).toMatch(/^__Host-pdao-coinbase=/)
  const { callback, proof } = await fixture.consent(flow)
  expect(callback.statusCode).toBe(200)
  expect(callback.body).toContain('Return to your signed-in wallet')
  expect(fixture.fetchImpl).not.toHaveBeenCalled()
  expect((await fixture.complete(flow, proof)).statusCode).toBe(200)
  const status = await fixture.call('GET', `${ROOT}/authorizations/${flow.attemptId}`)
  const value = JSON.parse(status.body)
  expect(value).toMatchObject({ status: 'complete', snapshot: { accountScope: owner, kind: 'authorized-account',
    canSign: false, canTrade: false, holdings: [{ amount: '9007199254740993.00000001' }] } })
  const form = new URLSearchParams(fixture.fetchImpl.mock.calls[0][1]?.body as string)
  expect(form.get('client_secret')).toBe(config.clientSecret)
  expect(form.get('redirect_uri')).toBe(CALLBACK)
  expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
    .toBe(flow.authorization.searchParams.get('code_challenge'))
  const stored = JSON.stringify([...fixture.rows.values()])
  for (const forbidden of ['synthetic-provider-access-token', 'synthetic-never-persist-refresh',
    config.clientSecret, '9007199254740993.00000001', form.get('code_verifier')!]) {
    expect(stored).not.toContain(forbidden)
    expect(callback.body).not.toContain(forbidden)
    if (forbidden !== '9007199254740993.00000001') expect(status.body).not.toContain(forbidden)
  }
  expect((await fixture.call('GET', `${ROOT}/authorizations/${flow.attemptId}`, 'auth0|another')).statusCode).toBe(404)
  expect((await fixture.call('GET', flow.callback, '', { cookies: [flow.cookie] })).statusCode).toBe(400)
  expect((await fixture.complete(flow, proof)).statusCode).toBe(200)
  expect(fixture.fetchImpl).toHaveBeenCalledTimes(3)
})
it('accepts both canonical PDAO Wallet web origins for the consent return', async () => {
  for (const webOrigin of ['https://pdaowallet.com', 'https://www.pdaowallet.com']) {
    const fixture = setup()
    const response = await fixture.call('POST', ROOT + '/authorizations', owner, {
      body: '{"surface":"web"}', headers: { origin: webOrigin },
    })
    expect(response.statusCode).toBe(201)
  }
})
it('a copied launch link cannot give its owner another consenting browser account through polling', async () => {
  const fixture = setup(), flow = await fixture.start()
  const { proof } = await fixture.consent(flow)
  const status = await fixture.call('GET', `${ROOT}/authorizations/${flow.attemptId}`)
  expect(JSON.parse(status.body)).toEqual({ attemptId: flow.attemptId,
    status: 'awaiting_completion', expiresAt: flow.expiresAt })
  expect(status.body).not.toContain(proof)
  expect(JSON.stringify([...fixture.rows.values()])).not.toContain(proof)
  expect((await fixture.complete(flow, 'x'.repeat(43))).statusCode).toBe(403)
  expect((await fixture.call('POST', `${ROOT}/authorizations/${flow.attemptId}/complete`,
    'auth0|other-consenting-browser', { body: JSON.stringify({ proof }) })).statusCode).toBe(404)
  expect(fixture.fetchImpl).not.toHaveBeenCalled()
})
it.each([
  { body: '{"surface":"web"}', headers: { origin: 'https://evil.example' } },
  { body: '{"surface":"android"}', headers: { origin: 'https://pdaowallet.com' } },
  { body: '{"surface":"chrome"}', headers: { origin: 'chrome-extension://wrong' } },
  { body: '{"surface":"firefox"}', headers: { origin: 'moz-extension://not-a-browser-id' } },
  { body: '{"surface":"firefox-android"}', headers: { origin: 'moz-extension://not-a-browser-id' } },
  { body: '{"surface":"web","returnTo":"https://evil.example"}' },
  { body: '{invalid' }, { body: 'x'.repeat(4097) },
  { body: '{"surface":"web"}', isBase64Encoded: true },
])('rejects invalid origin/body before reserving a consent attempt: %j', async extra => {
  const fixture = setup()
  expect((await fixture.call('POST', ROOT + '/authorizations', owner, extra)).statusCode).toBe(400)
  expect(fixture.rows.size).toBe(0); expect(fixture.fetchImpl).not.toHaveBeenCalled()
})
it.each([
  { surface: 'android', origin: 'https://localhost' },
  { surface: 'chrome', origin: 'chrome-extension://abaojepdpaahppmjjiaclbpldkccpide' },
  { surface: 'firefox', origin: 'moz-extension://8f2d1a7c-34b9-4b72-9bc1-a8f4f5c7d012' },
  { surface: 'firefox-android', origin: 'moz-extension://8f2d1a7c-34b9-4b72-9bc1-a8f4f5c7d012' },
])('pins the $surface completion return without an Auth0 code/state or account payload', async ({ surface, origin: surfaceOrigin }) => {
  const fixture = setup()
  const flow = await fixture.start({ body: JSON.stringify({ surface }),
    headers: { origin: surfaceOrigin } })
  const response = await fixture.call('GET', flow.callback, '', { cookies: [flow.cookie] })
  const url = new URL(surface === 'chrome' || surface === 'firefox' || surface === 'firefox-android' ? response.headers.location
    : response.body.match(/href="([^"]+)"/)[1].replaceAll('&amp;', '&'))
  expect(response.statusCode).toBe(surface === 'android' ? 200 : 302)
  expect(url.origin + url.pathname).toBe(surface === 'chrome'
    ? 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/coinbase-import'
    : surface === 'firefox' ? FIREFOX_RETURN : surface === 'firefox-android' ? FIREFOX_ANDROID_RETURN : 'null/capacitor/com.pdaowallet/callback')
  if (surface === 'android') {
    expect(url.protocol).toBe('com.pdaowallet:')
    expect(url.host).toBe('auth.pdaowallet.com')
  }
  expect([...url.searchParams.keys()].sort()).toEqual(['pdao_cex_attempt', 'pdao_cex_proof'])
  expect(url.searchParams.get('pdao_cex_attempt')).toBe(flow.attemptId)
  expect(fixture.fetchImpl).not.toHaveBeenCalled()
  expect((await fixture.complete(flow, url.searchParams.get('pdao_cex_proof')!)).statusCode).toBe(200)
})
it('requires authoritative identity on start/status/cancel and does not invent a configured provider', async () => {
  const { call, fetchImpl, rows } = setup({ config: {} })
  expect((await call('POST', ROOT + '/authorizations', '')).statusCode).toBe(401)
  expect((await call('POST', ROOT + '/authorizations')).statusCode).toBe(503)
  expect(JSON.parse((await call('POST', ROOT + '/authorizations')).body).error).toBe('coinbase_registration_required')
  expect(rows.size).toBe(0); expect(fetchImpl).not.toHaveBeenCalled()
})
it('rejects stolen state without its same-browser cookie, wrong hosts and duplicate parameters before exchange', async () => {
  const { start, call, fetchImpl } = setup(), flow = await start()
  for (const [path, extra] of [
    [flow.callback, {}], [flow.callback, { cookies: ['__Host-pdao-coinbase=wrong'] }],
    [flow.callback + '&state=duplicate', { cookies: [flow.cookie] }],
    [flow.callback, { cookies: [flow.cookie], requestContext: { domainName: 'evil.example', http: { method: 'GET' } } }],
    [flow.callback.replace('state=', 'state=wrong'), { cookies: [flow.cookie] }],
  ] as const) expect((await call('GET', path, '', extra)).statusCode).toBe(400)
  expect(fetchImpl).not.toHaveBeenCalled()
})
it('bounds outstanding authorizations per owner and recovers the same created attempt after a lost response', async () => {
  const { call, rows } = setup()
  const [a, b] = await Promise.all([call('POST', ROOT + '/authorizations'), call('POST', ROOT + '/authorizations')])
  expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409])
  const id = JSON.parse(a.body).attemptId
  expect(JSON.parse(b.body).attemptId).toBe(id)
  const status = JSON.parse((await call('GET', `${ROOT}/authorizations/${id}`)).body)
  expect(status.status).toBe('created'); expect(status.launchUrl).toContain(id)
  expect(rows.size).toBe(1)
})
it('expires attempts and rejects reuse of a one-use launch ticket', async () => {
  const { start, call, fetchImpl, expire } = setup(), flow = await start()
  const url = new URL(flow.launchUrl)
  expect((await call('GET', url.pathname + url.search, '')).statusCode).toBe(400)
  expire()
  expect((await call('GET', flow.callback, '', { cookies: [flow.cookie] })).statusCode).toBe(400)
  expect((await call('GET', `${ROOT}/authorizations/${flow.attemptId}`)).statusCode).toBe(410)
  expect(fetchImpl).not.toHaveBeenCalled()
})
it('handles explicit provider denial without exchanging any code', async () => {
  const { start, call, fetchImpl } = setup(), flow = await start()
  await call('GET', flow.callback.replace('&code=synthetic-code', '&error=access_denied&error_description=private'), '', { cookies: [flow.cookie] })
  expect(JSON.parse((await call('GET', `${ROOT}/authorizations/${flow.attemptId}`)).body).status).toBe('cancelled')
  expect(fetchImpl).not.toHaveBeenCalled()
})
it.each(['extra-scope', 'external-page', 'repeat-page', 'partial-page', 'mismatched-currency', 'negative', 'too-many-pages'])(
  'rejects unsafe/incomplete provider results without publishing partial holdings: %s', async kind => {
    let page = 0
    const fixture = setup({ fetchImpl: async url => {
      if (String(url).endsWith('/oauth2/token')) return Response.json({ access_token: 'synthetic', token_type: 'bearer',
        expires_in: 3600, scope: [...SCOPES, ...(kind === 'extra-scope' ? ['wallet:transactions:send'] : [])].join(' ') })
      if (String(url).endsWith('/v2/user')) return Response.json({ data: { id: 'synthetic' } })
      page++
      if (kind === 'partial-page' && page === 2) return Response.json({ error: 'unavailable' }, { status: 503 })
      return Response.json({ data: [{ id: `synthetic-${page}`, currency: { code: kind === 'mismatched-currency' ? 'ETH' : 'BTC' },
        balance: { currency: 'BTC', amount: kind === 'negative' ? '-1' : '1' } }], pagination: {
        next_uri: kind === 'external-page' ? 'https://evil.example/steal'
          : kind === 'repeat-page' ? '/v2/accounts?limit=100'
          : ['partial-page', 'too-many-pages'].includes(kind) ? `/v2/accounts?starting_after=${page}&limit=100` : null,
      } })
    } })
    const flow = await fixture.start()
    const { proof } = await fixture.consent(flow)
    await fixture.complete(flow, proof)
    const status = JSON.parse((await fixture.call('GET', `${ROOT}/authorizations/${flow.attemptId}`)).body)
    expect(status.status).toBe('failed'); expect(status.snapshot).toBeUndefined()
    expect(fixture.fetchImpl.mock.calls.every(([url]) => ['https://login.coinbase.com', 'https://api.coinbase.com'].includes(new URL(String(url)).origin))).toBe(true)
    expect(page).toBeLessThanOrEqual(10)
  },
)
it('allows only one code exchange under concurrent callback and completion replay', async () => {
  const fixture = setup(), flow = await fixture.start()
  const callbacks = await Promise.all([
    fixture.call('GET', flow.callback, '', { cookies: [flow.cookie] }),
    fixture.call('GET', flow.callback, '', { cookies: [flow.cookie] }),
  ])
  expect(callbacks.map(result => result.statusCode).sort()).toEqual([200, 400])
  const proof = JSON.parse(callbacks.find(result => result.statusCode === 200)!.body.match(/const message = (\{[^;]+\});/)[1]).proof
  await Promise.all([fixture.complete(flow, proof), fixture.complete(flow, proof)])
  expect(fixture.fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/oauth2/token'))).toHaveLength(1)
})
it('cancels an in-flight read without allowing its stale result to publish afterward', async () => {
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = new Promise<void>(resolve => { started = resolve })
  const fixture = setup({ fetchImpl: async url => {
    if (String(url).endsWith('/oauth2/token')) {
      started(); await gate
      return Response.json({ access_token: 'synthetic', token_type: 'bearer', expires_in: 3600, scope: SCOPES.join(' ') })
    }
    if (String(url).endsWith('/v2/user')) return Response.json({ data: { id: 'synthetic' } })
    return Response.json({ data: [{ id: 'synthetic', currency: { code: 'BTC' }, balance: { currency: 'BTC', amount: '1' } }],
      pagination: { next_uri: null } })
  } })
  const flow = await fixture.start()
  const { proof } = await fixture.consent(flow)
  const completing = fixture.complete(flow, proof)
  await pending
  await fixture.call('POST', `${ROOT}/authorizations/${flow.attemptId}/cancel`)
  release(); await completing
  const status = JSON.parse((await fixture.call('GET', `${ROOT}/authorizations/${flow.attemptId}`)).body)
  expect(status.status).toBe('cancelled'); expect(status.snapshot).toBeUndefined()
})
it('Dynamo adapter uses conditional writes, consistent reads and a matching lock on release', async () => {
  class Command { input: any; constructor(input: any) { this.input = input } }
  class PutItemCommand extends Command {}
  class GetItemCommand extends Command {}
  class DeleteItemCommand extends Command {}
  const send = vi.fn(async () => ({}))
  const store = createDynamoOAuthStore({ send }, 'local-fixture', { PutItemCommand, GetItemCommand, DeleteItemCommand })
  const row = { id: 'fixture', sub: owner, expiresAt: 1000, revision: 0, status: 'created' }
  await store.create(row, 500)
  expect(send.mock.calls[0][0].input.ConditionExpression).toContain('expiresAt <= :now')
  expect(send.mock.calls[1][0].input.ConditionExpression).toBe('attribute_not_exists(pk)')
  await store.get(row.id)
  expect(send.mock.calls[2][0].input.ConsistentRead).toBe(true)
  await store.move(row, { status: 'complete' })
  expect(send.mock.calls[3][0].input.ConditionExpression).toBe('revision = :revision')
  expect(send.mock.calls[4][0].input.ConditionExpression).toBe('attemptId = :id')
})
