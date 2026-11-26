// Browser fixture. Run the rendered Wallet handler with an in-memory secret and simulated providers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import { createInterface } from 'node:readline'
import { runInNewContext } from 'node:vm'

const template = JSON.parse(execFileSync(process.execPath, [
  'scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json',
], { cwd: new URL('../../', import.meta.url), encoding: 'utf8' }))
const issuer = 'https://wallet-auth.example/'
const audience = 'https://wallet.privatedao.org/api'
const env = { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience, BILLING_HUMAN_CLIENT_IDS: 'wallet-client',
  JUPITER_TRADE_RPC_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/test-ABC123' }
const fixtureKeys = { HELIUS_API_KEY: 'fixture-only-helius-key', ALCHEMY_API_KEY: 'fixture-only-alchemy-key' }
const handler = {}
let upstream
runInNewContext(template.Resources.WalletFunction.Properties.Code.ZipFile, {
  exports: handler, Buffer, URL, AbortSignal, process: { env }, fetch: (...args) => upstream(...args),
  console: { info: assert.fail, warn: assert.fail, error: assert.fail },
  require(module) {
    if (module === 'node:crypto') return crypto
    if (module === '@aws-sdk/client-dynamodb') return { DynamoDBClient: class {} }
    if (module === '@aws-sdk/client-secrets-manager') return { GetSecretValueCommand: class {},
      SecretsManagerClient: class { async send() { return { SecretString: JSON.stringify(fixtureKeys) } } } }
    throw Error('Unexpected fixture dependency')
  },
})

let testedFailover = false
for await (const line of createInterface({ input: process.stdin })) {
  const { request, result } = JSON.parse(line)
  const providers = []
  let primaryBody
  upstream = async (endpoint, init) => {
    const url = new URL(endpoint)
    const body = JSON.parse(init.body)
    assert.equal(body.id, request.id)
    assert.equal(body.method, request.method)
    assert.deepEqual(Object.keys(init.headers), ['content-type'])
    if (url.hostname === 'mainnet.helius-rpc.com') {
      providers.push('Helius')
      primaryBody = init.body
      if (!testedFailover && body.method === 'simulateTransaction' && result.value.err === null) {
        testedFailover = true
        return new Response('Rate limited', { status: 429 })
      }
    } else {
      assert.equal(url.hostname, 'solana-mainnet.g.alchemy.com')
      assert.equal(init.body, primaryBody)
      providers.push('Alchemy')
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result })
  }
  const claims = { iss: issuer, aud: audience, azp: 'wallet-client', sub: 'auth0|fixture',
    exp: Math.floor(Date.now() / 1000) + 600 }
  const reply = await handler.handler({ rawPath: '/v1/trade/solana-rpc', body: JSON.stringify(request),
    requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims } } } })
  process.stdout.write(JSON.stringify({ status: reply.statusCode, body: reply.body, providers }) + '\n')
}
