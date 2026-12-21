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
const alchemyKeyFixture = 'fixture_alchemy_key_0123456789'
const rpcArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/solana-mainnet-rpc-ABC123'
const jupiterArn = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:privatedao/wallet/jupiter-api-ABC123'
const jupiterKey = 'jup_fixture_key_0123456789'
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

function packaged(upstream, env = {}, rpcSecret = { ALCHEMY_API_KEY: alchemyKeyFixture }) {
  const secret = vi.fn(async ({ SecretId }) => ({
    SecretString: JSON.stringify(SecretId === rpcArn ? rpcSecret
      : SecretId === jupiterArn ? { JUP_API: jupiterKey } : { LIFI_API_KEY: apiKey }),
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

function alchemyAssetsUpstream() {
  return vi.fn(async (_url, init) => {
    const request = JSON.parse(init.body)
    const result = {
      eth_getBalance: '0x00',
      alchemy_getTokenBalances: { address: fromAddress, tokenBalances: [] },
      eth_blockNumber: '0x1',
    }[request.method]
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('Wallet EVM market and LI.FI backend', () => {
  it('keeps the EVM market and route network list aligned across all five supported mainnets', async () => {
    const p = packaged(quoteUpstream())
    const result = await p.call(event('GET', '/v1/market/networks'))
    expect(result.statusCode).toBe(200)
    expect(JSON.parse(result.body).networks).toEqual(expect.arrayContaining([
      { chainId: 1, name: 'Ethereum', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'alchemy', marketDataFallback: 'lifi' },
      { chainId: 8453, name: 'Base', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'alchemy', marketDataFallback: 'lifi' },
      { chainId: 42161, name: 'Arbitrum One', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'alchemy', marketDataFallback: 'lifi' },
      { chainId: 4663, name: 'Robinhood Chain', nativeSymbol: 'ETH', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'alchemy', marketDataFallback: 'lifi' },
      { chainId: 5042, name: 'Arc', nativeSymbol: 'USDC', alchemyIndexedBalances: true, alchemyIndexedTransfers: true, lifiRoutes: true, marketData: 'alchemy', marketDataFallback: 'lifi' },
    ]))
  })

  it('accepts the documented shared RPC secret while using Alchemy only', async () => {
    const upstream = alchemyAssetsUpstream()
    const p = packaged(upstream, {}, {
      ALCHEMY_API_KEY: 'fixture_alchemy_key_0123456789',
      HELIUS_API_KEY: 'fixture_helius_key_012345',
      SHYFT_API_KEY: 'fixture.shyft+key/012345',
      AGENT_GATEWAY_SOLANA_RPC_PRIMARY: 'https://rpc.example.invalid/?token=fixture',
      AGENT_GATEWAY_SOLANA_WS_PRIMARY: 'wss://rpc.example.invalid/?token=fixture',
    })
    const result = await p.call(event('POST', '/v1/market/assets', { chainId: 1, address: fromAddress }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'alchemy',
      chainId: 1,
      address: fromAddress,
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: rpcArn })
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([
      `https://eth-mainnet.g.alchemy.com/v2/fixture_alchemy_key_0123456789`,
      `https://eth-mainnet.g.alchemy.com/v2/fixture_alchemy_key_0123456789`,
      `https://eth-mainnet.g.alchemy.com/v2/fixture_alchemy_key_0123456789`,
    ])
    expect(result.body).not.toContain('fixture_')
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain('fixture_')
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

  it('uses Alchemy Prices API first and falls back to LI.FI only for missing display prices', async () => {
    const fallbackToken = `0x${'5'.repeat(40)}`
    const upstream = vi.fn(async (url, init = {}) => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/tokens/by-address')) {
        expect(parsed.origin).toBe('https://api.g.alchemy.com')
        expect(parsed.pathname).toBe(`/prices/v1/${alchemyKeyFixture}/tokens/by-address`)
        expect(JSON.parse(init.body)).toEqual({
          addresses: [
            { network: 'eth-mainnet', address: destinationToken },
            { network: 'eth-mainnet', address: fallbackToken },
          ],
          currency: 'USD',
        })
        return Response.json({ data: [{
          network: 'eth-mainnet', address: destinationToken,
          prices: [{ currency: 'usd', value: '1.25', lastUpdatedAt: new Date().toISOString() }],
        }] })
      }
      expect(parsed.origin).toBe('https://li.quest')
      expect(parsed.pathname).toBe('/v1/token')
      expect(parsed.searchParams.get('token')).toBe(fallbackToken)
      return Response.json({
        chainId: 1, address: fallbackToken, decimals: 18,
        name: 'Fallback Asset', symbol: 'FALL', priceUSD: '0.75', verificationStatus: 'verified',
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/prices', {
      chainId: 1, tokens: [destinationToken, fallbackToken],
    }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      chainId: 1, provider: 'mixed',
      prices: [
        { address: destinationToken, priceUsd: '1.25', provider: 'alchemy' },
        { address: fallbackToken, priceUsd: '0.75', provider: 'lifi', verificationStatus: 'verified' },
      ],
      missingTokens: [],
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: rpcArn })
    expect(result.body).not.toContain(alchemyKeyFixture)
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it('serves allowlisted top-asset observations from Alchemy only after JWT authorization', async () => {
    const upstream = vi.fn(async (url, init) => {
      const parsed = new URL(url)
      expect(parsed.origin).toBe('https://api.g.alchemy.com')
      expect(parsed.pathname).toBe(`/prices/v1/${alchemyKeyFixture}/tokens/by-symbol`)
      expect(init.method).toBe('GET')
      expect(parsed.searchParams.get('symbols')).toBe('SOL,USDC')
      expect(parsed.searchParams.get('currency')).toBe('USD')
      expect(init.body).toBeUndefined()
      return Response.json({ data: [
        { symbol: 'SOL', prices: [{ currency: 'usd', value: '101.25', lastUpdatedAt: new Date().toISOString() }] },
        { symbol: 'USDC', prices: [{ currency: 'USD', value: '0.9998', lastUpdatedAt: new Date().toISOString() }] },
      ] })
    })
    const p = packaged(upstream)
    const unauthenticated = await p.call({ rawPath: '/v1/market/top-prices',
      requestContext: { http: { method: 'POST' } }, body: JSON.stringify({ symbols: ['SOL'] }) })
    expect(unauthenticated.statusCode).toBe(401)
    expect(upstream).not.toHaveBeenCalled()
    expect(p.secret).not.toHaveBeenCalled()

    for (const symbols of [[], ['SOL', 'SOL'], ['BTC', 'FAKE'], Array(8).fill('BTC')]) {
      const invalid = await p.call(event('POST', '/v1/market/top-prices', { symbols }))
      expect(invalid.statusCode).toBe(400)
    }
    expect(upstream).not.toHaveBeenCalled()

    const result = await p.call(event('POST', '/v1/market/top-prices', { symbols: ['SOL', 'USDC'] }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'alchemy', missingSymbols: [],
      prices: [
        { symbol: 'SOL', priceUsd: '101.25', provider: 'alchemy' },
        { symbol: 'USDC', priceUsd: '0.9998', provider: 'alchemy' },
      ],
    })
    expect(result.body).not.toContain(alchemyKeyFixture)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(alchemyKeyFixture)
    expect(upstream).toHaveBeenCalledOnce()
  })

  it('uses Alchemy Prices API for case-sensitive Solana mint prices without treating mint addresses as EVM addresses', async () => {
    const secondMint = 'So11111111111111111111111111111111111111112'
    const upstream = vi.fn(async (url, init) => {
      const parsed = new URL(url)
      expect(parsed.origin).toBe('https://api.g.alchemy.com')
      expect(parsed.pathname).toBe(`/prices/v1/${alchemyKeyFixture}/tokens/by-address`)
      expect(JSON.parse(init.body)).toEqual({
        addresses: [
          { network: 'solana-mainnet', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
          { network: 'solana-mainnet', address: secondMint },
        ],
        currency: 'USD',
      })
      return Response.json({ data: [{
        network: 'solana-mainnet', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        prices: [{ currency: 'usd', value: '0.9999', lastUpdatedAt: new Date().toISOString() }],
      }] })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/prices', {
      network: 'solana-mainnet', tokens: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', secondMint],
    }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      network: 'solana-mainnet', provider: 'alchemy',
      prices: [{
        address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        priceUsd: '0.9999', provider: 'alchemy',
      }],
      missingTokens: [secondMint],
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: rpcArn })
    expect(upstream).toHaveBeenCalledOnce()
    expect(result.body).not.toContain(alchemyKeyFixture)
  })

  it('uses Alchemy’s Arc network key for the native USDC display price', async () => {
    const arcUsdc = '0x3600000000000000000000000000000000000000'
    const upstream = vi.fn(async (url, init) => {
      const parsed = new URL(url)
      expect(parsed.pathname).toBe(`/prices/v1/${alchemyKeyFixture}/tokens/by-address`)
      expect(JSON.parse(init.body)).toEqual({
        addresses: [{ network: 'arc-mainnet', address: arcUsdc }], currency: 'USD',
      })
      return Response.json({ data: [{
        network: 'arc-mainnet', address: arcUsdc,
        prices: [{ currency: 'usd', value: '0.9991', lastUpdatedAt: new Date().toISOString() }],
      }] })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/prices', {
      chainId: 5042, tokens: [arcUsdc],
    }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      chainId: 5042, provider: 'alchemy',
      prices: [{ address: arcUsdc, priceUsd: '0.9991', provider: 'alchemy' }],
      missingTokens: [],
    })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('falls back from Alchemy prices that are stale or missing their source timestamp', async () => {
    const upstream = vi.fn(async url => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/tokens/by-address')) {
        return Response.json({ data: [{
          network: 'eth-mainnet', address: destinationToken,
          prices: [{ currency: 'usd', value: '1.25', lastUpdatedAt: new Date(Date.now() - 6 * 60_000).toISOString() }],
        }] })
      }
      return Response.json({
        chainId: 1, address: destinationToken, decimals: 6,
        name: 'Fallback Asset', symbol: 'FALL', priceUSD: '1.1',
      })
    })
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/market/prices', {
      chainId: 1, tokens: [destinationToken],
    }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'lifi',
      prices: [{ address: destinationToken, priceUsd: '1.1', provider: 'lifi' }],
    })
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it.each([
    { name: 'wrong percentage', value: { percentage: '0.001' } },
    { name: 'fee not included', value: { included: false } },
    { name: 'fee token mismatch', value: { token: { chainId: 8453, address: destinationToken } } },
    { name: 'zero fee', value: { amount: '0' } },
    { name: 'missing verified recipient split', value: {
      amount: '2500000000000000', percentage: '0.0025', feeSplit: undefined,
    } },
    { name: 'LI.FI recipient amount differs from the declared share', value: { feeSplit: {
      lifiFee: '2500000000000000',
      integratorFee: '2500000000000000',
      recipients: [
        { name: 'lifi', type: 'FIXED', fee: '2499999999999999' },
        { name: 'pdao-wallet', type: 'FIXED', fee: '2500000000000000' },
      ],
    } } },
    { name: 'unexpected additional fee recipient', value: { feeSplit: {
      lifiFee: '2500000000000000',
      integratorFee: '2500000000000000',
      recipients: [
        { name: 'lifi', type: 'FIXED', fee: '2500000000000000' },
        { name: 'pdao-wallet', type: 'FIXED', fee: '2500000000000000' },
        { name: 'unknown-partner', type: 'FIXED', fee: '1' },
      ],
    } } },
  ])('rejects a LI.FI quote with $name', async ({ value }) => {
    const p = packaged(quoteUpstream(quoteResponse(value)))
    const result = await p.call(event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1, toChainId: 8453, fromToken: sourceToken, toToken: destinationToken,
      fromAddress, toAddress, fromAmount: amount, slippage: 0.01,
    }))
    expect(result.statusCode).toBe(502)
    expect(JSON.parse(result.body)).toEqual({ error: 'lifi_quote_validation_failed' })
  })

  const quoteAtAmount = (units, roundedFee) => {
    const row = quoteResponse()
    row.action.fromAmount = units
    row.estimate.fromAmount = units
    const fee = roundedFee ?? (BigInt(units) * 25n / 10_000n).toString()
    row.estimate.feeCosts[0] = {
      ...row.estimate.feeCosts[0],
      amount: (BigInt(fee) * 2n).toString(),
      percentage: '0.005',
      feeSplit: {
        integratorFee: fee, lifiFee: fee,
        recipients: [
          { name: 'lifi', type: 'FIXED', fee },
          { name: 'pdao-wallet', type: 'FIXED', fee },
        ],
      },
    }
    row.transactionRequest.value = `0x${BigInt(units).toString(16)}`
    return row
  }

  async function requestBoundaryQuote(row) {
    const p = packaged(quoteUpstream(row))
    return p.call(event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1, toChainId: 8453, fromToken: sourceToken, toToken: destinationToken,
      fromAddress, toAddress, fromAmount: row.action.fromAmount, slippage: 0.01,
    }))
  }

  it('accepts the verified PDAO/LIFI split alongside a separate route-provider fee', async () => {
    const row = quoteResponse()
    row.estimate.feeCosts.push({
      name: 'LayerSwap fee',
      amount: '393000000000000',
      token: { chainId: 1, address: sourceToken },
      percentage: '0.0004',
      included: true,
    })
    const result = await requestBoundaryQuote(row)
    expect(result.statusCode, result.body).toBe(200)
    const quote = JSON.parse(result.body).quote
    expect(quote.estimate.feeCosts).toHaveLength(2)
    expect(quote.estimate.feeCosts[0].feeSplit.integratorFee).toBe('2500000000000000')
    expect(quote.estimate.feeCosts[1].name).toBe('LayerSwap fee')
  })

  it.each([
    ['zero output', row => { row.estimate.toAmount = '0'; row.estimate.toAmountMin = '0' }],
    ['numeric output instead of exact base-unit text', row => { row.estimate.toAmount = 1000 }],
    ['numeric minimum instead of exact base-unit text', row => { row.estimate.toAmountMin = 990 }],
    ['output above uint256', row => { row.estimate.toAmount = (1n << 256n).toString(); row.estimate.toAmountMin = row.estimate.toAmount }],
    ['fee above the exact percentage when no rounding is needed', row => {
      const cost = row.estimate.feeCosts[0]
      cost.feeSplit.integratorFee = '2500000000000001'
      cost.feeSplit.recipients[1].fee = cost.feeSplit.integratorFee
      cost.amount = '5000000000000001'
    }],
    ['fee percentage just outside tolerance beyond floating-point precision', row => {
      row.estimate.feeCosts[0].percentage = '0.00500001000000000000000000001'
    }],
    ['minimum receive below the requested slippage', row => { row.estimate.toAmountMin = '989' }],
  ])('rejects %s before returning an executable LI.FI quote', async (_name, mutate) => {
    const row = quoteResponse()
    mutate(row)
    const result = await requestBoundaryQuote(row)
    expect(result.statusCode).toBe(502)
    expect(JSON.parse(result.body)).toEqual({ error: 'lifi_quote_validation_failed' })
  })

  it.each(['9007199254740993', ((1n << 256n) - 1n).toString()])(
    'preserves exact base-unit strings above Number precision (%s)', async units => {
      const row = quoteAtAmount(units)
      const result = await requestBoundaryQuote(row)
      expect(result.statusCode, result.body).toBe(200)
      const received = JSON.parse(result.body).quote
      expect(received.estimate.fromAmount).toBe(units)
      expect(received.estimate.feeCosts[0].feeSplit.integratorFee)
        .toBe((BigInt(units) * 25n / 10_000n).toString())
    },
  )

  it.each(['0.005', '5e-3', '0.00500001', '0.00499999'])(
    'accepts equivalent decimal/scientific fee percentages and exact tolerance endpoints (%s)', async percentage => {
      const row = quoteResponse({ percentage })
      const result = await requestBoundaryQuote(row)
      expect(result.statusCode, result.body).toBe(200)
    },
  )

  it.each(['2', '3'])('accepts provider floor/ceiling rounding only for a fractional fee (%s)', async fee => {
    const row = quoteAtAmount('999', fee)
    row.estimate.feeCosts[0].percentage = fee === '2' ? '0.004004004004004004' : '0.006006006006006006'
    const result = await requestBoundaryQuote(row)
    expect(result.statusCode, result.body).toBe(200)
  })

  it('rejects an input above uint256 before fetching any provider data', async () => {
    const upstream = quoteUpstream()
    const p = packaged(upstream)
    const result = await p.call(event('POST', '/v1/trade/lifi/quote', {
      fromChainId: 1, toChainId: 8453, fromToken: sourceToken, toToken: destinationToken,
      fromAddress, toAddress, fromAmount: (1n << 256n).toString(), slippage: 0.01,
    }))
    expect(result.statusCode).toBe(400)
    expect(upstream).not.toHaveBeenCalled()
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

  it('uses authenticated Alchemy DAS fungible inventory with exact integer balances and safe metadata', async () => {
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
              links: { image: 'https://assets.example/usdc.png' },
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
    expect(p.secret.mock.calls).toEqual([[{ SecretId: rpcArn }]])
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(requests).toEqual([{
      url: `https://solana-mainnet.g.alchemy.com/v2/${alchemyKeyFixture}`,
      request: {
        jsonrpc: '2.0', id: expect.any(Number), method: 'getAssetsByOwner_v2',
        params: {
          ownerAddress: owner, page: 1, limit: 1000,
          options: { showFungible: true, showNativeBalance: true },
        },
      },
    }])
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      network: 'solana-mainnet', address: owner, provider: 'alchemy-das',
      assets: [{
        mint, owner, balanceRaw: '9007199254740993', decimals: 6, source: 'SPL Token',
        name: 'USD Coin', symbol: 'USDC',
        imageUrl: 'https://assets.example/usdc.png',
      }],
    })
    expect(p.secret).toHaveBeenCalledWith({ SecretId: rpcArn })
    expect(result.body).not.toContain(alchemyKeyFixture)
    expect(p.logs).not.toHaveBeenCalled()
  })

  it('fills missing Solana DAS descriptions from Jupiter by exact mint without replacing Alchemy balance data', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const upstream = vi.fn(async (url, init) => {
      if (url.startsWith('https://solana-mainnet.g.alchemy.com/')) {
        const request = JSON.parse(init.body)
        return Response.json({
          jsonrpc: '2.0', id: request.id, result: {
            page: 1, limit: 1000, total: 1,
            items: [{
              id: mint, interface: 'FungibleToken', content: { metadata: { name: 'DAS Name' } },
              token_info: {
                balance: '1234567', decimals: 6,
                token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
              },
            }],
          },
        })
      }
      expect(url).toBe(`https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(mint)}`)
      expect(init.headers).toEqual({ accept: 'application/json', 'x-api-key': jupiterKey })
      return Response.json([{
        id: mint, name: 'Jupiter Name', symbol: 'JUPMETA', decimals: 6,
        icon: 'https://static.datapi.jup.ag/token-icons/token.webp', isVerified: true,
      }])
    })
    const p = packaged(upstream, { JUPITER_API_SECRET_ARN: jupiterArn })
    const result = await p.call(event('POST', '/v1/market/assets', { network: 'solana', address: owner }))
    expect(result.statusCode, result.body).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      provider: 'alchemy-das',
      assets: [{
        mint, owner, balanceRaw: '1234567', decimals: 6, source: 'SPL Token',
        name: 'DAS Name', symbol: 'JUPMETA',
        imageUrl: 'https://static.datapi.jup.ag/token-icons/token.webp',
      }],
    })
    expect(p.secret.mock.calls).toEqual([[{ SecretId: rpcArn }], [{ SecretId: jupiterArn }]])
    expect(result.body).not.toContain(jupiterKey)
    expect(result.body).not.toContain(alchemyKeyFixture)
  })

  it('records a safe diagnostic for invalid Solana inventory requests without logging submitted values', async () => {
    const p = packaged(quoteUpstream())
    const invalidAddress = 'invalid-public-address'
    const result = await p.call(event('POST', '/v1/market/assets', {
      network: 'solana', address: invalidAddress, extra: alchemyKeyFixture,
    }))
    expect(result.statusCode).toBe(400)
    expect(p.logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{
      type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'request', reason: 'invalid_solana_assets_request',
    }])
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(invalidAddress)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(alchemyKeyFixture)
  })

  it('classifies Alchemy rate limiting without logging the wallet or API key', async () => {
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
      type: 'PDAO_WALLET_MARKET_DIAGNOSTIC', phase: 'alchemy_das', reason: 'provider_throttled',
    }])
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(owner)
    expect(p.logs.mock.calls.flat().join(' ')).not.toContain(alchemyKeyFixture)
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
      network: 'solana-mainnet', address: owner, provider: 'alchemy-das',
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

  it('paginates Alchemy DAS token inventory independently of native SOL reads', async () => {
    const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const requests = []
    const upstream = vi.fn(async (url, init) => {
      const parsed = new URL(url)
      const request = JSON.parse(init.body)
      requests.push({ host: parsed.hostname, method: request.method, params: request.params })
      if (parsed.hostname === 'solana-mainnet.g.alchemy.com') {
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
    expect(requests.every(call => call.method === 'getAssetsByOwner_v2')).toBe(true)
    expect(p.secret).toHaveBeenCalledTimes(1)
  })

  it('accepts the Alchemy DAS page envelope', async () => {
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

  it('rejects unauthenticated Alchemy inventory before loading its secret', async () => {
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
