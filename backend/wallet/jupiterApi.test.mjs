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
const publicPath = '/v1/trade/jupiter/public'
const jupiterKey = 'jup_fixture_key_0123456789'
const jupiterArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/jupiter-api-ABC123'
const alchemyArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/solana-mainnet-rpc-ABC123'
const issuer = 'https://wallet-auth.example/'
const audience = 'https://wallet.example/api'
const payer = '11111111111111111111111111111111'
const feeAccount = 'Vote111111111111111111111111111111111111111'
const output = 'SysvarRent111111111111111111111111111111111'
const human = { iss: issuer, aud: audience, sub: 'auth0|human', azp: 'wallet-client', exp: Math.floor(Date.now() / 1000) + 1000 }
const event = (body, claims = human, route = path, sourceIp = '198.51.100.9') => ({
  rawPath: route, requestContext: { http: { method: 'POST', sourceIp }, authorizer: { jwt: { claims } } }, body: JSON.stringify(body),
})
const signedTransaction = Buffer.alloc(100, 1).toString('base64')
function packaged(upstream = vi.fn(async () => Response.json({ ok: true })), env = {}, rateLimit = vi.fn(async () => {})) {
  const secret = vi.fn(async ({ SecretId }) => ({
    SecretString: JSON.stringify({ JUP_API: jupiterKey }),
  }))
  const logs = vi.fn(), exports = {}
  class Command { constructor(input) { this.input = input } }
  class SecretsManagerClient { send(command) { return secret(command.input) } }
  class DynamoDBClient { send(command) { return rateLimit(command.input) } }
  runInNewContext(source, {
    exports, Buffer, URL, URLSearchParams, AbortSignal, fetch: upstream, console: { info: logs, error: logs, warn: logs },
    process: { env: { AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience, BILLING_HUMAN_CLIENT_IDS: 'wallet-client',
      JUPITER_API_SECRET_ARN: jupiterArn, JUPITER_TRADE_RPC_SECRET_ARN: alchemyArn,
      JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME: 'pdao-wallet-beta-public-trade-limits', ...env } },
    require(name) {
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, UpdateItemCommand: Command }
      if (name === 'node:crypto') return nodeRequire(name)
      throw Error('Unexpected dependency')
    },
  })
  return { call: exports.handler, upstream, secret, logs, rateLimit }
}
const order = query => ({ action: 'order', query })
const build = query => ({ action: 'build', query })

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
  it('exposes the allowlisted proxy to guests through the IP-limited route', async () => {
    const rateLimit = vi.fn(async input => {
      expect(input.TableName).toBe('pdao-wallet-beta-public-trade-limits')
      expect(input.Key.pk.S).toMatch(/^PUBLIC_TRADE#\d+#(?:[a-f0-9]{64})$/)
      expect(input.Key.pk.S).not.toContain('198.51.100.9')
      expect(input.ConditionExpression).toBe('attribute_not_exists(#requests) OR #requests < :limit')
    })
    const p = packaged(undefined, {}, rateLimit)
    const result = await p.call(event(order(`inputMint=${payer}&outputMint=${output}&amount=1`), null, publicPath))
    expect(result.statusCode).toBe(200)
    expect(p.rateLimit).toHaveBeenCalledOnce()
    expect(p.secret).toHaveBeenCalledOnce()
    expect(p.upstream).toHaveBeenCalledOnce()
  })
  it('throttles guests at the IP budget and fails closed without the limiter table', async () => {
    let used = 0
    const rateLimit = vi.fn(async () => {
      if (used >= 2) throw Object.assign(new Error('conditional limit'), { name: 'ConditionalCheckFailedException' })
      used++
    })
    const p = packaged(undefined, {}, rateLimit)
    const request = event(order(`inputMint=${payer}&outputMint=${output}&amount=1`), null, publicPath)
    expect((await p.call(request)).statusCode).toBe(200)
    expect((await p.call(request)).statusCode).toBe(200)
    expect((await p.call(request)).statusCode).toBe(429)
    expect(p.upstream).toHaveBeenCalledTimes(2)

    const unavailable = packaged(undefined, { JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME: '' })
    expect((await unavailable.call(request)).statusCode).toBe(503)
    expect(unavailable.secret).not.toHaveBeenCalled()
    expect(unavailable.upstream).not.toHaveBeenCalled()
  })
  it('proxies token metadata search and sanitizes provider fields before returning them', async () => {
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe('https://api.jup.ag/tokens/v2/search?query=USD%20Coin')
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': jupiterKey })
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
    expect(result.body).not.toContain(jupiterKey)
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
  it('routes quote-only Solana estimates to the authenticated Jupiter Swap API', async () => {
    const query = `inputMint=${payer}&outputMint=${output}&amount=12&slippageBps=50`
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe(`https://api.jup.ag/swap/v2/order?${query}`)
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': jupiterKey })
      return Response.json({ inputMint: payer, outputMint: output, inAmount: '12', outAmount: '10' })
    })
    const p = packaged(upstream)
    expect((await p.call(event(order(query)))).statusCode).toBe(200)
    expect(p.secret).toHaveBeenCalledWith({ SecretId: jupiterArn })
    expect(p.logs).not.toHaveBeenCalled()
  })
  it('builds a Jupiter RTSE order through the protected server-side API key', async () => {
    const query = `inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=rtse&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe(`https://api.jup.ag/swap/v2/build?${query}`)
      expect(init.method).toBe('GET')
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': jupiterKey })
      return Response.json({ inputMint: payer, outputMint: output, inAmount: '12', outAmount: '10', slippageBps: 15 })
    })
    expect((await packaged(upstream).call(event(build(query)))).statusCode).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
  })
  it('requests a manual Jupiter build at the exact user-selected tolerance', async () => {
    const query = `inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=50&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`
    const upstream = vi.fn(async (url, init) => {
      expect(url).toBe(`https://api.jup.ag/swap/v2/build?${query}`)
      expect(init.method).toBe('GET')
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': jupiterKey })
      return Response.json({ inputMint: payer, outputMint: output, inAmount: '12', outAmount: '10' })
    })
    expect((await packaged(upstream).call(event(build(query)))).statusCode).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
  })
  it('accepts user-selected slippage up to the non-zero-minimum application ceiling', async () => {
    const query = `inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=9990&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`
    const upstream = vi.fn(async url => {
      expect(url).toContain(`slippageBps=9990`)
      return Response.json({ inputMint: payer, outputMint: output, inAmount: '12', outAmount: '10' })
    })
    expect((await packaged(upstream).call(event(build(query)))).statusCode).toBe(200)
    const rtse = `inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=rtse&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`
    expect((await packaged().call(event(build(rtse)))).statusCode).toBe(200)
    const invalid = `inputMint=${payer}&outputMint=${output}&amount=12&taker=${payer}&slippageBps=9991&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`
    expect((await packaged().call(event(build(invalid)))).statusCode).toBe(400)
  })
  it('rejects unrecognized parameters, duplicate keys, extra payload and invalid secret binding', async () => {
    const p = packaged()
    const invalid = [
      order(`inputMint=${payer}&outputMint=${output}&amount=1&unexpected=https://example.com`),
      order(`inputMint=${payer}&inputMint=${payer}&outputMint=${output}&amount=1`),
      build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&excludeRouters=okx&computeUnitPricePercentile=medium`),
      build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&priorityFeeLamports=1&computeUnitPricePercentile=medium`),
      build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&computeUnitPricePercentile=medium`),
      build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&computeUnitPricePercentile=medium&platformFeeBps=25&feeAccount=${feeAccount}`),
      build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=not-a-public-key`),
      { action: 'execute', signedTransaction, requestId: 'order-1' },
      { action: 'token-search', query: 'USDC', extra: 'not-allowed' },
      { action: 'token-search', query: 'https://example.com' },
      { action: 'token-recent', query: 'ignored' },
    ]
    for (const body of invalid) expect((await p.call(event(body))).statusCode).toBe(400)
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
    const invalidArn = packaged(undefined, { JUPITER_API_SECRET_ARN: '' })
    expect((await invalidArn.call(event(build(`inputMint=${payer}&outputMint=${output}&amount=1&taker=${payer}&slippageBps=50&computeUnitPricePercentile=medium&platformFeeBps=50&feeAccount=${feeAccount}`)))).statusCode).toBe(503)
    expect(invalidArn.upstream).not.toHaveBeenCalled()
  })
  it('does not return provider credentials in error bodies or logs', async () => {
    const query = `inputMint=${payer}&outputMint=${output}&amount=12&slippageBps=50`
    const p = packaged(vi.fn(async () => new Response(jupiterKey, { headers: { 'content-type': 'application/json' } })))
    const result = await p.call(event(order(query)))
    expect(result.statusCode).toBe(502)
    expect(result.body).not.toContain(jupiterKey)
    expect(p.logs).not.toHaveBeenCalled()
  })
})
