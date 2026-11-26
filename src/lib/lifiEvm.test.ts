import { describe, expect, it } from 'vitest'
import { validateLifiEvmQuote, type LifiEvmQuote, type LifiEvmToken } from './lifiEvm'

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

describe('LI.FI EVM quote validation', () => {
  it('accepts the selected owner, networks, tokens, amount and registered execution contract', () => {
    expect(validateLifiEvmQuote(quote(), input)).toMatchObject({ id: 'route-1' })
  })

  it('rejects a quote that sends to an unregistered contract', () => {
    const changed = quote({ transactionRequest: { ...quote().transactionRequest, to: owner } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('trusted source-chain registry')
  })

  it('rejects value above the exact native input amount', () => {
    const changed = quote({ transactionRequest: { ...quote().transactionRequest, value: '0x38d7ea4c68001' } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('unexpected native-asset value')
  })

  it('rejects a minimum receive amount greater than the estimated receive amount', () => {
    const changed = quote({ estimate: { ...quote().estimate, toAmountMin: '997000000000001' } })
    expect(() => validateLifiEvmQuote(changed, input)).toThrow('route terms')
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
    expect(() => validateLifiEvmQuote(malicious, erc20Input)).toThrow('approval address')
  })
})
