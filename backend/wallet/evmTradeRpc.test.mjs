import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const template = JSON.parse(execFileSync(process.execPath,
  ['scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json'], { cwd: root, encoding: 'utf8' }))
const source = bundleWalletBackend(`${root}/backend/wallet/handler.cjs`)
const nodeRequire = createRequire(import.meta.url)
const issuer = 'https://wallet-auth.example/'
const audience = 'https://wallet.example/api'
const arn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/alchemy-ABC123'
const key = 'fixture-only-alchemy-key'
const human = {
  iss: issuer, aud: audience, sub: 'auth0|human', azp: 'wallet-client',
  exp: Math.floor(Date.now() / 1000) + 600,
}
const slugs = new Map([
  [1, 'eth-mainnet'], [8453, 'base-mainnet'], [42161, 'arb-mainnet'],
  [4663, 'robinhood-mainnet'], [5042, 'arc-mainnet'],
])
const request = (method, params = []) => ({ jsonrpc: '2.0', id: 1, method, params })
const event = (chainId, body, claims = human) => ({
  rawPath: '/v1/trade/evm-rpc',
  headers: { 'x-pdao-chain-id': String(chainId) },
  requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims } } },
  body: JSON.stringify(body),
})

function packaged(upstream = vi.fn(async (url, init) => {
  const payload = JSON.parse(init.body)
  const [chainId] = [...slugs].find(([, slug]) => url.startsWith(`https://${slug}.`)) ?? [1]
  return Response.json({ jsonrpc: '2.0', id: payload.id, result: `0x${chainId.toString(16)}` })
})) {
  const secret = vi.fn(async () => ({ SecretString: JSON.stringify({ ALCHEMY_API_KEY: key }) }))
  class Command { constructor(input) { this.input = input } }
  class SecretsManagerClient { send(command) { return secret(command.input) } }
  const exports = {}
  runInNewContext(source, {
    exports, Buffer, URL, AbortSignal, Response, fetch: upstream,
    console: { info() {}, error() {}, warn() {} },
    process: { env: {
      AUTH_ISSUER: issuer, AUTH_AUDIENCE: audience, BILLING_HUMAN_CLIENT_IDS: 'wallet-client',
      JUPITER_TRADE_RPC_SECRET_ARN: arn,
    } },
    require(name) {
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient: class {} }
      if (name === 'node:crypto') return nodeRequire(name)
      throw Error('Unexpected dependency')
    },
  })
  return { call: exports.handler, upstream, secret }
}

describe('Wallet Alchemy EVM Trade RPC', () => {
  it('declares one JWT-protected route bound to the existing Alchemy secret permission', () => {
    const route = template.Resources.PostEvmTradeRpcRoute
    expect(route.Condition).toBe('HasJupiterTradeRpc')
    expect(route.Properties.RouteKey).toBe('POST /v1/trade/evm-rpc')
    expect(route.Properties.AuthorizationType).toBe('JWT')
    expect(route.Properties.AuthorizerId).toEqual({ Ref: 'WalletJwtAuthorizerId' })
  })

  it('selects Alchemy only for the configured supported EVM networks', async () => {
    const p = packaged()
    for (const [chainId, slug] of slugs) {
      const reply = await p.call(event(chainId, request('eth_chainId')))
      expect(reply.statusCode).toBe(200)
      expect(JSON.parse(reply.body).result).toBe(`0x${chainId.toString(16)}`)
      expect(p.upstream.mock.calls.at(-1)[0]).toBe(`https://${slug}.g.alchemy.com/v2/${key}`)
    }
    expect(p.secret).toHaveBeenCalledOnce()
  })

  it('forwards locally signed transactions to Alchemy without exposing the key', async () => {
    const raw = `0x02${'11'.repeat(96)}`
    const hash = `0x${'a'.repeat(64)}`
    const p = packaged(vi.fn(async (_url, init) => {
      expect(JSON.parse(init.body)).toEqual(request('eth_sendRawTransaction', [raw]))
      return Response.json({ jsonrpc: '2.0', id: 1, result: hash })
    }))
    const reply = await p.call(event(8453, request('eth_sendRawTransaction', [raw])))

    expect(reply.statusCode).toBe(200)
    expect(reply.body).toContain(hash)
    expect(reply.body).not.toContain(key)
    expect(p.upstream).toHaveBeenCalledOnce()
  })

  it('supports hash-pinned EIP-1898 reads while requiring canonical block hashes', async () => {
    const blockHash = `0x${'ab'.repeat(32)}`
    const blockRef = { blockHash, requireCanonical: true }
    const p = packaged(vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body)
      return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x1234' })
    }))
    for (const body of [
      request('eth_getCode', [`0x${'11'.repeat(20)}`, blockRef]),
      request('eth_call', [{ to: `0x${'11'.repeat(20)}`, data: '0x70a08231' }, blockRef]),
      request('eth_getBalance', [`0x${'11'.repeat(20)}`, blockRef]),
    ]) {
      expect((await p.call(event(1, body))).statusCode).toBe(200)
      expect(JSON.parse(p.upstream.mock.calls.at(-1)[1].body)).toEqual(body)
    }
    expect((await p.call(event(1, request('eth_getBalance', [`0x${'11'.repeat(20)}`, {
      blockHash, requireCanonical: false,
    }])))).statusCode).toBe(400)
  })

  it('rejects untrusted identities, unapproved methods, malformed params, and unknown networks before upstream I/O', async () => {
    const p = packaged()
    expect((await p.call(event(1, request('eth_chainId'), { ...human, azp: 'foreign' }))).statusCode).toBe(401)
    expect((await p.call(event(1, request('eth_accounts')))).statusCode).toBe(400)
    expect((await p.call(event(1, request('eth_sendTransaction', [{ from: `0x${'1'.repeat(40)}` }])))).statusCode).toBe(400)
    expect((await p.call(event(999, request('eth_chainId')))).statusCode).toBe(400)
    expect(p.secret).not.toHaveBeenCalled()
    expect(p.upstream).not.toHaveBeenCalled()
  })
})
