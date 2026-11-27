import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, it, expect, vi } from 'vitest'
import { mainnetExamples } from '../../scripts/helius-spr-readiness.mjs'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const template = JSON.parse(execFileSync(process.execPath,
  ['scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json'], { cwd: root, encoding: 'utf8' }))
const lambda = template.Resources.WalletFunction.Properties
const source = bundleWalletBackend(`${root}/backend/wallet/handler.cjs`)
const nodeRequire = createRequire(import.meta.url)
const examples = mainnetExamples()
const [utxos, tags, bySig, nullifiers, merkle, nonInclusion, registry] = examples
const arn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:pdao/wallet/fixture-ABC123'
const issuer = 'https://issuer.example/', audience = 'https://wallet.privatedao.org/api'
const owner = 'auth0|fixture-human', table = 'fixture-wallet'
const secondOwner = 'google-oauth2|fixture-second'
const ownerDigest = sub => createHash('sha256').update(JSON.stringify([issuer, sub])).digest('hex')
const DAY = 86_400_000
function event(example, params = example.request.params, claims = {}) {
  return { rawPath: example.path, body: JSON.stringify({ params }), headers: { 'content-type': 'application/json' },
    requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims: {
      iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 600, sub: owner, ...claims,
    } } } } }
}
function resultFixture(example) {
  if (example.response) return structuredClone(example.response.result)
  // The two proofs have documented requests/schemas only. This is synthetic structural coverage.
  const { context, data } = utxos.response.result
  const [low, high] = data[0].outputs.map(o => o.outputSlot.outputContext)
  const { treeAccount, leaves: [leaf] } = example.request.params
  const proof = { leaf, merkleContext: { tree: treeAccount, treeType: 1 }, root: low.hash, path: [high.hash],
    rootSeq: String(context.slot), rootIndex: 2 }
  if (example === merkle) proof.leafIndex = low.leafIndex
  else Object.assign(proof, { lowElement: merkle.request.params.leaves[0], highElement: high.hash,
    lowElementIndex: low.leafIndex, highElementIndex: high.leafIndex })
  return structuredClone({ context, proofs: [proof] })
}
const ok = result => Response.json({ jsonrpc: '2.0', id: '1', result })
function packaged(options = {}) {
  const key = randomUUID()
  const secret = vi.fn(async () => ({ SecretString: JSON.stringify({ HELIUS_API_KEY: key }) }))
  const totals = new Map()
  const reserve = vi.fn(async input => {
    const updates = input.TransactItems.map(item => item.Update)
    const reasons = updates.map(u => ({ Code: (totals.get(u.Key.pk.S) ?? 0) > Number(u.ExpressionAttributeValues[':remaining'].N)
      ? 'ConditionalCheckFailed' : 'None' }))
    if (reasons.some(r => r.Code !== 'None')) throw Object.assign(new Error(), {
      name: 'TransactionCanceledException', CancellationReasons: reasons,
    })
    for (const u of updates) totals.set(u.Key.pk.S, (totals.get(u.Key.pk.S) ?? 0) + Number(u.ExpressionAttributeValues[':weight'].N))
  })
  const upstream = vi.fn(async (_url, init) => {
    const { method } = JSON.parse(init.body)
    return ok(resultFixture(examples.find(e => e.request.method === method)))
  })
  const audit = vi.fn()
  const exports = {}
  class Command { constructor(input) { this.input = input } }
  class DynamoDBClient {
    send(command, options) { expect(options.abortSignal).toBeInstanceOf(AbortSignal); return reserve(command.input) }
  }
  class SecretsManagerClient {
    send(command, options) { expect(options.abortSignal).toBeInstanceOf(AbortSignal); return secret(command.input) }
  }
  runInNewContext(source, { exports, Buffer, URL, AbortSignal, Date, fetch: upstream,
    console: { info: audit, error: audit, warn: audit }, process: { env: { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience,
      TABLE_NAME: table, HELIUS_SPR_SECRET_ARN: arn, ...options } }, require(name) {
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, TransactWriteItemsCommand: Command }
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === 'node:crypto') return nodeRequire(name)
      throw new Error('Unapproved packaged dependency')
    } })
  return { key, call: exports.handler, secret, reserve, upstream, audit, totals }
}
function error(response, status, code) {
  expect(response.statusCode).toBe(status)
  expect(JSON.parse(response.body)).toEqual({ error: code })
  expect(response.headers['cache-control']).toBe('no-store')
}
describe('rendered wallet Lambda Mainnet SPR route', () => {
  it('renders one human JWT route and conditional exact-ARN and quota-table permissions', () => {
    const routes = Object.values(template.Resources).filter(r => r.Properties?.RouteKey?.includes('/spr/'))
    expect(routes).toHaveLength(1)
    expect(routes[0].Properties).toEqual({ ...template.Resources.GetBillingStatusRoute.Properties, RouteKey: 'POST /v1/spr/{method}' })
    expect(routes[0].Properties.AuthorizationType).toBe('JWT')
    expect(lambda.Environment.Variables.AUTH_AUDIENCE).toBe(audience)
    expect(lambda.Environment.Variables.HELIUS_SPR_SECRET_ARN).toEqual({ Ref: 'HeliusSprSecretArn' })
    expect(lambda.Environment.Variables).not.toHaveProperty('HELIUS_API_KEY')
    expect(template.Parameters.HeliusSprSecretArn.Default).toBe('')
    expect(new RegExp(template.Parameters.HeliusSprSecretArn.AllowedPattern).test(arn)).toBe(true)
    expect(new RegExp(template.Parameters.HeliusSprSecretArn.AllowedPattern)
      .test('arn:aws:secretsmanager:us-east-1:000000000000:secret:other/wallet/fixture-ABC123')).toBe(false)
    expect(template.Conditions.HasHeliusSpr).toEqual({ 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'HeliusSprSecretArn' }, ''] }] })
    const policy = template.Resources.WalletApiRole.Properties.Policies.map(p => p['Fn::If']).find(p => p?.[0] === 'HasHeliusSpr')
    expect(policy[2]).toEqual({ Ref: 'AWS::NoValue' })
    expect(policy[1].PolicyDocument.Statement).toEqual([
      { Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: { Ref: 'HeliusSprSecretArn' } },
      { Effect: 'Allow', Action: 'dynamodb:UpdateItem', Resource: { 'Fn::GetAtt': ['WalletTable', 'Arn'] },
        Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SPR#*'] }, Null: { 'dynamodb:LeadingKeys': 'false' } } },
    ])
    expect(source).not.toMatch(/require\(['"]\.\.?\//)
  })
  for (const example of examples) {
    it(`${example.request.method} preserves exact documented wire fields through the package`, async () => {
      const p = packaged(), response = await p.call(event(example))
      expect(response.statusCode).toBe(200)
      expect(JSON.parse(response.body)).toEqual({ network: 'mainnet', method: example.request.method, result: resultFixture(example) })
      expect(response.headers['cache-control']).toBe('no-store')
      expect(p.secret).toHaveBeenCalledExactlyOnceWith({ SecretId: arn })
      expect(p.upstream).toHaveBeenCalledTimes(1)
      const [url, init] = p.upstream.mock.calls[0]
      // Compare the credential privately. Even a test assertion must avoid printing the URL or key.
      expect(url.origin === example.origin && url.pathname === example.path &&
        url.searchParams.size === 1 && url.searchParams.get('api-key') === p.key).toBe(true)
      expect(init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error' })
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(JSON.parse(init.body)).toEqual(example.request)
      expect(p.audit).not.toHaveBeenCalled()
    })
  }
  it('requires a verified, unexpired human principal even when the gateway is unconfigured', async () => {
    const p = packaged({ HELIUS_SPR_SECRET_ARN: '' })
    const missing = event(registry)
    delete missing.requestContext.authorizer
    missing.headers.authorization = 'Bearer synthetic-untrusted'
    for (const request of [missing, ...[{ sub: 'fixture@clients' }, { gty: 'client-credentials' }, { iss: `${issuer}other` },
      { aud: audience + '/other' }, { exp: '0' }, { sub: '' }].map(c => event(registry, registry.request.params, c))]) {
      error(await p.call(request), 401, 'authentication_required')
    }
    error(await p.call(event(registry)), 503, 'spr_unconfigured')
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.reserve).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
  })
  it('fails before quota on invalid secret binding, missing secret field, store outage or missing table', async () => {
    for (const overrides of [{ HELIUS_SPR_SECRET_ARN: 'not-an-arn' }, { TABLE_NAME: '' }, {}]) {
      const p = packaged(overrides)
      if (!Object.keys(overrides).length) p.secret.mockResolvedValueOnce({ SecretString: '{"different":"fixture"}' })
      error(await p.call(event(registry)), 503, 'spr_unavailable')
      p.secret.mockRejectedValueOnce(new Error(p.key))
      error(await p.call(event(registry)), 503, 'spr_unavailable')
      expect(p.reserve).not.toHaveBeenCalled()
      expect(p.upstream).not.toHaveBeenCalled()
      expect(p.audit).not.toHaveBeenCalled()
    }
  })
  it('reuses only a fresh configured secret, then loads its rotated value', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const start = Date.UTC(2026, 10, 22, 12), rotated = randomUUID()
      vi.setSystemTime(start)
      const p = packaged()
      for (let i = 0; i < 2; i++) expect((await p.call(event(registry))).statusCode).toBe(200)
      expect(p.secret).toHaveBeenCalledTimes(1)
      vi.setSystemTime(start + 60_001)
      p.secret.mockRejectedValueOnce(new Error('fixture outage'))
      error(await p.call(event(registry)), 503, 'spr_unavailable')
      expect(p.reserve).toHaveBeenCalledTimes(2)
      p.secret.mockResolvedValueOnce({ SecretString: JSON.stringify({ HELIUS_API_KEY: rotated }) })
      expect((await p.call(event(registry))).statusCode).toBe(200)
      expect(p.upstream.mock.calls.at(-1)[0].searchParams.get('api-key') === rotated).toBe(true)
    } finally { vi.useRealTimers() }
  })
  it('allows only seven named methods and their bounded request fields before any I/O', async () => {
    const p = packaged()
    for (const method of ['submitTransaction', 'toString', 'getUserRecords/extra']) {
      error(await p.call({ ...event(registry), rawPath: `/v1/spr/${method}` }), 404, 'spr_unknown_method')
    }
    const wrongVerb = event(registry)
    wrongVerb.requestContext.http.method = 'GET'
    error(await p.call(wrongVerb), 404, 'not_found')
    const wrongParams = [
      [registry, { owners: [] }], [registry, { owners: Array(17).fill(registry.request.params.owners[0]) }],
      [registry, { ...registry.request.params, apiKey: 'override' }], [registry, { owners: ['z'.repeat(44)] }],
      [merkle, { ...merkle.request.params, leaves: ['H'.repeat(44)] }],
      [nonInclusion, { ...nonInclusion.request.params, minContextSlot: 2 }],
      [bySig, { txSignature: utxos.request.params.tags[0] }], [nullifiers, { ...nullifiers.request.params, ringProgramId: merkle.request.params.treeAccount }],
      [tags, { tags: [] }], [tags, { tags: tags.request.params.tags, limit: 17 }], [tags, { ...tags.request.params, paginationToken: 'arbitrary-url' }],
      [tags, { ...tags.request.params, filters: { slot: { gte: -1 } } }], [tags, { ...tags.request.params, filters: { owner } }],
      [utxos, { ...utxos.request.params, minContextSlot: '4' }],
    ]
    for (const [example, params] of wrongParams) error(await p.call(event(example, params)), 400, 'spr_invalid_request')
    for (const change of [{ body: '{"params":' }, { body: ' '.repeat(8193) }, { body: '{"params":{},"owner":"other"}' },
      { rawQueryString: 'method=another' }, { isBase64Encoded: true }]) {
      error(await p.call({ ...event(tags), ...change }), 400, 'spr_invalid_request')
    }
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.reserve).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
  })
  it('passes the cursor, slot, bounds and ring-only read through; applies default page limit and checks progress', async () => {
    const p = packaged()
    const result = resultFixture(tags), group = result.data[0]
    const next = `1:${group.slot}:${group.signature}`, previous = `1:${group.slot - 1}:${group.signature}`
    const params = { tags: [], ringProgramId: merkle.request.params.treeAccount, paginationToken: previous,
      minContextSlot: group.slot, filters: { slot: { gt: group.slot - 1, lte: group.slot } } }
    group.events[0].ringProgramId = params.ringProgramId
    result.paginationToken = next
    p.upstream.mockResolvedValueOnce(ok(result))
    const response = await p.call(event(tags, params))
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body).result).toEqual(result)
    expect(JSON.parse(p.upstream.mock.calls[0][1].body).params).toEqual({ ...params, limit: 16 })
    for (const change of [{ paginationToken: next }, { minContextSlot: result.context.slot + 1 },
      { filters: { slot: { gt: group.slot } } }]) {
      p.upstream.mockResolvedValueOnce(ok(result))
      error(await p.call(event(tags, { ...params, ...change })), 502, 'spr_invalid_response')
    }
    p.upstream.mockResolvedValueOnce(ok({ ...result, paginationToken: previous }))
    error(await p.call(event(tags, params)), 502, 'spr_invalid_response')
    group.events[0].ringProgramId = tags.request.params.tags[0]
    p.upstream.mockResolvedValueOnce(ok(result))
    error(await p.call(event(tags, params)), 502, 'spr_invalid_response')
  })
  it('distinguishes an authoritative empty page, empty signature search or unregistered owner from a provider failure', async () => {
    const p = packaged()
    for (const [example, change] of [[utxos, { data: [] }], [tags, { data: [] }], [nullifiers, { data: [] }],
      [bySig, { transactions: [] }], [registry, { records: [null] }]]) {
      const result = { ...resultFixture(example), ...change }
      p.upstream.mockResolvedValueOnce(ok(result))
      const r = await p.call(event(example))
      expect(r.statusCode).toBe(200)
      expect(JSON.parse(r.body).result).toEqual(result)
    }
    const leak = `https://provider.invalid/?api-key=${p.key}`
    for (const [reply, status, code] of [
      [Response.json({ jsonrpc: '2.0', id: '1', error: { code: -32600, message: `NO_MATCH ${leak}` } }), 502, 'spr_provider_error'],
      [Response.json({ jsonrpc: '2.0', id: '1', error: { code: -32016, message: leak } }), 503, 'spr_indexer_behind'],
      [new Response(leak, { status: 404 }), 502, 'spr_provider_error'],
      [Response.json({ jsonrpc: '2.0', id: '1', result: resultFixture(tags), error: {} }), 502, 'spr_invalid_response'],
      [Response.json({ jsonrpc: '2.0', id: 1, result: resultFixture(tags) }), 502, 'spr_invalid_response'],
      [new Response('{', { headers: { 'content-type': 'application/json' } }), 502, 'spr_invalid_response'],
    ]) {
      p.upstream.mockResolvedValueOnce(reply)
      error(await p.call(event(tags)), status, code)
    }
    p.upstream.mockRejectedValueOnce(new Error(leak))
    error(await p.call(event(tags)), 502, 'spr_provider_error')
    expect(p.audit).not.toHaveBeenCalled()
  })
  it('rejects mismatched owner, event identity and incomplete or mismatched ordered witnesses', async () => {
    const p = packaged()
    for (const [example, edit] of [
      [registry, r => { r.records[0].owner = merkle.request.params.treeAccount }],
      [bySig, r => { r.transactions[0].transaction.txSignature = '1'.repeat(64) }],
      [nullifiers, r => { r.data[0].events[0].nullifiers = [] }],
      [merkle, r => { r.proofs[0].merkleContext.tree = tags.request.params.tags[0] }],
      [merkle, r => { r.proofs = [] }], [merkle, r => { r.proofs[0].path = [] }],
      [nonInclusion, r => { r.proofs[0].highElement = r.proofs[0].leaf }],
    ]) {
      const result = resultFixture(example)
      edit(result)
      p.upstream.mockResolvedValueOnce(ok(result))
      error(await p.call(event(example)), 502, 'spr_invalid_response')
    }
    const first = resultFixture(merkle).proofs[0], second = { ...first, leaf: nonInclusion.request.params.leaves[0] }
    const params = { ...merkle.request.params, leaves: [first.leaf, second.leaf] }
    p.upstream.mockResolvedValueOnce(ok({ context: utxos.response.result.context, proofs: [second, first] }))
    error(await p.call(event(merkle, params)), 502, 'spr_invalid_response')
  })
  it('caps streamed and advertised sizes before parsing and rejects undeclared fields', async () => {
    const p = packaged(), cancel = vi.fn()
    const large = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536)) }, cancel })
    for (const reply of [new Response(large, { headers: { 'content-type': 'application/json' } }),
      new Response('ignored', { headers: { 'content-type': 'application/json', 'content-length': String(256 * 1024 + 1) } }),
      ok({ ...resultFixture(registry), providerUrl: `https://upstream.invalid/?api-key=${p.key}` })]) {
      p.upstream.mockResolvedValueOnce(reply)
      error(await p.call(event(registry)), 502, 'spr_invalid_response')
    }
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(p.audit).not.toHaveBeenCalled()
  })
  it('reserves owner/global UTC counters atomically; segregates accounts, charges uncertain attempts and resets on a new day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const start = Date.UTC(2026, 10, 22, 23, 59, 55), day = Math.floor(start / DAY)
      vi.setSystemTime(start)
      const p = packaged()
      const ownerPk = `SPR#${day}#OWNER#${ownerDigest(owner)}`, globalPk = `SPR#${day}#GLOBAL`
      p.totals.set(ownerPk, 240)
      p.upstream.mockRejectedValueOnce(new Error('unknown response'))
      const raced = await Promise.all([p.call(event(merkle)), p.call(event(merkle))])
      expect(raced.map(r => r.statusCode).sort()).toEqual([429, 502])
      expect(p.upstream).toHaveBeenCalledTimes(1)
      expect(p.totals.get(ownerPk)).toBe(256)
      expect(p.totals.get(globalPk)).toBe(16)
      const [first, second] = p.reserve.mock.calls.map(([t]) => t)
      expect(first.ClientRequestToken).not.toBe(second.ClientRequestToken)
      expect(first.TransactItems.map(i => i.Update.Key.pk.S)).toEqual([ownerPk, globalPk])
      first.TransactItems.forEach(({ Update: u }, i) => {
        expect(u).toMatchObject({ TableName: table, UpdateExpression: 'SET expiresAt = :ttl ADD #used :weight',
          ConditionExpression: 'attribute_not_exists(#used) OR #used <= :remaining',
          ExpressionAttributeNames: { '#used': 'usedUnits' }, ExpressionAttributeValues: {
            ':ttl': { N: String((day + 2) * DAY / 1000) }, ':weight': { N: '16' }, ':remaining': { N: i ? '4080' : '240' },
          } })
      })
      const secondRequest = () => event(registry, registry.request.params, { sub: secondOwner })
      expect((await p.call(secondRequest())).statusCode).toBe(200)
      const secondPk = `SPR#${day}#OWNER#${ownerDigest(secondOwner)}`
      p.totals.set(globalPk, 4096)
      error(await p.call(secondRequest()), 429, 'spr_quota_exceeded')
      expect(p.totals.get(secondPk)).toBe(1)
      vi.setSystemTime(start + 10_000)
      expect((await p.call(event(registry))).statusCode).toBe(200)
      expect(p.totals.get(`SPR#${day + 1}#GLOBAL`)).toBe(1)
      expect(JSON.stringify(first)).not.toContain(merkle.request.params.leaves[0])
      expect(JSON.stringify(first)).not.toContain(owner)
    } finally { vi.useRealTimers() }
  })
  it('fails closed on quota store conflicts or outage before any upstream attempt', async () => {
    const p = packaged()
    for (const failure of [new Error(p.key), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }] }]) {
      p.reserve.mockRejectedValueOnce(failure)
      error(await p.call(event(registry)), 503, 'spr_unavailable')
    }
    expect(p.upstream).not.toHaveBeenCalled()
    expect(p.audit).not.toHaveBeenCalled()
  })
})
