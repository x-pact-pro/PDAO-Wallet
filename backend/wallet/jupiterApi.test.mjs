import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const template = JSON.parse(execFileSync(process.execPath,
  ['scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json'], { cwd: root, encoding: 'utf8' }))
const source = bundleWalletBackend(`${root}/backend/wallet/handler.cjs`)
const nodeRequire = createRequire(import.meta.url)
const path = '/v1/trade/jupiter'
const key = 'jup_fixture_key_0123456789'
const arn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/jupiter-api-ABC123'
const issuer = 'https://wallet-auth.example/'
const audience = 'https://wallet.example/api'
const payer = '11111111111111111111111111111111'
const output = 'SysvarRent111111111111111111111111111111111'
const human = { iss: issuer, aud: audience, sub: 'auth0|human', azp: 'wallet-client', exp: Math.floor(Date.now() / 1000) + 1000 }
const event = (body, claims = human) => ({
  rawPath: path, requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims } } }, body: JSON.stringify(body),
})
const signedTransaction = Buffer.alloc(100, 1).toString('base64')
function packaged(upstream = vi.fn(async () => Response.json({ ok: true })), env = {}) {
  const secret = vi.fn(async () => ({ SecretString: JSON.stringify({ JUP_API: key }) }))
  const logs = vi.fn(), exports = {}
  class Command { constructor(input) { this.input = input } }
  class SecretsManagerClient { send(command) { return secret(command.input) } }
  runInNewContext(source, {
    exports, Buffer, URL, URLSearchParams, AbortSignal, fetch: upstream, console: { info: logs, error: logs, warn: logs },
    process: { env: { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience, BILLING_HUMAN_CLIENT_IDS: 'wallet-client',
      JUPITER_API_SECRET_ARN: arn, ...env } },
    require(name) {
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient: class {} }
      if (name === 'node:crypto') return nodeRequire(name)
      throw Error('Unexpected dependency')
    },
  })
  return { call: exports.handler, upstream, secret, logs }
}
const order = query => ({ action: 'order', query })
const execute = { action: 'execute', signedTransaction, requestId: 'order-1' }

afterEach(() => vi.unstubAllGlobals())

describe('Wallet Jupiter API proxy', () => {
  it('renders an optional JWT route and exact secret read permission', () => {
    expect(template.Resources.PostJupiterApiRoute.Condition).toBe('HasJupiterApi')
    expect(template.Resources.PostJupiterApiRoute.Properties).toMatchObject({
      RouteKey: `POST ${path}`, AuthorizationType: 'JWT', AuthorizerId: { Ref: 'WalletJwtAuthorizerId' },
    })
    expect(template.Resources).not.toHaveProperty('WalletAuth0JwtAuthorizer')
    const policy = template.Resources.WalletApiRole.Properties.Policies.map(p => p['Fn::If']).find(p => p?.[0] === 'HasJupiterApi')
    expect(policy[1].PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: { Ref: 'JupiterApiSecretArn' },
    }])
  })
  it('requires a human Wallet token before reading the Jupiter key', async () => {
    const p = packaged()
    const tokenSearch = { action: 'token-search', query: 'USDC' }
    for (const claims of [null, { ...human, aud: 'other' }, { ...human, azp: 'foreign' }, { ...human, gty: 'client-credentials' }]) {
      expect((await p.call(event(order(`inputMint=${payer}&outputMint=${output}&amount=1`), claims))).statusCode).toBe(401)
      expect((await p.call(event(tokenSearch, claims))).statusCode).toBe(401)
    }
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
  })
  it('proxies token metadata search and sanitizes provider fields before returning them', async () => {
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe('https://api.jup.ag/tokens/v2/search?query=USD%20Coin')
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': key })
      return Response.json([
        { id: payer, name: 'USD Coin', symbol: 'USDC', decimals: 6,
          icon: 'https://static.datapi.jup.ag/token-icons/usdc.webp',
          usdPrice: 1, isVerified: true, address: 'ignored', secret: 'ignored' },
        { id: output, name: 'Bad token', symbol: 'BAD', decimals: 6, icon: 'https://outside.example/token.png' },
        { id: 'not-a-solana-address', name: 'Invalid', symbol: 'BAD', decimals: 6 },
      ])
    })
    const p = packaged(upstream)
    const result = await p.call(event({ action: 'token-search', query: 'USD Coin' }))
    expect(result.statusCode).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'jupiter',
      tokens: [
        { address: payer, name: 'USD Coin', symbol: 'USDC', decimals: 6,
          image: 'https://static.datapi.jup.ag/token-icons/usdc.webp', priceUsd: 1, verified: true },
        { address: output, name: 'Bad token', symbol: 'BAD', decimals: 6 },
      ],
    })
    expect(result.body).not.toContain(key)
    expect(result.body).not.toContain('ignored')
    expect(JSON.parse(result.body).tokens[1]).not.toHaveProperty('image')
    expect(upstream).toHaveBeenCalledOnce()
    expect(p.secret).toHaveBeenCalledOnce()
    expect(p.logs).not.toHaveBeenCalled()
  })
  it('returns recent Solana launches with verified and risk labels through a short authenticated cache', async () => {
    const upstream = vi.fn(async url => {
      expect(url).toBe('https://api.jup.ag/tokens/v2/recent')
      return Response.json([
        { id: payer, name: 'Recent Token', symbol: 'NEW', decimals: 9, isVerified: true,
          organicScore: 72, organicScoreLabel: 'high',
          audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 12.5, isSus: true, ignored: 'no' } },
      ])
    })
    const p = packaged(upstream)
    const first = await p.call(event({ action: 'token-recent' }))
    const second = await p.call(event({ action: 'token-recent' }))
    expect(first.statusCode).toBe(200)
    expect(JSON.parse(first.body)).toMatchObject({
      provider: 'jupiter',
      tokens: [{
        address: payer, name: 'Recent Token', symbol: 'NEW', decimals: 9,
        verified: true, recent: true, organicScore: 72, organicScoreLabel: 'high',
        audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 12.5, isSus: true },
      }],
    })
    expect(JSON.parse(first.body).tokens[0].audit).not.toHaveProperty('ignored')
    expect(second.statusCode).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
    expect(p.secret).toHaveBeenCalledOnce()
  })
  it('forwards a bounded order request with the key only in x-api-key', async () => {
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe(`https://api.jup.ag/swap/v2/order?inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=50`)
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': key })
      return Response.json({ inputMint: payer, outputMint: output, inAmount: '12', outAmount: '10' })
    })
    const p = packaged(upstream)
    expect((await p.call(event(order(`inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=50`)))).statusCode).toBe(200)
    expect(p.secret).toHaveBeenCalledWith({ SecretId: arn })
    expect(p.logs).not.toHaveBeenCalled()
  })
  it('sends only Jupiter documented signed-transaction and request-ID fields', async () => {
    const upstream = vi.fn(async (_url, init) => {
      expect(init.method).toBe('POST')
      expect(init.headers).toEqual({ accept: 'application/json', 'content-type': 'application/json', 'x-api-key': key })
      expect(JSON.parse(init.body)).toEqual({ signedTransaction, requestId: 'order-1' })
      return Response.json({ status: 'Success', signature: 'fixture-signature' })
    })
    expect((await packaged(upstream).call(event(execute))).statusCode).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
  })
  it('rejects unrecognized parameters, duplicate keys, extra payload and invalid secret binding', async () => {
    const p = packaged()
    const invalid = [
      order(`inputMint=${payer}&outputMint=${output}&amount=1&unexpected=https://example.com`),
      order(`inputMint=${payer}&inputMint=${payer}&outputMint=${output}&amount=1`),
      { ...execute, lastValidBlockHeight: '999' },
      { action: 'execute', signedTransaction: 'AQI=', requestId: 'order-1' },
      { action: 'token-search', query: 'USDC', extra: 'not-allowed' },
      { action: 'token-search', query: 'https://example.com' },
      { action: 'token-recent', query: 'ignored' },
    ]
    for (const body of invalid) expect((await p.call(event(body))).statusCode).toBe(400)
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
    const invalidArn = packaged(undefined, { JUPITER_API_SECRET_ARN: '' })
    expect((await invalidArn.call(event(execute))).statusCode).toBe(503)
    expect(invalidArn.upstream).not.toHaveBeenCalled()
  })
  it('does not return provider credentials in error bodies or logs', async () => {
    const p = packaged(vi.fn(async () => new Response(key, { headers: { 'content-type': 'application/json' } })))
    const result = await p.call(event(execute))
    expect(result.statusCode).toBe(502)
    expect(result.body).not.toContain(key)
    expect(p.logs).not.toHaveBeenCalled()
  })
})
