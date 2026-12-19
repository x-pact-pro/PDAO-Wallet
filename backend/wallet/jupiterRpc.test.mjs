import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { address } from '@solana/kit'
import { AddressLookupTableProgram, PublicKey } from '@solana/web3.js'
import { createJupiterTradeRpc } from '../../src/lib/jupiterTradeRpc'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from '../../src/lib/assistantBilling'
import { decodeJupiterTransaction, readJupiterIntent } from '../../src/lib/jupiterOrder'
import { inspectJupiterSwap } from '../../src/lib/solanaTransactionSecurity'
import { solanaMainnetRpcUrl } from '../../src/lib/solanaMainnet'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const template = JSON.parse(execFileSync(process.execPath,
  ['scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json'], { cwd: root, encoding: 'utf8' }))
const source = bundleWalletBackend(`${root}/backend/wallet/handler.cjs`)
const nodeRequire = createRequire(import.meta.url)
const fixture = JSON.parse(readFileSync(new URL('../../scripts/fixtures/jupiter-shared-v2-order.json', import.meta.url)))
const issuer = 'https://wallet-auth.example/', arn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/test-ABC123'
const keys = { ALCHEMY_API_KEY: 'fixture-only-alchemy-key' }
const path = '/v1/trade/solana-rpc'
const publicPath = '/v1/trade/solana-rpc/public'
const config = { origin: BILLING_API_ORIGIN, jupiterTradeRpc: true }
const publicConfig = { ...config, jupiterTradeRpcPublic: true }
const human = { iss: issuer, aud: BILLING_API_AUDIENCE, sub: 'auth0|test', azp: 'wallet-client', exp: Math.floor(Date.now() / 1000) + 1000 }
const envelope = (method, params = []) => ({ jsonrpc: '2.0', id: '1', method, params })
const event = (body, claims = human, route = path, sourceIp = '198.51.100.10') => ({
  rawPath: route, requestContext: { http: { method: 'POST', sourceIp }, authorizer: { jwt: { claims } } }, body: JSON.stringify(body),
})
const ok = (id, result) => Response.json({ jsonrpc: '2.0', id, result })
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const bankError = { InstructionError: [3, { Custom: 6001 }] }
const simConfig = { commitment: 'confirmed', encoding: 'base64', sigVerify: false, innerInstructions: true }
function packaged(upstream = vi.fn(async (_url, init) => ok(JSON.parse(init.body).id, genesis)), overrides = {}, rateLimit = vi.fn(async () => {})) {
  const secret = vi.fn(async () => ({ SecretString: JSON.stringify(keys) }))
  const logs = vi.fn(), exports = {}
  class Command { constructor(input) { this.input = input } }
  class SecretsManagerClient { send(command) { return secret(command.input) } }
  class DynamoDBClient { send(command) { return rateLimit(command.input) } }
  runInNewContext(source, {
    exports, Buffer, URL, AbortSignal, fetch: upstream, console: { info: logs, error: logs, warn: logs },
    process: { env: { AUTH_ISSUER: issuer, AUTH_AUDIENCE: BILLING_API_AUDIENCE, BILLING_HUMAN_CLIENT_IDS: 'wallet-client',
      JUPITER_TRADE_RPC_SECRET_ARN: arn, JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME: 'pdao-wallet-beta-public-trade-limits', ...overrides } },
    require(name) {
      if (name === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, UpdateItemCommand: Command }
      if (name === 'node:crypto') return nodeRequire(name)
      throw Error('Unexpected dependency')
    },
  })
  return { call: exports.handler, upstream, secret, logs, rateLimit }
}
function browser(gateway) {
  const getToken = vi.fn(async () => 'fixture-wallet-jwt')
  const http = vi.fn(async (url, init) => {
    expect(url).toBe(BILLING_API_ORIGIN + path)
    expect(init.headers.get('Authorization')).toBe('Bearer fixture-wallet-jwt')
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    const result = await gateway.call(event(JSON.parse(init.body)))
    return new Response(result.body, { status: result.statusCode, headers: result.headers })
  })
  vi.stubGlobal('fetch', http)
  return { client: createJupiterTradeRpc(getToken, config), getToken, http }
}
function publicBrowser(gateway) {
  const http = vi.fn(async (url, init) => {
    expect(url).toBe(BILLING_API_ORIGIN + publicPath)
    expect(init.headers.has('Authorization')).toBe(false)
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    const result = await gateway.call(event(JSON.parse(init.body), null, publicPath))
    return new Response(result.body, { status: result.statusCode, headers: result.headers })
  })
  vi.stubGlobal('fetch', http)
  return { client: createJupiterTradeRpc(undefined, publicConfig, true, true), http }
}
afterEach(() => vi.unstubAllGlobals())
describe('Wallet Jupiter Trade RPC', () => {
  it('conditionally renders one JWT route with an exact secret binding', () => {
    const route = template.Resources.PostJupiterTradeRpcRoute
    expect(route.Condition).toBe('HasJupiterTradeRpc')
    expect(route.Properties).toEqual({ ...template.Resources.GetBillingStatusRoute.Properties, RouteKey: `POST ${path}` })
    expect(route.Properties.AuthorizationType).toBe('JWT')
    expect(template.Parameters.JupiterTradeRpcSecretArn.Default).toBe('')
    const policy = template.Resources.WalletApiRole.Properties.Policies.map(p => p['Fn::If']).find(p => p?.[0] === route.Condition)
    expect(policy[1].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: { Ref: 'JupiterTradeRpcSecretArn' } }])
    expect(policy[2]).toEqual({ Ref: 'AWS::NoValue' })
  })
  it('renders a separate public RPC route backed by the IP limiter table', () => {
    expect(template.Resources.PostJupiterTradeRpcPublicRoute).toMatchObject({
      Condition: 'HasJupiterTradeRpc',
      Properties: { RouteKey: `POST ${publicPath}`, AuthorizationType: 'NONE' },
    })
    expect(template.Resources.JupiterPublicRateLimitTable.Properties).toMatchObject({
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    })
    const policy = template.Resources.WalletApiRole.Properties.Policies.map(p => p['Fn::If'])
      .find(p => p?.[0] === 'HasPublicJupiterTrade')
    expect(policy[1].PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Action: 'dynamodb:UpdateItem', Resource: { 'Fn::GetAtt': ['JupiterPublicRateLimitTable', 'Arn'] },
    }])
  })
  it('requires a verified human Wallet audience and app before reading credentials', async () => {
    const p = packaged()
    for (const claims of [null, { ...human, aud: 'other' }, { ...human, azp: 'foreign' }, { ...human, gty: 'client-credentials' }, { ...human, exp: 0 }]) {
      expect((await p.call(event(envelope('getGenesisHash'), claims))).statusCode).toBe(401)
    }
    expect(p.secret).not.toHaveBeenCalled(); expect(p.upstream).not.toHaveBeenCalled()
  })
  it('allows guests to read and submit only a locally signed transaction through the rate-limited Alchemy gateway', async () => {
    const rateLimit = vi.fn(async input => {
      expect(input.TableName).toBe('pdao-wallet-beta-public-trade-limits')
      expect(input.Key.pk.S).toMatch(/^PUBLIC_TRADE#\d+#(?:[a-f0-9]{64})$/)
      expect(input.Key.pk.S).not.toContain('198.51.100.10')
    })
    const p = packaged(vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return ok(request.id, request.method === 'getGenesisHash' ? genesis : '5'.repeat(64))
    }), {}, rateLimit)
    const ui = publicBrowser(p)
    expect(await ui.client.request('getGenesisHash', [])).toBe(genesis)
    const signed = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 1), Buffer.from([0x81, 1, 0, 0])]).toString('base64')
    expect(await ui.client.request('sendTransaction', [signed, {
      encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0,
    }])).toBe('5'.repeat(64))
    expect(ui.http).toHaveBeenCalledTimes(2)
    expect(p.rateLimit).toHaveBeenCalledTimes(2)
    expect(p.secret).toHaveBeenCalledOnce()
    expect(p.upstream.mock.calls.every(([url]) => url === `https://solana-mainnet.g.alchemy.com/v2/${keys.ALCHEMY_API_KEY}`)).toBe(true)
  })
  it('rejects writes, batches, unsupported parameters, and signed packets before I/O', async () => {
    const p = packaged(), encoded = fixture.order.transaction
    const signed = Buffer.from(encoded, 'base64'); signed[1] = 1
    const bad = [envelope('sendTransaction', [encoded]), envelope('requestAirdrop'), [envelope('getBalance')],
      envelope('getProgramAccounts'), envelope('getMinimumBalanceForRentExemption', [2048]),
      envelope('getMultipleAccounts', [Array(11).fill(genesis), { encoding: 'base64' }]),
      envelope('simulateTransaction', [signed.toString('base64'), simConfig]), envelope('simulateTransaction', [encoded, { ...simConfig, sigVerify: true }]),
      envelope('simulateTransaction', [encoded, { ...simConfig, replaceRecentBlockhash: true }]), { ...envelope('getGenesisHash'), endpoint: 'elsewhere' }]
    for (const r of bad) expect((await p.call(event(r))).statusCode).toBe(400)
    expect(p.secret).not.toHaveBeenCalled(); expect(p.upstream).not.toHaveBeenCalled()
  })
  it('allows finalized slot reads and only the bounded SPR asset registry scan', async () => {
    const p = packaged(vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({ jsonrpc: '2.0', id: request.id, result: request.method === 'getSlot' ? 7 : [] })
    }))
    const registry = 'ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW'
    const query = { commitment: 'finalized', encoding: 'base64', filters: [
      { dataSize: 48 }, { memcmp: { offset: 0, encoding: 'base64', bytes: 'BQ==' } },
    ] }
    expect((await p.call(event(envelope('getSlot', [{ commitment: 'finalized' }])))).statusCode).toBe(200)
    expect((await p.call(event(envelope('getProgramAccounts', [registry, query])))).statusCode).toBe(200)
    for (const request of [
      envelope('getBlockTime', [-1]),
      envelope('getProgramAccounts', [registry, { ...query, filters: [] }]),
      envelope('getProgramAccounts', ['11111111111111111111111111111111', query]),
      envelope('getProgramAccounts', [registry, { ...query, filters: [{ dataSize: 48 },
        { memcmp: { offset: 0, encoding: 'base64', bytes: 'AA==' } }] }]),
    ]) expect((await p.call(event(request))).statusCode).toBe(400)
    expect(p.upstream).toHaveBeenCalledTimes(2)
  })
  it('allows CCTP-sized bounded account reads and validates signed transaction simulation', async () => {
    const p = packaged(vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({ jsonrpc: '2.0', id: request.id, result: request.method === 'getMultipleAccounts'
        ? { context: { slot: 8 }, value: Array(request.params[0].length).fill(null) } : { context: { slot: 8 }, value: { err: null } } })
    }))
    const accounts = Array(8).fill(genesis)
    expect((await p.call(event(envelope('getMultipleAccounts', [accounts, { commitment: 'finalized', encoding: 'base64' }])))).statusCode).toBe(200)
    const signed = Buffer.from(fixture.order.transaction, 'base64'); signed[1] = 1
    expect((await p.call(event(envelope('simulateTransaction', [signed.toString('base64'), {
      commitment: 'confirmed', encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false,
    }])))).statusCode).toBe(200)
    expect(p.upstream).toHaveBeenCalledTimes(2)
  })
  it('supports the two-signer partially signed CCTP review and broadcast packet shape', async () => {
    const p = packaged(vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({ jsonrpc: '2.0', id: request.id,
        result: request.method === 'simulateTransaction' ? { context: { slot: 8 }, value: { err: null } } : '4'.repeat(64) })
    }))
    const legacyMessage = Buffer.from([2, 0, 0, 1])
    const partial = Buffer.concat([Buffer.from([2]), Buffer.alloc(64), Buffer.alloc(64, 1), legacyMessage]).toString('base64')
    const signed = Buffer.concat([Buffer.from([2]), Buffer.alloc(64, 2), Buffer.alloc(64, 1), legacyMessage]).toString('base64')
    expect((await p.call(event(envelope('simulateTransaction', [partial, {
      commitment: 'confirmed', encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false,
    }])))).statusCode).toBe(200)
    expect((await p.call(event(envelope('simulateTransaction', [signed, {
      commitment: 'confirmed', encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false,
    }])))).statusCode).toBe(200)
    expect((await p.call(event(envelope('sendTransaction', [signed, {
      encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0,
    }])))).statusCode).toBe(200)
    expect(p.upstream).toHaveBeenCalledTimes(3)
  })
  it('supports Alchemy-backed SPR min-context reads and signed v1 simulation and submission', async () => {
    const p = packaged(vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      const result = request.method === 'getBlockHeight' ? 9
        : request.method === 'getMultipleAccounts' ? { context: { slot: 8 }, value: [null] }
          : request.method === 'getBalance' ? { context: { slot: 8 }, value: 1000 }
            : request.method === 'isBlockhashValid' ? { context: { slot: 8 }, value: true }
              : request.method === 'simulateTransaction' ? { context: { slot: 9 }, value: { err: null, fee: 5000 } }
                : '5'.repeat(64)
      return ok(request.id, result)
    }))
    const ui = browser(p)
    const context = { commitment: 'finalized', minContextSlot: 8 }
    expect(await ui.client.request('getMultipleAccounts', [[genesis], { ...context, encoding: 'base64' }])).toMatchObject({ context: { slot: 8 } })
    expect(await ui.client.request('getBalance', [genesis, context])).toMatchObject({ value: 1000 })
    expect(await ui.client.request('isBlockhashValid', ['7'.repeat(32), context])).toMatchObject({ value: true })
    expect(await ui.client.request('getBlockHeight', [context])).toBe(9)

    // One fully signed transaction with the v1 version prefix (0x81).
    const versionOne = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 1), Buffer.from([0x81, 1, 0, 0])]).toString('base64')
    expect(await ui.client.request('simulateTransaction', [versionOne, {
      commitment: 'finalized', encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false, minContextSlot: 8,
    }])).toMatchObject({ context: { slot: 9 }, value: { err: null, fee: 5000 } })
    expect(await ui.client.request('sendTransaction', [versionOne, {
      encoding: 'base64', skipPreflight: false, preflightCommitment: 'finalized', minContextSlot: 9, maxRetries: 0,
    }])).toBe('5'.repeat(64))
    expect(p.upstream).toHaveBeenCalledTimes(6)
    expect(ui.http).toHaveBeenCalledTimes(6)
  })
  it('fails closed on missing bindings, keys or secret access', async () => {
    for (const invalid of ['', 'arn:aws:secretsmanager:us-east-1:000000000000:secret:other/test-ABC123']) {
      const p = packaged(undefined, { JUPITER_TRADE_RPC_SECRET_ARN: invalid })
      expect((await p.call(event(envelope('getGenesisHash')))).statusCode).toBe(503)
      expect(p.secret).not.toHaveBeenCalled()
    }
    const p = packaged()
    p.secret.mockResolvedValueOnce({ SecretString: JSON.stringify({ HELIUS_API_KEY: 'legacy-only-provider-key' }) }).mockRejectedValueOnce(Error(keys.ALCHEMY_API_KEY))
    for (let i = 0; i < 2; i++) expect((await p.call(event(envelope('getGenesisHash')))).body).toBe('{"error":"trade_rpc_unavailable"}')
    expect(p.logs).not.toHaveBeenCalled(); expect(p.upstream).not.toHaveBeenCalled()
  })
  it('uses Alchemy as the sole Solana trade RPC provider', async () => {
    const p = packaged(vi.fn(async (_url, init) => ok(JSON.parse(init.body).id, genesis)))
    p.secret.mockResolvedValueOnce({ SecretString: JSON.stringify({
      ALCHEMY_API_KEY: keys.ALCHEMY_API_KEY,
      HELIUS_API_KEY: 'fixture_helius_key_012345',
      SHYFT_API_KEY: 'fixture.shyft+key/012345',
      AGENT_GATEWAY_SOLANA_RPC_PRIMARY: 'https://rpc.example.invalid/?token=fixture',
      AGENT_GATEWAY_SOLANA_WS_PRIMARY: 'wss://rpc.example.invalid/?token=fixture',
    }) })
    expect(JSON.parse((await p.call(event(envelope('getGenesisHash')))).body).result).toBe(genesis)
    expect(p.upstream.mock.calls.map(([url]) => url)).toEqual([
      `https://solana-mainnet.g.alchemy.com/v2/${keys.ALCHEMY_API_KEY}`,
    ])
    expect(p.secret).toHaveBeenCalledOnce()
    expect(p.logs).not.toHaveBeenCalled()
  })
  it('does not fail over to a legacy provider when Alchemy is rate limited', async () => {
    const p = packaged()
    p.upstream.mockResolvedValueOnce(new Response('limited', { status: 429 }))
    const reply = await p.call(event(envelope('getGenesisHash')))
    expect(reply.statusCode).toBe(429)
    expect(p.upstream).toHaveBeenCalledOnce()
    expect(p.upstream.mock.calls[0][0]).toBe(`https://solana-mainnet.g.alchemy.com/v2/${keys.ALCHEMY_API_KEY}`)
    expect(p.logs).not.toHaveBeenCalled()
  })
  it.each([301, 400, 401, 403, 500, 503])('does not fail over for HTTP %d', async status => {
    const p = packaged(); p.upstream.mockResolvedValueOnce(new Response(keys.ALCHEMY_API_KEY, { status }))
    const reply = await p.call(event(envelope('getGenesisHash')))
    expect(reply.statusCode).toBe(502); expect(reply.body).not.toContain(keys.ALCHEMY_API_KEY); expect(p.upstream).toHaveBeenCalledTimes(1)
  })
  it('preserves a bank rejection and scrubs provider error details without retry', async () => {
    const p = packaged(), req = event(envelope('simulateTransaction', [fixture.order.transaction, simConfig]))
    for (const status of [200, 429]) {
      const body = { jsonrpc: '2.0', id: '1', result: { context: { slot: 7 }, value: { err: bankError, logs: ['Program failed: 0x1771'] } } }
      p.upstream.mockResolvedValueOnce(Response.json(body, { status }))
      expect(JSON.parse((await p.call(req)).body)).toEqual(body)
      p.upstream.mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: '1', error: { code: -32002, message: keys.ALCHEMY_API_KEY, data: { err: bankError } } }, { status }))
      expect(JSON.parse((await p.call(req)).body).error).toEqual({ code: -32002, message: 'Trade RPC request failed.' })
    }
    expect(p.upstream).toHaveBeenCalledTimes(4); expect(p.secret).toHaveBeenCalledTimes(1); expect(p.logs).not.toHaveBeenCalled()
  })
  it('rejects oversized, malformed, mismatched or credential-reflecting replies without retry', async () => {
    const p = packaged()
    for (const response of [new Response('bad'), ok('wrong', genesis), ok('1', keys.ALCHEMY_API_KEY), ok('1', 'x'.repeat(524288))]) {
      p.upstream.mockResolvedValueOnce(response)
      expect((await p.call(event(envelope('getGenesisHash')))).statusCode).toBe(502)
    }
    expect(p.upstream).toHaveBeenCalledTimes(4); expect(p.logs).not.toHaveBeenCalled()
  })
  it('surfaces an Alchemy provider failure without trying alternate RPC vendors', async () => {
    const p = packaged(); p.upstream.mockRejectedValueOnce(Error('provider unavailable'))
    const ui = browser(p)
    await expect(ui.client.connection().getGenesisHash()).rejects.toThrow()
    expect(ui.http).toHaveBeenCalledTimes(1); expect(p.upstream).toHaveBeenCalledTimes(1)
  })
  it('uses only the public endpoint for guests and disabled builds, without bearer or wallet authorization', async () => {
    const fetch = vi.fn(async (_url, init) => ok(JSON.parse(init.body).id, genesis))
    vi.stubGlobal('fetch', fetch)
    const getToken = vi.fn()
    for (const rpc of [createJupiterTradeRpc(undefined, config), createJupiterTradeRpc(getToken, { ...config, jupiterTradeRpc: false })]) {
      expect(await rpc.connection().getGenesisHash()).toBe(genesis)
      await expect(rpc.balances.sendTransaction('fixture').send()).rejects.toThrow(/reads and unsigned simulation/)
    }
    expect(getToken).not.toHaveBeenCalled(); expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetch.mock.calls) { expect(url).toBe(solanaMainnetRpcUrl); expect(init.headers.has('Authorization')).toBe(false) }
  })
  it('checks existing extension host access before asking for a token', async () => {
    vi.stubGlobal('location', { protocol: 'chrome-extension:' })
    const contains = vi.fn(async () => false), request = vi.fn(), token = vi.fn(), fetch = vi.fn()
    vi.stubGlobal('chrome', { permissions: { contains, request } }); vi.stubGlobal('fetch', fetch)
    await expect(createJupiterTradeRpc(token, config).connection().getGenesisHash()).rejects.toThrow('Allow the extension to connect to your wallet')
    expect(contains).toHaveBeenCalledWith({ origins: [`${BILLING_API_ORIGIN}/*`] }); expect(request).not.toHaveBeenCalled()
    expect(token).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled()
  })
  it('pins origin and bounds token acquisition, including cancellation before transport', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    const getToken = vi.fn(async () => { throw Error('sensitive SDK data') })
    await expect(createJupiterTradeRpc(getToken, { ...config, origin: 'https://wrong.example' }).connection().getGenesisHash()).rejects.toThrow('Trading is temporarily unavailable in this release')
    expect(getToken).not.toHaveBeenCalled()
    await expect(createJupiterTradeRpc(getToken, config).connection().getGenesisHash()).rejects.toThrow('Sign in again to continue with this trade')
    await expect(createJupiterTradeRpc(async () => undefined, config).connection().getGenesisHash()).rejects.toThrow('Sign in again to continue with this trade')
    let started; const waiting = new Promise(r => { started = r })
    const pending = () => { started(); return new Promise(() => {}) }
    const control = new AbortController(), call = createJupiterTradeRpc(pending, config).connection(control.signal).getGenesisHash()
    await waiting; control.abort(); await expect(call).rejects.toThrow(); expect(fetch).not.toHaveBeenCalled()
  })
  it('accepts SDK blockhash, finalized history, mint and balance requests through the actual gateway', async () => {
    const results = {
      getGenesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
      getBlockHeight: 7, isBlockhashValid: { context: { slot: 8 }, value: true },
      getSignatureStatuses: { context: { slot: 8 }, value: [null] }, getTransaction: null,
      getAccountInfo: { context: { slot: 8 }, value: null }, getMultipleAccounts: { context: { slot: 8 }, value: [null] },
      getMinimumBalanceForRentExemption: 100,
    }
    const p = packaged(vi.fn(async (_url, init) => {
      const r = JSON.parse(init.body)
      if (r.method === 'getTransaction') expect(r.params[1].commitment).toBe('finalized')
      const parsedMint = r.method === 'getAccountInfo' && r.params[1]?.encoding === 'jsonParsed'
        ? { context: { slot: 9 }, value: { executable: false,
            owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            lamports: 1, rentEpoch: 0,
            data: { program: 'spl-token', parsed: { type: 'mint', info: { isInitialized: true, decimals: 6, supply: '10' } }, space: 82 } } }
        : results[r.method]
      return ok(r.id, parsedMint)
    }))
    const { client } = browser(p), connection = client.connection(), signature = '1'.repeat(64)
    const blockhash = decodeJupiterTransaction(fixture.order.transaction).message.recentBlockhash
    expect(await client.request('getGenesisHash', [])).toBe(results.getGenesisHash)
    expect(await connection.getBlockHeight('confirmed')).toBe(7n)
    expect((await connection.isBlockhashValid(blockhash, { commitment: 'confirmed' })).value).toBe(true)
    expect((await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value).toEqual([null])
    expect(await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })).toBeNull()
    expect(await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 1 })).toBeNull()
    expect(await connection.getAccountInfo(new PublicKey(fixture.order.outputMint), 'confirmed')).toBeNull()
    const parsed = await connection.getParsedAccountInfo(new PublicKey(fixture.order.outputMint), 'finalized')
    expect(parsed.value?.data).toMatchObject({ program: 'spl-token', parsed: { type: 'mint', info: { decimals: 6 } } })
    expect((await client.balances.getMultipleAccounts([address(fixture.order.taker)], { commitment: 'confirmed', encoding: 'base64' }).send()).value).toEqual([null])
    expect(await client.balances.getMinimumBalanceForRentExemption(170n, { commitment: 'confirmed' }).send()).toBe(100n)
    expect(p.upstream).toHaveBeenCalledTimes(10)
  })
  it('preserves raw u64 values across the packaged gateway and Solana Kit', async () => {
    const p = packaged(vi.fn(async (_u, init) => new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(JSON.parse(init.body).id)},"result":{"context":{"slot":1},"value":18446744073709551615}}`, { headers: { 'content-type': 'application/json' } })))
    const ui = browser(p)
    const result = await ui.client.balances.getBalance(address(fixture.order.taker), { commitment: 'confirmed' }).send()
    expect(result.value).toBe(18446744073709551615n); expect(ui.getToken).toHaveBeenCalledWith({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
  })
  it('replays the four-table order through the real inspector, SDK and Alchemy-backed Lambda', async () => {
    const { order, simulation, lookupTables } = fixture
    const upstream = vi.fn(async (url, init) => {
      const { id, method, params } = JSON.parse(init.body)
      if (method === 'getAccountInfo') {
        if (params[0] === order.inputMint || params[0] === order.outputMint) {
          const mint = Buffer.alloc(82)
          mint.writeBigUInt64LE(10n, 36)
          mint[44] = 6
          mint[45] = 1
          return ok(id, { context: { slot: 1 }, value: { executable: false,
            owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            lamports: 1, rentEpoch: 0, space: mint.length, data: [mint.toString('base64'), 'base64'] } })
        }
        const table = lookupTables.find(t => t.key === params[0]); expect(table).toBeDefined()
        const bytes = Buffer.alloc(56 + table.entries * 32); bytes.writeUInt32LE(1); bytes.writeBigUInt64LE((1n << 64n) - 1n, 4)
        for (const [index, key] of Object.entries(table.addresses)) bytes.set(new PublicKey(key).toBytes(), 56 + 32 * Number(index))
        return ok(id, { context: { slot: 1 }, value: { executable: false, owner: AddressLookupTableProgram.programId.toBase58(), lamports: 1, rentEpoch: 0, space: bytes.length, data: [bytes.toString('base64'), 'base64'] } })
      }
      if (method === 'getMinimumBalanceForRentExemption') return ok(id, 2039280)
      expect(method).toBe('simulateTransaction'); expect(params[0]).toBe(order.transaction)
      const amounts = k => simulation[k].map(Number)
      return ok(id, { context: { slot: fixture.publicRead.simulationSlot }, value: { ...simulation, logs: [], fee: Number(simulation.fee), preBalances: amounts('preBalances'), postBalances: amounts('postBalances') } })
    })
    const p = packaged(upstream), ui = browser(p)
    const intent = readJupiterIntent(order, { payer: order.taker, inputMint: order.inputMint, outputMint: order.outputMint, inputAmount: BigInt(order.inAmount), slippageBps: order.slippageBps }, Date.now())
    const result = await inspectJupiterSwap({ connection: ui.client.connection(), transaction: decodeJupiterTransaction(order.transaction), intent })
    expect(result.messageHash).toMatch(/^[a-f0-9]{64}$/); expect(result.maxNetworkFee).toBe(BigInt(simulation.fee))
    const calls = upstream.mock.calls.map(([, i]) => JSON.parse(i.body).method)
    expect(calls.filter(m => m === 'getAccountInfo')).toHaveLength(5); expect(calls.filter(m => m === 'simulateTransaction')).toHaveLength(1)
    expect(p.secret).toHaveBeenCalledTimes(1); expect(p.logs).not.toHaveBeenCalled()
  })
})
