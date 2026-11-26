import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const nodeRequire = createRequire(import.meta.url)
const origin = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
const root = '/v1/exchange/coinbase'
const testSecret = { clientId: 'fixture-client-id', clientSecret: 'fixture-server-only-secret',
  encryptionKey: Buffer.alloc(32, 8).toString('base64') }
type Item = Record<string, { S?: string; N?: string }>
function packaged() {
  const rows = new Map<string, Item>()
  class PutItemCommand { constructor(public input: any) {} }
  class GetItemCommand { constructor(public input: any) {} }
  class DeleteItemCommand { constructor(public input: any) {} }
  class GetSecretValueCommand { constructor(public input: any) {} }
  const conditional = () => { throw Object.assign(new Error('Conflict'), { name: 'ConditionalCheckFailedException' }) }
  const send = vi.fn(async (command: any) => {
    const p = command.input
    if (command instanceof GetSecretValueCommand) return { SecretString: JSON.stringify(testSecret) }
    const id = (p.Item ?? p.Key).pk.S
    const old = rows.get(id)
    if (command instanceof GetItemCommand) return { Item: old && structuredClone(old) }
    if (command instanceof DeleteItemCommand) {
      if (old?.attemptId?.S !== p.ExpressionAttributeValues[':id'].S) conditional()
      rows.delete(id); return {}
    }
    if (p.ConditionExpression === 'attribute_not_exists(pk)' && old) conditional()
    if (p.ConditionExpression?.includes('expiresAt <= :now') && old &&
        Number(old.expiresAt.N) > Number(p.ExpressionAttributeValues[':now'].N)) conditional()
    if (p.ConditionExpression === 'revision = :revision' &&
        old?.revision?.N !== p.ExpressionAttributeValues[':revision'].N) conditional()
    if (p.ConditionExpression === 'attemptId = :id' &&
        old?.attemptId?.S !== p.ExpressionAttributeValues[':id'].S) conditional()
    rows.set(id, structuredClone(p.Item)); return {}
  })
  class DynamoDBClient { send = send }
  class SecretsManagerClient { send = send }
  const network = vi.fn(async (url: string) => {
    if (url.endsWith('/oauth2/token')) return Response.json({ access_token: 'fixture-server-access-token',
      token_type: 'bearer', expires_in: 3600, scope: 'wallet:user:read wallet:accounts:read' })
    if (url.endsWith('/v2/user')) return Response.json({ data: { id: 'fixture-coinbase-owner' } })
    return Response.json({ data: [{ id: 'fixture-wallet', currency: { code: 'USDC' },
      balance: { amount: '5.000001', currency: 'USDC' } }], pagination: { next_uri: null } })
  })
  const exports: any = {}
  const source = bundleWalletBackend(fileURLToPath(new URL('./handler.cjs', import.meta.url)))
  runInNewContext(source, {
    exports, Buffer, URL, URLSearchParams, AbortSignal, fetch: network,
    console: { info: vi.fn(), error: vi.fn() },
    process: { env: { TABLE_NAME: 'fixture-only', AUTH_ISSUER: 'https://issuer.example',
      AUTH_AUDIENCE: 'https://wallet.privatedao.org/api',
      COINBASE_OAUTH_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/coinbase-oauth-AbCd12' } },
    require: (name: string) => {
      if (name === 'node:crypto') return nodeRequire(name)
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, PutItemCommand, GetItemCommand, DeleteItemCommand }
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand }
      throw new Error('Unexpected packaged dependency: ' + name)
    },
  })
  const event = (method: string, url: string, sub?: string) => ({
    rawPath: url.split('?')[0], rawQueryString: url.split('?')[1] ?? '',
    headers: { origin: 'https://wallet.privatedao.org' }, body: '{"surface":"web"}',
    requestContext: { domainName: new URL(origin).hostname, http: { method }, ...(sub ? {
      authorizer: { jwt: { claims: { sub, iss: 'https://issuer.example',
        aud: 'https://wallet.privatedao.org/api', exp: String(Math.floor(Date.now() / 1000) + 300) } } },
    } : {}) },
  })
  return { handler: exports.handler, event, network, send, rows, source }
}
it('the packaged real wallet handler enforces JWT issuer/audience/expiry before any account-start IO', async () => {
  const p = packaged()
  for (const mutation of [
    (e: any) => { delete e.requestContext.authorizer },
    (e: any) => { e.requestContext.authorizer.jwt.claims.iss = 'https://other.example' },
    (e: any) => { e.requestContext.authorizer.jwt.claims.aud = 'wrong' },
    (e: any) => { e.requestContext.authorizer.jwt.claims.exp = '0' },
  ]) {
    const request = p.event('POST', root + '/authorizations', 'auth0|fixture')
    mutation(request)
    const result = await p.handler(request)
    expect(result.statusCode).toBe(401)
  }
  expect(p.send).not.toHaveBeenCalled(); expect(p.network).not.toHaveBeenCalled()
  expect(p.source).not.toContain("require('./coinbase")
})
it('the packaged real handler completes synthetic sign-in-bound consent and hides it from another identity', async () => {
  const p = packaged()
  const start = await p.handler(p.event('POST', root + '/authorizations', 'auth0|fixture'))
  expect(start.statusCode).toBe(201)
  const begun = JSON.parse(start.body), launch = new URL(begun.launchUrl)
  const redirect = await p.handler(p.event('GET', launch.pathname + launch.search))
  expect(redirect.statusCode).toBe(302)
  const callback = p.event('GET', root + '/callback?state=' +
    encodeURIComponent(new URL(redirect.headers.location).searchParams.get('state')!) + '&code=fixture')
  const done = await p.handler({ ...callback, cookies: [redirect.cookies[0].split(';')[0]] })
  expect(done.statusCode).toBe(200)
  expect(p.network).not.toHaveBeenCalled()
  const proof = JSON.parse(done.body.match(/const message = (\{[^;]+\});/)[1]).proof
  const completed = await p.handler({ ...p.event('POST', `${root}/authorizations/${begun.attemptId}/complete`, 'auth0|fixture'),
    body: JSON.stringify({ proof }) })
  expect(completed.statusCode).toBe(200)
  const status = await p.handler(p.event('GET', `${root}/authorizations/${begun.attemptId}`, 'auth0|fixture'))
  expect(JSON.parse(status.body)).toMatchObject({ status: 'complete',
    snapshot: { accountScope: 'auth0|fixture', canSign: false, canTrade: false, holdings: [{ amount: '5.000001' }] } })
  expect((await p.handler(p.event('GET', `${root}/authorizations/${begun.attemptId}`, 'auth0|other'))).statusCode).toBe(404)
  expect(JSON.stringify([...p.rows.values()])).not.toContain('fixture-server-access-token')
  expect(JSON.stringify([...p.rows.values()])).not.toContain('5.000001')
})
it('deployment routes keep existing authoritative authorizer and expose only bounded launch/callback without JWT', () => {
  const template = JSON.parse(readFileSync(new URL('../../infra/stacks/pdao-wallet-beta-backend.template.json', import.meta.url), 'utf8'))
  const routes = Object.values(template.Resources).filter((r: any) =>
    r.Type === 'AWS::ApiGatewayV2::Route' && r.Properties.RouteKey.includes('/exchange/')) as any[]
  expect(routes).toHaveLength(6)
  for (const { Properties: route } of routes) {
    if (route.RouteKey.includes('/authorizations')) {
      expect(route.AuthorizationType).toBe('JWT')
      expect(route.AuthorizerId).toBe(template.Resources.GetVaultRoute.Properties.AuthorizerId)
    } else {
      expect([`GET ${root}/launch`, `GET ${root}/callback`]).toContain(route.RouteKey)
      expect(route.AuthorizationType).toBe('NONE')
    }
  }
  expect(template.Parameters.CoinbaseOAuthSecretArn.Default).toBe('')
  expect(template.Resources.WalletTable.Properties.TimeToLiveSpecification).toEqual({ AttributeName: 'expiresAt', Enabled: true })
})
