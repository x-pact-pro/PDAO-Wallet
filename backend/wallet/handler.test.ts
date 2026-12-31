import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

type Item = Record<string, { S: string }>
function loadHandler(stored = new Map<string, Item>()) {
  class PutItemCommand {
    constructor(public input: { Item: Item; ConditionExpression?: string }) {}
  }
  class GetItemCommand {
    constructor(public input: { Key: Item }) {}
  }
  const send = vi.fn(async (command: PutItemCommand | GetItemCommand) => {
    if (command instanceof PutItemCommand) {
      const pk = command.input.Item.pk.S
      if (stored.has(pk) && command.input.ConditionExpression === 'attribute_not_exists(pk)') {
        const e = new Error('Item exists')
        e.name = 'ConditionalCheckFailedException'
        throw e
      }
      stored.set(pk, command.input.Item)
      return {}
    }
    return { Item: stored.get(command.input.Key.pk.S) }
  })
  class DynamoDBClient {
    send = send
  }
  const exports: { handler?: (event: unknown, runtime?: unknown) => Promise<{ statusCode: number; body: string }> } = {}
  const source = bundleWalletBackend(fileURLToPath(new URL('./handler.cjs', import.meta.url)))
  runInNewContext(source, {
    exports,
    process: { env: {
      TABLE_NAME: 'synthetic-test-only',
      JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME: 'synthetic-public-trade-limits',
      AUTH_ISSUER: 'https://issuer.example/',
      AUTH_AUDIENCE: 'https://wallet.privatedao.org/api',
    } },
    console,
    require: (name: string) => {
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, PutItemCommand, GetItemCommand }
      if (name === 'node:crypto') return { createHash }
      throw new Error('Unexpected dependency ' + name)
    }
  }, { filename: 'handler.cjs' })
  return { handler: exports.handler!, stored, send }
}
function makeEvent(method: string, path: string, sub?: string, body?: object) {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      ...(sub ? {
        authorizer: { jwt: { claims: {
          sub,
          iss: 'https://issuer.example/',
          aud: 'https://wallet.privatedao.org/api',
          exp: String(Math.floor(Date.now() / 1000) + 300),
        } } },
      } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  }
}
function syntheticWallet(sub: string, vaultId = 'v'.repeat(48)) {
  return {
    id: 'test-wallet', label: 'Synthetic ciphertext', mode: 'account', ownerSub: sub,
    ethereumAddress: '0x' + '1'.repeat(40),
    solanaAddress: '11111111111111111111111111111111',
    encrypted: 'aGVsbG8tc3ludGhldGljLWFlcy1nY20tY2lwaGVydGV4dA==',
    iv: 'AAAAAAAAAAAAAAAA', salt: '', createdAt: '2026-11-17T00:00:00Z',
    version: 2, protection: 'passkey', credentialId: 'b'.repeat(32), vaultId
  }
}
describe('owner-bound encrypted backup API (pure in-memory contract, no AWS traffic)', () => {
  it('serves CoinGecko supply values as exact public plain text', async () => {
    const { handler, send } = loadHandler()
    const total = await handler(makeEvent('GET', '/api/supply/total.txt'))
    expect(total).toMatchObject({
      statusCode: 200,
      body: '958972305.484242',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
    const circulating = await handler(makeEvent('GET', '/api/supply/circulating.txt'))
    expect(circulating).toMatchObject({
      statusCode: 200,
      body: '928972305.484242',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('requires a JWT owner subject for both operations', async () => {
    const { handler } = loadHandler()
    const record = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', undefined, { vaultId: record.vaultId, wallet: record }))).statusCode).toBe(401)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId))).statusCode).toBe(401)
  })
  it('binds stored ciphertext to the authenticated owner and blocks cross-account retrieval', async () => {
    const { handler, stored } = loadHandler()
    const record = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: record.vaultId, wallet: record }))).statusCode).toBe(201)
    const scopedKey = [...stored.keys()].find((key) => key.endsWith('#' + record.vaultId))
    expect(scopedKey).toBeTruthy()
    expect(stored.get(scopedKey!)?.ownerSub.S).toBe('auth0|A')
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|A'))).statusCode).toBe(200)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|B'))).statusCode).toBe(404)
  })
  it('rejects unowned ciphertext, unknown plaintext fields and duplicate cloud vaults', async () => {
    const { handler } = loadHandler()
    const good = syntheticWallet('auth0|A')
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|B', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(400)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: { ...good, mnemonic: 'never store me' } }))).statusCode).toBe(400)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(201)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: good.vaultId, wallet: good }))).statusCode).toBe(409)
  })
  it('keeps legacy records without verified owner metadata inaccessible', async () => {
    const { handler, stored } = loadHandler()
    const record = syntheticWallet('auth0|A')
    stored.set('VAULT#' + record.vaultId, { pk: { S: 'VAULT#' + record.vaultId }, record: { S: JSON.stringify(record) } })
    expect((await handler(makeEvent('GET', '/v1/vaults/' + record.vaultId, 'auth0|A'))).statusCode).toBe(404)
  })
  it('uses independent tenant namespaces so another account cannot squat the same vault id', async () => {
    const { handler, stored } = loadHandler()
    const a = syntheticWallet('auth0|A')
    const b = syntheticWallet('auth0|B', a.vaultId)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|A', { vaultId: a.vaultId, wallet: a }))).statusCode).toBe(201)
    expect((await handler(makeEvent('POST', '/v1/vaults', 'auth0|B', { vaultId: b.vaultId, wallet: b }))).statusCode).toBe(201)
    expect([...stored.keys()].filter((key) => key.endsWith('#' + a.vaultId))).toHaveLength(2)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + a.vaultId, 'auth0|A'))).statusCode).toBe(200)
    expect((await handler(makeEvent('GET', '/v1/vaults/' + b.vaultId, 'auth0|B'))).statusCode).toBe(200)
  })
  it('rejects expired or wrong-issuer authorizer claims even when sub is present', async () => {
    const { handler } = loadHandler()
    const event = makeEvent('GET', '/v1/vaults/' + 'v'.repeat(48), 'auth0|A') as any
    event.requestContext.authorizer.jwt.claims.exp = '1'
    expect((await handler(event)).statusCode).toBe(401)
    event.requestContext.authorizer.jwt.claims.exp = String(Math.floor(Date.now() / 1000) + 300)
    event.requestContext.authorizer.jwt.claims.iss = 'https://attacker.example/'
    expect((await handler(event)).statusCode).toBe(401)
  })
  it('uses the shared verified-claims adapter for JSON-encoded audience projections', async () => {
    const { handler, stored } = loadHandler()
    const record = syntheticWallet('auth0|A')
    const event = makeEvent('POST', '/v1/vaults', 'auth0|A', {
      vaultId: record.vaultId, wallet: record,
    }) as any
    event.requestContext.authorizer.jwt.claims.aud = JSON.stringify(JSON.stringify([
      'https://wallet.privatedao.org/api',
      'https://issuer.example/userinfo',
    ]))
    expect((await handler(event)).statusCode).toBe(201)
    expect(stored.size).toBe(1)
  })
  it('returns HTTP 400, not 500, for malformed encoded vault paths', async () => {
    const { handler } = loadHandler()
    const response = await handler(makeEvent('GET', '/v1/vaults/%E0%A4%A', 'auth0|A'))
    expect(response.statusCode).toBe(400)
    expect(response.body).not.toContain('internal_error')
  })
  it('makes duplicate and new early-access responses identical', async () => {
    const { handler } = loadHandler()
    const request = makeEvent('POST', '/v1/early-access', undefined,
      { email: 'synthetic@example.org', name: 'Demo <script>\nName' })
    const first = await handler(request)
    const second = await handler(request)
    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(202)
    expect(JSON.parse(first.body)).toEqual({ received: true })
    expect(first.body).toBe(second.body)
    expect(first.body).not.toContain('synthetic@example.org')
  })

  it('wires both anonymous trading routes to the injected storage adapter', () => {
    const handlerSource = readFileSync(new URL('./handler.cjs', import.meta.url), 'utf8')
    expect(handlerSource).toMatch(/jupiterTradeRpc\(event, \{[^\n]+allowAnonymous: true, db \}\)/)
    expect(handlerSource).toMatch(/proxy\(event, \{[^\n]+allowAnonymous: true, db \}\)/)
  })

})

const cardPath = '/v1/cards/early-access'
const owner = 'auth0|card-owner'
const cardKey = 'CARD_EARLY_ACCESS#' + createHash('sha256').update(owner).digest('hex')
const cardResponse = (enrolled: boolean) => ({ statusCode: 200, body: JSON.stringify({ enrolled }) })

describe('account-bound Card Early Access', () => {
  it.each(['GET', 'POST'])('requires valid gateway JWT claims before %s touches storage', async method => {
    const { handler, send } = loadHandler()
    const denied = { statusCode: 401, body: JSON.stringify({ error: 'authentication_required' }) }
    expect(await handler({
      ...makeEvent(method, cardPath, undefined, { sub: owner }),
      headers: { authorization: 'Bearer synthetic-not-validated' },
    })).toMatchObject(denied)
    for (const invalidClaim of [
      { sub: '' }, { sub: 's'.repeat(257) }, { exp: '1' },
      { iss: 'https://other.example/' }, { aud: 'https://other.example/api' },
    ]) {
      const event = makeEvent(method, cardPath, owner)
      Object.assign(event.requestContext.authorizer!.jwt.claims, invalidClaim)
      expect(await handler(event)).toMatchObject(denied)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('conditionally enrolls once across concurrent requests, retries and a fresh handler', async () => {
    const { handler, stored, send } = loadHandler()
    const post = makeEvent('POST', cardPath, owner)
    const get = makeEvent('GET', cardPath, owner)
    expect(await handler(get)).toMatchObject(cardResponse(false))
    for (const response of await Promise.all([handler(post), handler(post)])) {
      expect(response).toMatchObject(cardResponse(true))
    }
    expect([...stored.keys()]).toEqual([cardKey])
    const original = stored.get(cardKey)!
    expect(original).toMatchObject({
      ownerSub: { S: owner }, type: { S: 'CARD_EARLY_ACCESS' },
      createdAt: { S: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ input: {
      TableName: 'synthetic-test-only', Item: original, ConditionExpression: 'attribute_not_exists(pk)',
    } }))

    const reopened = loadHandler(stored)
    expect(await reopened.handler(post)).toMatchObject(cardResponse(true))
    expect(stored.get(cardKey)).toBe(original)
    expect(await reopened.handler(get)).toMatchObject(cardResponse(true))
    expect(reopened.send).toHaveBeenLastCalledWith(expect.objectContaining({ input: {
      TableName: 'synthetic-test-only', Key: { pk: { S: cardKey } }, ConsistentRead: true,
    } }))
  })

  it('keeps anonymous email signups and caller-supplied owner selectors out of Card ownership', async () => {
    const { handler, stored } = loadHandler()
    const email = 'synthetic@example.org'
    const other = 'auth0|other'
    expect((await handler(makeEvent('POST', '/v1/early-access', undefined, { email }))).statusCode).toBe(202)
    const firstStatus = makeEvent('GET', cardPath, owner)
    Object.assign(firstStatus.requestContext.authorizer!.jwt.claims, { email })
    expect(await handler(firstStatus)).toMatchObject(cardResponse(false))
    const event = makeEvent('POST', cardPath, owner, { email, ownerSub: other, sub: other })
    Object.assign(event.requestContext.authorizer!.jwt.claims, { email })
    expect(await handler({ ...event, queryStringParameters: { sub: other } })).toMatchObject(cardResponse(true))
    const status = makeEvent('GET', cardPath, other)
    Object.assign(status.requestContext.authorizer!.jwt.claims, { email })
    expect(await handler({ ...status, queryStringParameters: { ownerSub: owner } })).toMatchObject(cardResponse(false))
    expect(await handler(makeEvent('GET', cardPath, owner))).toMatchObject(cardResponse(true))
    expect(stored.size).toBe(2)
  })

  it('returns an error on storage failure or a write with no persisted enrollment', async () => {
    const { handler, stored, send } = loadHandler()
    const post = makeEvent('POST', cardPath, owner)
    send.mockRejectedValueOnce(new Error('write unavailable'))
    expect(await handler(post)).toMatchObject({ statusCode: 500, body: '{"error":"internal_error"}' })
    expect(stored.size).toBe(0)
    send.mockResolvedValueOnce({})
    expect(await handler(post)).toMatchObject({ statusCode: 500, body: '{"error":"internal_error"}' })
    send.mockRejectedValueOnce(new Error('read unavailable'))
    expect(await handler(makeEvent('GET', cardPath, owner))).toMatchObject({ statusCode: 500, body: '{"error":"internal_error"}' })
    expect(await handler(post)).toMatchObject(cardResponse(true))
  })

  it('recovers the original enrollment when the write succeeds but the confirmation read fails', async () => {
    const { handler, stored, send } = loadHandler()
    const post = makeEvent('POST', cardPath, owner)
    send.mockImplementationOnce(send.getMockImplementation()!).mockRejectedValueOnce(new Error('read unavailable'))
    expect(await handler(post)).toMatchObject({ statusCode: 500, body: '{"error":"internal_error"}' })
    const original = stored.get(cardKey)
    expect(original).toBeDefined()
    expect(await handler(post)).toMatchObject(cardResponse(true))
    expect(stored.get(cardKey)).toBe(original)
    expect(await handler(makeEvent('GET', cardPath, owner))).toMatchObject(cardResponse(true))
  })

  it.each([
    { ownerSub: 'auth0|other', type: 'CARD_EARLY_ACCESS' },
    { ownerSub: owner, type: 'EARLY_ACCESS' },
  ])('requires matching owner and product evidence for reads and duplicate writes ($ownerSub, $type)', async row => {
    const { handler, stored } = loadHandler()
    const existing = { pk: { S: cardKey }, ownerSub: { S: row.ownerSub }, type: { S: row.type } }
    stored.set(cardKey, existing)
    for (const method of ['GET', 'POST']) {
      expect(await handler(makeEvent(method, cardPath, owner))).toMatchObject({ statusCode: 500, body: '{"error":"internal_error"}' })
    }
    expect(stored.get(cardKey)).toBe(existing)
  })
})

describe('wallet beta stack Card routes', () => {
  const { Resources } = JSON.parse(readFileSync(new URL('../../infra/stacks/pdao-wallet-beta-backend.template.json', import.meta.url), 'utf8'))
  it.each(['GET', 'POST'])('binds %s to the existing wallet JWT authorizer and proxy', method => {
    const vault = Resources.GetVaultRoute.Properties
    const routes = Object.values(Resources) as { Type: string; Properties: Record<string, unknown> }[]
    const matching = routes.filter(r => r.Type === 'AWS::ApiGatewayV2::Route' && r.Properties.RouteKey === `${method} ${cardPath}`)
    expect(matching).toHaveLength(1)
    expect(matching[0].Properties).toMatchObject({
      ApiId: { Ref: 'WalletHttpApi' }, Target: vault.Target, AuthorizationType: 'JWT', AuthorizerId: vault.AuthorizerId,
    })
    expect(Resources.EarlyAccessRoute.Properties.RouteKey).toBe('POST /v1/early-access')
    expect(Resources.EarlyAccessRoute.Properties.AuthorizationType ?? 'NONE').toBe('NONE')
  })
  it('uses the wallet function, table-scoped GetItem/PutItem role and existing bearer-token CORS', () => {
    expect(Resources.WalletIntegration.Properties).toMatchObject({
      ApiId: { Ref: 'WalletHttpApi' }, IntegrationType: 'AWS_PROXY', PayloadFormatVersion: '2.0',
      IntegrationUri: { 'Fn::GetAtt': ['WalletFunction', 'Arn'] },
    })
    expect(Resources.WalletFunction.Properties).toMatchObject({
      Role: { 'Fn::GetAtt': ['WalletApiRole', 'Arn'] }, Environment: { Variables: { TABLE_NAME: { Ref: 'WalletTable' } } },
    })
    expect(Resources.WalletApiRole.Properties.Policies[0].PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Action: ['dynamodb:GetItem', 'dynamodb:PutItem'], Resource: { 'Fn::GetAtt': ['WalletTable', 'Arn'] },
    }])
    expect(Resources.WalletHttpApi.Properties.CorsConfiguration).toMatchObject({
      AllowMethods: expect.arrayContaining(['GET', 'POST', 'OPTIONS']),
      AllowHeaders: expect.arrayContaining(['authorization', 'content-type']),
    })
  })
  it('binds top-asset Alchemy prices to the existing JWT authorizer and wallet integration', () => {
    const wallet = Resources.GetVaultRoute.Properties
    const route = Resources.PostMarketTopPricesRoute.Properties
    expect(route).toMatchObject({
      ApiId: { Ref: 'WalletHttpApi' },
      RouteKey: 'POST /v1/market/top-prices',
      Target: wallet.Target,
      AuthorizationType: 'JWT',
      AuthorizerId: wallet.AuthorizerId,
    })
  })
})
