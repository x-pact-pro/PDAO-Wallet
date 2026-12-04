import type { PortfolioNetwork } from './portfolio'

const CIRCLE_USDC_MAINNET: Partial<Record<PortfolioNetwork, string>> = {
  'ethereum-mainnet': '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  'base-mainnet': '0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913'.toLowerCase(),
  'arbitrum-mainnet': '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'.toLowerCase(),
  'arc-mainnet': '0x3600000000000000000000000000000000000000',
  'solana-mainnet': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
}

export function isOfficialCircleUsdc(network: PortfolioNetwork, address: string) {
  const officialAddress = CIRCLE_USDC_MAINNET[network]
  if (!officialAddress) return false
  return network === 'solana-mainnet'
    ? address === officialAddress
    : address.toLowerCase() === officialAddress
}
