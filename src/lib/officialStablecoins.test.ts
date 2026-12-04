import { describe, expect, it } from 'vitest'
import { isOfficialCircleUsdc } from './officialStablecoins'

describe('official Circle USDC identity', () => {
  it.each([
    ['ethereum-mainnet', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'],
    ['base-mainnet', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
    ['arbitrum-mainnet', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
    ['arc-mainnet', '0x3600000000000000000000000000000000000000'],
    ['solana-mainnet', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  ] as const)('recognizes the official address on %s', (network, address) => {
    expect(isOfficialCircleUsdc(network, address)).toBe(true)
  })

  it('does not trust a token symbol, a lookalike address, or an unlisted chain', () => {
    expect(isOfficialCircleUsdc('solana-mainnet', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt2')).toBe(false)
    expect(isOfficialCircleUsdc('base-mainnet', '0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02914')).toBe(false)
    expect(isOfficialCircleUsdc('arc-mainnet', '0x3600000000000000000000000000000000000001')).toBe(false)
  })
})
