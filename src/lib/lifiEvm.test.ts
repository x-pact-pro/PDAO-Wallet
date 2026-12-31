import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import {
  readLifiEvmStatus, requestAlchemyEvmRpc, requestLifiEvmQuote, validateLifiEvmQuote,
  type LifiEvmQuote, type LifiEvmToken,
} from './lifiEvm'
import { searchEvmTokens } from './evmTokenSearch'

const owner = '0x1111111111111111111111111111111111111111'
const diamond = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'
const permit2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
const native: LifiEvmToken = { chainId: 1, address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', name: 'Ether', decimals: 18 }
const baseNative: LifiEvmToken = { ...native, chainId: 8453 }
const input = {
  fromChainId: 1,
  toChainId: 8453,
  fromToken: native,
  toToken: baseNative,
  fromAmount: '1000000000000000',
  owner,
  trustedExecutionTargets: [diamond],
  trustedApprovalSpenders: [diamond, permit2],
}
const txHash = `0x${'a'.repeat(64)}`
const verifiedUsd: LifiEvmToken = {
  chainId: 1, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC', name: 'USD Coin', decimals: 6, verificationStatus: 'verified',
}
const verifiedWrappedUsd: LifiEvmToken = {
  chainId: 1, address: '0xB0b86991c6218b36c1d19D4a2e9Eb0cE3606eB49',
  symbol: 'USDC.e', name: 'Bridged USD Coin', decimals: 6, verificationStatus: 'verified',
}
const unverifiedUsd: LifiEvmToken = {
  chainId: 1, address: '0xC0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC', name: 'Unverified USD Coin', decimals: 6, verificationStatus: 'unverified',
}
const flaggedUsd: LifiEvmToken = {
  chainId: 1, address: '0xD0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC', name: 'Flagged USD Coin', decimals: 6, verificationStatus: 'flagged',
}

function quote(overrides: Partial<LifiEvmQuote> = {}): LifiEvmQuote {
  return {
    id: 'route-1',
    type: 'lifi',
    tool: 'test-bridge',
    action: {
      fromChainId: 1, toChainId: 8453, fromAmount: input.fromAmount,
      fromAddress: owner, toAddress: owner, fromToken: native, toToken: baseNative,
    },
    estimate: {
      fromAmount: input.fromAmount, toAmount: '997000000000000', toAmountMin: '992000000000000',
      approvalAddress: '0x0000000000000000000000000000000000000000',
    },
    transactionRequest: {
      from: owner, to: diamond, data: '0x12345678', value: '0x38d7ea4c68000', chainId: 1,
    },
    ...overrides,
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('LI.FI EVM token picker search', () => {
  const catalog = [verifiedUsd, verifiedWrappedUsd, unverifiedUsd, flaggedUsd, native]

  it('finds by symbol, name, and contract address while preserving supported unverified tokens', () => {
    expect(searchEvmTokens(catalog, 'usdc').matches.map(token => token.address)).toEqual([
      verifiedUsd.address, unverifiedUsd.address, verifiedWrappedUsd.address,
    ])
    expect(searchEvmTokens(catalog, 'usd coin').matches).toEqual([verifiedUsd, verifiedWrappedUsd, unverifiedUsd])
    expect(searchEvmTokens(catalog, verifiedWrappedUsd.address.slice(0, 12)).matches).toEqual([verifiedWrappedUsd])
  })

  it('ranks an exact symbol match before a longer symbol and keeps native assets selectable', () => {
    expect(searchEvmTokens(catalog, 'USDC').matches[0]).toEqual(verifiedUsd)
    expect(searchEvmTokens(catalog, 'ETH').matches).toEqual([native])
  })

  it('caps rendered rows while reporting the complete match count', () => {
    const many = Array.from({ length: 65 }, (_, index): LifiEvmToken => ({
      chainId: 1, address: `0x${index.toString(16).padStart(40, '0')}`,
      symbol: `USDC${index}`, name: `USD Coin ${index}`, decimals: 6, verificationStatus: 'verified',
    }))
    const result = searchEvmTokens(many, 'usdc')
    expect(result.matches).toHaveLength(40)
    expect(result.totalMatches).toBe(65)
  })

  it('returns no rows until there is a search term', () => {
    expect(searchEvmTokens(catalog, '  ')).toEqual({ matches: [], totalMatches: 0 })
  })
})

describe('LI.FI EVM quote validation', () => {
  it('accepts the selected owner, networks, tokens, amount and registered execution contract', () => {
    expect(validateLifiEvmQuote(quote(), input)).toMatchObject({ id: 'route-1' })
  })

  it('rejects a quote that sends to an unregistered contract', () => {
    const changed = quote({ transactionRequest: { ...quote().transactionRequest, to: owner } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('could not be verified for safe execution')
  })

  it('rejects value above the exact native input amount', () => {
    const changed = quote({ transactionRequest: { ...quote().transactionRequest, value: '0x38d7ea4c68001' } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('different payment amount')
  })

  it('rejects a minimum receive amount greater than the estimated receive amount', () => {
    const changed = quote({ estimate: { ...quote().estimate, toAmountMin: '997000000000001' } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('does not match your selected wallet')
  })

  it('allows only registered exact-approval spenders for ERC-20 input', () => {
    const token: LifiEvmToken = {
      chainId: 1, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      symbol: 'USDC', name: 'USD Coin', decimals: 6, verificationStatus: 'verified',
    }
    const erc20Input = { ...input, fromToken: token, fromAmount: '1000000' }
    const expected = quote({
      action: { ...quote().action, fromAmount: '1000000', fromToken: token },
      estimate: { ...quote().estimate, fromAmount: '1000000', approvalAddress: permit2 },
      transactionRequest: { ...quote().transactionRequest, value: '0x0' },
    })
    expect(validateLifiEvmQuote(expected, erc20Input)).toMatchObject({ estimate: { approvalAddress: permit2 } })
    const malicious = { ...expected, estimate: { ...expected.estimate, approvalAddress: owner } }
    expect(() => validateLifiEvmQuote(malicious, erc20Input)).toThrow('approval in this quote could not be verified')
  })
})

describe('protected Wallet LI.FI routes', () => {
  it('requests a fee-bearing quote through the authenticated Wallet API', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: { origin: BILLING_API_ORIGIN } } })
    const getToken = vi.fn(async () => 'wallet-access-token')
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({
      provider: 'lifi', preparedForUserSigning: true, simulationRequired: true, quote: quote(),
      pdaoFeePolicy: {
        platformFeeBps: 25, christmasOfferApplied: false, capturedAt: new Date().toISOString(),
        promotionEndsAt: '2026-12-31T22:00:00.000Z',
      },
    }))

    const result = await requestLifiEvmQuote({ ...input, slippage: 0.005 }, { getToken, fetchImpl })

    expect(result.id).toBe('route-1')
    expect(getToken).toHaveBeenCalledWith({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, request] = fetchImpl.mock.calls[0]
    if (!request) throw new Error('Missing Wallet API request options.')
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/lifi/quote`)
    expect(request.headers).toMatchObject({ Authorization: 'Bearer wallet-access-token' })
    expect(JSON.parse(String(request.body))).toEqual({
      fromChainId: 1, toChainId: 8453, fromToken: native.address, toToken: baseNative.address,
      fromAddress: owner, toAddress: owner, fromAmount: input.fromAmount, slippage: 0.005,
    })
  })

  it('verifies bridge status through the authenticated Wallet API and binds it to the sent hash and chains', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: { origin: BILLING_API_ORIGIN } } })
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({
      provider: 'lifi', txHash, fromChainId: 1, toChainId: 8453, status: 'DONE',
      sending: { txHash }, receiving: { txHash: `0x${'b'.repeat(64)}` },
    }))

    const result = await readLifiEvmStatus({ txHash, fromChainId: 1, toChainId: 8453 }, {
      getToken: async () => 'wallet-access-token', fetchImpl,
    })

    expect(result.status).toBe('DONE')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, request] = fetchImpl.mock.calls[0]
    if (!request) throw new Error('Missing Wallet API request options.')
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/lifi/status`)
    expect(JSON.parse(String(request.body))).toEqual({ txHash, fromChainId: 1, toChainId: 8453 })
  })

  it('does not call the API when the wallet access token cannot be obtained', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: { origin: BILLING_API_ORIGIN } } })
    const fetchImpl = vi.fn()
    await expect(requestLifiEvmQuote({ ...input, slippage: 0.005 }, {
      getToken: async () => { throw { error: 'consent_required' } },
      fetchImpl,
    })).rejects.toThrow('Sign in again')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sends authenticated EVM RPC reads through the protected Alchemy route', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
      origin: BILLING_API_ORIGIN, alchemyEvmTradeRpc: true,
    } } })
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({
      jsonrpc: '2.0', id: 1, result: '0x1',
    }))
    const getToken = vi.fn(async () => 'wallet-access-token')

    await expect(requestAlchemyEvmRpc(1, 'eth_chainId', [], { getToken, fetchImpl })).resolves.toBe('0x1')

    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, request] = fetchImpl.mock.calls[0]
    if (!request) throw new Error('Missing Wallet API request options.')
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/evm-rpc`)
    expect(request.headers).toMatchObject({
      Authorization: 'Bearer wallet-access-token',
      'x-pdao-chain-id': '1',
    })
    expect(JSON.parse(String(request.body))).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] })
  })

  it('rejects unsupported Alchemy chains and RPC methods before network access', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
      origin: BILLING_API_ORIGIN, alchemyEvmTradeRpc: true,
    } } })
    const fetchImpl = vi.fn()
    const options = { getToken: async () => 'wallet-access-token', fetchImpl }

    await expect(requestAlchemyEvmRpc(999, 'eth_chainId', [], options)).rejects.toThrow('Could not prepare the network request')
    await expect(requestAlchemyEvmRpc(1, 'eth_accounts', [], options)).rejects.toThrow('Could not prepare the network request')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fails closed when the protected Alchemy endpoint is not configured', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: { origin: BILLING_API_ORIGIN } } })
    const fetchImpl = vi.fn()

    await expect(requestAlchemyEvmRpc(1, 'eth_chainId', [], {
      getToken: async () => 'wallet-access-token', fetchImpl,
    })).rejects.toThrow('temporarily unavailable in this release')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
