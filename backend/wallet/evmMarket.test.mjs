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
      amount: '2500000000000000',
      token: { chainId: 1, address: sourceToken },
      percentage: '0.0025',
      included: true,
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

function packaged(upstream, env = {}) {
  const secret = vi.fn(async () => ({ SecretString: JSON.stringify({ LIFI_API_KEY: apiKey }) }))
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
  })

  it('uses the LI.FI secret header and returns a validated fee-bearing quote for explicit wallet review', async () => {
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
      quote: { estimate: { feeCosts: [{ name: 'LIFI Fixed Fee', percentage: '0.0025' }] } },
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
})
