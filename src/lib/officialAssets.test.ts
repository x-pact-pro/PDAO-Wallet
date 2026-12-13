import { describe, expect, it } from 'vitest'
import { getOfficialAsset, isOfficialCircleUsdc } from './officialAssets'

describe('official token identity', () => {
  it.each([
    ['ethereum-mainnet', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'Circle', 'USDC'],
    ['base-mainnet', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'Circle', 'USDC'],
    ['arbitrum-mainnet', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'Circle', 'USDC'],
    ['arc-mainnet', '0x3600000000000000000000000000000000000000', 'Circle', 'USDC'],
    ['solana-mainnet', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Circle', 'USDC'],
    ['ethereum-mainnet', '0xdAC17F958D2ee523a2206206994597C13D831ec7', 'Tether', 'USDT'],
    ['solana-mainnet', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'Tether', 'USDT'],
    ['ethereum-mainnet', '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 'WETH9', 'WETH'],
    ['base-mainnet', '0x4200000000000000000000000000000000000006', 'Base WETH9', 'WETH'],
    ['arbitrum-mainnet', '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 'Arbitrum WETH', 'WETH'],
    ['ethereum-mainnet', '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 'WBTC Network', 'WBTC'],
  ] as const)('recognizes the configured %s asset by exact address', (network, address, authority, symbol) => {
    expect(getOfficialAsset(network, address)).toMatchObject({ authority, symbol })
  })

  it('compares EVM addresses case-insensitively and Solana addresses exactly', () => {
    expect(getOfficialAsset('ethereum-mainnet', '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')?.symbol).toBe('WETH')
    expect(getOfficialAsset('solana-mainnet', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDtV')).toBeNull()
  })

  it('does not infer official status from symbols, lookalike addresses, or unsupported deployments', () => {
    expect(isOfficialCircleUsdc('arc-mainnet', '0x3600000000000000000000000000000000000001')).toBe(false)
    expect(getOfficialAsset('base-mainnet', '0xdAC17F958D2ee523a2206206994597C13D831ec7')).toBeNull()
    expect(getOfficialAsset('ethereum-mainnet', '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C598')).toBeNull()
    expect(getOfficialAsset('solana-mainnet', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYA')).toBeNull()
  })
})
