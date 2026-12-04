import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const nodeRequire = createRequire(import.meta.url)
const issuer = 'https://wallet-auth.example/'
const audience = 'https://wallet.example/api'
const clientId = 'wallet-client'
const secretArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/lifi-ABC123'
const apiKey = 'fixture_lifi_key_0123456789'
const heliusArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:pdao/wallet/helius-spr-ABC123'
const heliusKey = 'fixture_helius_key_0123456789'
const rpcArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/solana-mainnet-rpc-ABC123'
const router = `0x${'9'.repeat(40)}`
const sourceToken = '0x0000000000000000000000000000000000000000'
const destinationToken = `0x${'2'.repeat(40)}`
const fromAddress = `0x${'3'.repeat(40)}`
const toAddress = `0x${'4'.repeat(40)}`
const txHash = `0x${'a'.repeat(64)}`
const amount = '1000000000000000000'
const human = {
  iss: issuer,
  aud: audience,
  sub: 'auth0|human',
  azp: clientId,
  exp: Math.floor(Date.now() / 1000) + 600,
}
const event = (method, path, body, claims = human) => ({
  rawPath: path,
  requestContext: {
    http: { method },
    authorizer: { jwt: { claims } },
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const chains = {
  chains: [
    { id: 1, chainType: 'EVM', mainnet: true, name: 'Ethereum', diamondAddress: router,
      nativeToken: { chainId: 1, address: sourceToken, decimals: 18, name: 'Ether', symbol: 'ETH' } },
    { id: 8453, chainType: 'EVM', mainnet: true, name: 'Base', diamondAddress: router,
      nativeToken: { chainId: 8453, address: destinationToken, decimals: 18, name: 'Ether', symbol: 'ETH' } },
    { id: 42161, chainType: 'EVM', mainnet: true, name: 'Arbitrum One', diamondAddress: router,
      nativeToken: { chainId: 42161, address: destinationToken, decimals: 18, name: 'Ether', symbol: 'ETH' } },
    { id: 4663, chainType: 'EVM', mainnet: true, name: 'Robinhood Chain', diamondAddress: router,
      nativeToken: { chainId: 4663, address: destinationToken, decimals: 18, name: 'Ether', symbol: 'ETH' } },
    { id: 5042, chainType: 'EVM', mainnet: true, name: 'Arc', diamondAddress: router,
      nativeToken: { chainId: 5042, address: '0x3600000000000000000000000000000000000000',
        decimals: 6, name: 'USD Coin', symbol: 'USDC' } },
  ],
}
const quoteResponse = (feeCost = {}) => ({
  action: {
    fromChainId: 1,
    toChainId: 8453,
    fromToken: { chainId: 1, address: sourceToken },
    toToken: { chainId: 8453, address: destinationToken },
    fromAddress,
    toAddress,
    fromAmount: amount,
  },
  estimate: {
    fromAmount: amount,
    toAmount: '1000',
    toAmountMin: '990',
    approvalAddress: router,
    feeCosts: [{
      name: 'LIFI Fixed Fee',
      amount: '5000000000000000',
      token: { chainId: 1, address: sourceToken },
      percentage: '0.005',
      included: true,
      feeSplit: {
        lifiFee: '2500000000000000',
        integratorFee: '2500000000000000',
        recipients: [
          { name: 'lifi', type: 'FIXED', fee: '2500000000000000' },
          { name: 'pdao-wallet', type: 'FIXED', fee: '2500000000000000' },
        ],
      },
      ...feeCost,
    }],
  },
  transactionRequest: {
    chainId: 1,
    from: fromAddress,
    to: router,
    data: '0x1234',
    value: `0x${BigInt(amount).toString(16)}`,
  },
})

function packaged(upstream, env = {}, rpcSecret = { ALCHEMY_API_KEY: 'fixture_alchemy_key_0123456789' }) {
  const secret = vi.fn(async ({ SecretId }) => ({
    SecretString: JSON.stringify(SecretId === heliusArn ? { HELIUS_API_KEY: heliusKey } :
      SecretId === rpcArn ? rpcSecret : { LIFI_API_KEY: apiKey }),
  }))
  const logs = vi.fn()
  const exports = {}
  class Command { constructor(input) { this.input = input } }
  class SecretsManagerClient {
    send(command) { return secret(command.input) }
  }
  const source = bundleWalletBackend(`${root}/backend/wallet/handler.cjs`)
  runInNewContext(source, {
    exports,
    Buffer,
    URL,
    URLSearchParams,
    AbortSignal,
    fetch: upstream,
    console: { info: logs, error: logs, warn: logs },
    process: {
      env: {
        AUTH_ISSUER: issuer,
        AUTH_AUDIENCE: audience,
        BILLING_HUMAN_CLIENT_IDS: clientId,
        LIFI_API_SECRET_ARN: secretArn,
        HELIUS_SPR_SECRET_ARN: heliusArn,
        JUPITER_TRADE_RPC_SECRET_ARN: rpcArn,
        ...env,
      },
    },
    require(name) {
      if (name === '@aws-sdk/client-secrets-manager')
        return { SecretsManagerClient, GetSecretValueCommand: Command }
      if (name === '@aws-sdk/client-dynamodb')
        return { DynamoDBClient: class {} }
      if (name === 'node:crypto') return nodeRequire(name)
      throw Error(`Unexpected dependency ${name}`)
    },
  }, { filename: 'wallet-api.cjs' })
  return { call: exports.handler, secret, logs }
}

function quoteUpstream(quote = quoteResponse()) {
  return vi.fn(async (url, init = {}) => {
    const parsed = new URL(url)
    if (parsed.pathname === '/v1/chains') return Response.json(chains)
    if (parsed.pathname === '/v1/token') {
      const chainId = Number(parsed.searchParams.get('chain'))
      const address = parsed.searchParams.get('token')
      return Response.json({
        chainId,
        address,
        decimals: 18,
        name: chainId === 1 ? 'Ether' : 'USD Coin',
        symbol: chainId === 1 ? 'ETH' : 'USDC',
        verificationStatus: 'verified',
      })
    }
    if (parsed.pathname === '/v1/quote') {
      expect(init.headers['x-lifi-api-key']).toBe(apiKey)
      expect(parsed.searchParams.get('integrator')).toBe('pdao-wallet')
      expect(parsed.searchParams.get('fee')).toBe('0.0025')
      return Response.json(quote)
    }
    throw Error(`Unexpected upstream path ${parsed.pathname}`)
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('Wallet EVM market and LI.FI backend', () => {
  it('keeps the EVM market and route network list aligned across all five supported mainnets', async () => {
    const p = packaged(quoteUpstream())
    const result = await p.call(event('GET', '/v1/market/networks'))
    expect(result.statusCode).toBe(200)
    expect(JSON.parse(result.body).networks).toEqual(expect.arrayContaining([
      { chainId: 1, name: 'Ethereum', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'lifi' },
      { chainId: 8453, name: 'Base', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'lifi' },
      { chainId: 42161, name: 'Arbitrum One', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'lifi' },
      { chainId: 4663, name: 'Robinhood Chain', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'lifi' },
      { chainId: 5042, name: 'Arc', nativeSymbol: 'USDC', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'lifi' },
    ]))
  })

  it('accepts the shared Shyft and Alchemy secret without exposing either key in EVM balance responses', async () => {
    const alchemyKey = 'fixture_alchemy_key_0123456789'
    const shyftKey = 'fixture.shyft+key/012345'
    const heliusKey = 'fixture_helius_key_012345'
    const quicknode = 'https://fixture.solana-mainnet.quiknode.pro/fixture_key_0123456789/'
    const quicknodeWs = 'wss://fixture.solana-mainnet.quiknode.pro/fixture_key_0123456789/'
    const requests = []
    const upstream = vi.fn(async (url, init) => {
      requests.push({ url, request: JSON.parse(init.body) })
      const { id, method } = JSON.parse(init.body)
      const result = method === 'eth_getBalance' ? '0x1234'
        : method === 'eth_blockNumber' ? '0x2a'
          : method === 'alchemy_getTokenBalances' ? { tokenBalances: [] }
            : null
      return Response.json({ jsonrpc: '2.0', id, result })
    })
    const p = packaged(upstream, {}, {
      ALCHEMY_API_KEY: alchemyKey,
      SHYFT_API_KEY: shyftKey,
      HELIUS_API_KEY: heliusKey,
      AGENT_GATEWAY_SOLANA_RPC_PRIMARY: quicknode,
      AGENT_GATEWAY_SOLANA_WS_PRIMARY: quicknodeWs,
    })
    const result = await p.call(event('POST', '/v1/market/assets', {
      chainId: 1, address: fromAddress,
    }))

    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      chainId: 1,
      address: fromAddress,
      provider: 'alchemy',
      blockNumber: '0x2a',
      native: { symbol: 'ETH', balanceRaw: '4660', balance: '0.00000000000000466' },
      tokens: [],
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: rpcArn })
    expect(requests).toHaveLength(3)
    expect(requests.every(({ url }) => url.includes(alchemyKey) && !url.includes(shyftKey))).toBe(true)
    expect(result.body).not.toContain(alchemyKey)
    expect(result.body).not.toContain(shyftKey)
    expect(result.body).not.toContain(heliusKey)
    expect(result.body).not.toContain(quicknode)
    expect(result.body).not.toContain(quicknodeWs)
    expect(p.logs).not.toHaveBeenCalled()
  })

  it('authenticates the wallet before reading the provider key or making network calls', async () => {
    const upstream = quoteUpstream()
    const p = packaged(upstream)
    const request = event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1, toChainId: 8453, fromToken: sourceToken, toToken: destinationToken,
      fromAddress, toAddress, fromAmount: amount, slippage: 0.01,
    })
    for (const claims of [null, { ...human, aud: 'other' }, { ...human, azp: 'foreign' },
      { ...human, gty: 'client-credentials' }]) {
      const result = await p.call(event('POST', '/v1/trade/lifi/quote', JSON.parse(request.body), claims))
      expect(result.statusCode).toBe(401)
    }
    expect(p.secret).not.toHaveBeenCalled()
    expect(upstream).not.toHaveBeenCalled()
    expect(p.logs).toHaveBeenCalledTimes(4)
    expect(p.logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'auth', reason: 'auth_claims_missing' },
      { type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'auth', reason: 'auth_audience_rejected_string' },
      { type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'auth', reason: 'auth_client_rejected' },
      { type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'auth', reason: 'auth_machine_principal_rejected' },
    ])
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(fromAddress)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(audience)
  })

  it('requests PDAO’s configured 25 bps integrator share and returns LI.FI’s fee split for wallet review', async () => {
    const upstream = quoteUpstream()
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1,
      toChainId: 8453,
      fromToken: sourceToken,
      toToken: destinationToken,
      fromAddress,
      toAddress,
      fromAmount: amount,
      slippage: 0.01,
    }))
    expect(result.statusCode).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'lifi',
      preparedForUserSigning: true,
      simulationRequired: true,
      quote: { estimate: { feeCosts: [{
        name: 'LIFI Fixed Fee',
        percentage: '0.005',
        feeSplit: { integratorFee: '2500000000000000' },
      }] } },
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: secretArn })
    expect(upstream).toHaveBeenCalledTimes(4)
    expect(p.logs).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'wrong percentage', value: { percentage: '0.001' } },
    { name: 'fee not included', value: { included: false } },
    { name: 'fee token mismatch', value: { token: { chainId: 8453, address: destinationToken } } },
    { name: 'zero fee', value: { amount: '0' } },
    { name: 'missing verified recipient split', value: {
      amount: '2500000000000000', percentage: '0.0025', feeSplit: undefined,
    } },
  ])('rejects a LI.FI quote with $name', async ({ value }) => {
    const p = packaged(quoteUpstream(quoteResponse(value)))
    const result = await p.call(event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1, toChainId: 8453, fromToken: sourceToken, toToken: destinationToken,
      fromAddress, toAddress, fromAmount: amount, slippage: 0.01,
    }))
    expect(result.statusCode).toBe(502)
    expect(JSON.parse(result.body)).toEqual({ error: 'lifi_quote_validation_failed' })
  })

  it('validates LI.FI status hashes as 32-byte transaction hashes', async () => {
    const upstream = vi.fn(async url => {
      const parsed = new URL(url)
      if (parsed.pathname === '/v1/chains') return Response.json(chains)
      if (parsed.pathname === '/v1/status')
        return Response.json({ status: 'DONE', sending: { txHash, chainId: 1 }, receiving: { chainId: 8453 } })
      throw Error(`Unexpected upstream path ${parsed.pathname}`)
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/trade/lifi/status', {
      txHash, fromChainId: 1, toChainId: 8453,
    }))
    expect(result.statusCode).toBe(200)
    expect(JSON.parse(result.body).txHash).toBe(txHash)
  })

  it('uses authenticated Helius DAS fungible inventory with exact integer balances and safe metadata', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const requests = []
    const upstream = vi.fn(async (url, init) => {
      const request = JSON.parse(init.body)
      requests.push({ url, request })
      const response = {
        jsonrpc: '2.0', id: request.id, result: {
          page: 1, limit: 1000, total: 1, last_indexed_slot: 320000000,
          items: [{
            id: mint, interface: 'FungibleToken',
            content: {
              metadata: { name: 'USD Coin', symbol: 'USDC' },
              files: [{
                uri: 'https://assets.example/usdc-file.png',
                cdn_uri: 'https://cdn.helius-rpc.com/cdn-cgi/image//https://assets.example/usdc-file.png',
              }],
            },
            token_info: {
              balance: 'exact-large-integer-fixture', decimals: 6,
              token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            },
          }],
        },
      }
      return new Response(JSON.stringify(response).replace('"exact-large-integer-fixture"', '9007199254740993'), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const p = packaged(upstream)
    let serializedAudience = JSON.stringify([audience, `${issuer.slice(0, -1)}/userinfo`])
    for (let layer = 0; layer < 10; layer++) serializedAudience = JSON.stringify(serializedAudience)
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }, {
      ...human, aud: serializedAudience,
    }))
    expect(p.secret.mock.calls).toEqual([[{ SecretId: heliusArn }]])
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(requests).toEqual([{
      url: `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`,
      request: {
        jsonrpc: '2.0', id: expect.any(Number), method: 'getAssetsByOwner',
        params: {
          ownerAddress: owner, page: 1, limit: 1000,
          options: { showFungible: true, showGrandTotal: true, showZeroBalance: false },
        },
      },
    }])
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      network: 'solana-mainnet', address: owner, provider: 'helius-das',
      assets: [{
        mint, owner, balanceRaw: '9007199254740993', decimals: 6, source: 'SPL Token',
        name: 'USD Coin', symbol: 'USDC',
        imageUrl: 'https://cdn.helius-rpc.com/cdn-cgi/image//https://assets.example/usdc-file.png',
      }],
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: heliusArn })
    expect(result.body).not.toContain(heliusKey)
    expect(p.logs).not.toHaveBeenCalled()
  })

  it('records a safe diagnostic for invalid Solana inventory requests without logging submitted values', async () => {
    const p = packaged(quoteUpstream())
    const invalidAddress = 'invalid-public-address'
    const result = await p.call(event('POST', '/v1/market/assets', {
      network: 'solana', address: invalidAddress, extra: heliusKey,
    }))
    expect(result.statusCode).toBe(400)
    expect(p.logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{
      type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'request', reason: 'invalid_solana_assets_request',
    }])
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(invalidAddress)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(heliusKey)
  })

  it('classifies Helius rate limiting without logging the wallet or API key', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const upstream = vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({
        jsonrpc: '2.0', id: request.id,
        error: { code: -32005, message: `rate limited ${owner}` },
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }))
    expect(result.statusCode).toBe(429)
    expect(p.logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{
      type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'helius_das', reason: 'provider_throttled',
    }])
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(owner)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(heliusKey)
  })

  it('ignores known non-fungible DAS assets without marking fungible inventory incomplete', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const upstream = vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({
        jsonrpc: '2.0', id: request.id, result: {
          page: 1, limit: 1000, total: 3,
          items: [
            { id: 'nft-v1-fixture', interface: 'V1_NFT', content: { metadata: { name: 'Collectible' } } },
            { id: 'mpl-core-fixture', interface: 'MplCoreAsset' },
            {
              id: mint, interface: 'FungibleToken',
              content: { metadata: { name: 'USD Coin', symbol: 'USDC' } },
              token_info: {
                balance: 1250000, decimals: 6,
                token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
              },
            },
          ],
        },
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      network: 'solana-mainnet', address: owner, provider: 'helius-das',
      assets: [{
        mint, owner, balanceRaw: '1250000', decimals: 6, source: 'SPL Token',
        name: 'USD Coin', symbol: 'USDC',
      }],
    })
    expect(JSON.parse(result.body)).not.toHaveProperty('partial')
  })

  it('returns a complete empty fungible inventory when the owner only has NFTs', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const upstream = vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({
        jsonrpc: '2.0', id: request.id, result: {
          page: 1, limit: 1000, total: 1,
          items: [{ id: 'nft-v1-fixture', interface: 'V1_NFT' }],
        },
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({ address: owner, assets: [], total: 1 })
    expect(JSON.parse(result.body)).not.toHaveProperty('partial')
  })

  it('paginates Helius DAS token inventory independently of native SOL reads', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const requests = []
    const upstream = vi.fn(async (url, init) => {
      const parsed = new URL(url)
      const request = JSON.parse(init.body)
      requests.push({ host: parsed.hostname, method: request.method, params: request.params })
      if (parsed.hostname === 'mainnet.helius-rpc.com') {
        const page = request.params.page
        return Response.json({
          jsonrpc: '2.0', id: request.id, result: {
            page, limit: 1, total: 2,
            items: [{
              id: mint, interface: 'FungibleToken',
              token_info: {
                balance: String(page), decimals: 6,
                token_program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
              },
            }],
          },
        })
      }
      throw Error(`Unexpected upstream ${parsed.hostname}`)
    })
    const p = packaged(upstream)
    const first = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner, page: 1 }))
    expect(first.statusCode, first.body).toBe(200)
    expect(JSON.parse(first.body).nextPage).toBe(2)
    const second = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner, page: 2 }))
    expect(second.statusCode, second.body).toBe(200)
    expect(JSON.parse(second.body).nextPage).toBeUndefined()
    expect(requests.map(call => call.params.page)).toEqual([1, 2])
    expect(requests.every(call => call.method === 'getAssetsByOwner')).toBe(true)
    expect(p.secret).toHaveBeenCalledTimes(1)
  })

  it('keeps accepting the legacy top-level Helius DAS items envelope', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const upstream = vi.fn(async (_url, init) => {
      const request = JSON.parse(init.body)
      return Response.json({
        jsonrpc: '2.0', id: request.id, result: {
          page: 1, limit: 1000, total: 0, items: [],
        },
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      network: 'solana-mainnet', address: owner, assets: [], page: 1, total: 0,
    })
    expect(JSON.parse(result.body)).not.toHaveProperty('lastIndexedSlot')
  })

  it('rejects unauthenticated Helius inventory before loading its secret', async () => {
    const upstream = vi.fn()
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/assets', {
      network: 'solana', address: 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX',
    }, null))
    expect(result.statusCode).toBe(401)
    expect(p.secret).not.toHaveBeenCalled()
    expect(upstream).not.toHaveBeenCalled()
  })
})
