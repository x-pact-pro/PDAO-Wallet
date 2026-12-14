import { Interface, MaxUint256 } from 'ethers'
import { describe, expect, it } from 'vitest'
import { inspectEvmDappCall } from './evmDappTransaction'

const abi = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline)',
])

describe('inspectEvmDappCall', () => {
  it('summarizes a token transfer and keeps amounts explicitly in base units', () => {
    const encoded = abi.encodeFunctionData('transfer', ['0x000000000000000000000000000000000000bEEF', 12_345n])
    expect(inspectEvmDappCall(encoded)).toMatchObject({
      title: 'Asset transfer', requiresAcknowledgement: false,
      details: [{ label: 'Recipient', value: '0x000000000000000000000000000000000000bEEF' }, { label: 'Requested amount or token ID', value: '12345 contract units' }],
    })
  })

  it('requires an extra acknowledgement and flags the max uint256 approval value', () => {
    const encoded = abi.encodeFunctionData('approve', ['0x000000000000000000000000000000000000bEEF', MaxUint256])
    expect(inspectEvmDappCall(encoded)).toMatchObject({
      title: 'Asset approval', requiresAcknowledgement: true,
      details: [{ label: 'Spender', value: '0x000000000000000000000000000000000000bEEF' }, { label: 'Requested amount or token ID', value: 'Max uint256' }],
    })
  })

  it('shows token swap route and minimum output', () => {
    const encoded = abi.encodeFunctionData('swapExactTokensForTokens', [100n, 90n, [
      '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002',
    ], '0x0000000000000000000000000000000000000003', 1_800_000_000n])
    expect(inspectEvmDappCall(encoded)).toMatchObject({
      title: 'Token swap', requiresAcknowledgement: false,
      details: [
        { label: 'Input amount', value: '100 base units' }, { label: 'Minimum output', value: '90 base units' },
        { label: 'Route', value: '0x0000000000000000000000000000000000000001 → 0x0000000000000000000000000000000000000002' },
        { label: 'Recipient', value: '0x0000000000000000000000000000000000000003' },
      ],
    })
  })

  it('requires acknowledgement for unknown or malformed contract actions', () => {
    expect(inspectEvmDappCall('0x12345678deadbeef')).toMatchObject({ requiresAcknowledgement: true, method: '0x12345678' })
    expect(() => inspectEvmDappCall('0xa9059cbb')).toThrow('incomplete or malformed')
    expect(() => inspectEvmDappCall('0xabc')).toThrow('invalid')
  })

  it('does not show an empty-data native transfer as a contract call', () => {
    expect(inspectEvmDappCall(undefined)).toBeUndefined()
    expect(inspectEvmDappCall('0x')).toBeUndefined()
  })
})
