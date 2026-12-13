import type { PortfolioNetwork } from './portfolio'

export type OfficialAsset = {
  authority: string
  symbol: 'USDC' | 'USDT' | 'WETH' | 'WBTC'
  address: string
}

// Exact addresses only. Never infer official identity from a token name or symbol.
// Circle USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
// Tether networks: https://tether.to/supported-protocols/
// Tether Ethereum token: https://etherscan.io/token/0xdAC17F958D2ee523a2206206994597C13D831ec7
// WBTC: https://docs.wbtc.network/technical-specification
// Base WETH: https://docs.base.org/base-chain/network-information/contract-addresses
// Arbitrum WETH: https://arbiscan.io/token/0x82aF49447D8a07e3bd95BD0d56f35241523fBab1
// Solana stablecoins: https://solana.com/docs/payments/accept-payments
const OFFICIAL_ASSETS: Partial<Record<PortfolioNetwork, readonly OfficialAsset[]>> = {
  'ethereum-mainnet': [
    { authority: 'Circle', symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
    { authority: 'Tether', symbol: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7' },
    { authority: 'WETH9', symbol: 'WETH', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
    { authority: 'WBTC Network', symbol: 'WBTC', address: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599' },
  ],
  'base-mainnet': [
    { authority: 'Circle', symbol: 'USDC', address: '0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913'.toLowerCase() },
    { authority: 'Base WETH9', symbol: 'WETH', address: '0x4200000000000000000000000000000000000006' },
  ],
  'arbitrum-mainnet': [
    { authority: 'Circle', symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'.toLowerCase() },
    { authority: 'Arbitrum WETH', symbol: 'WETH', address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'.toLowerCase() },
  ],
  // Circle lists this address for both Arc Mainnet and Arc Testnet; network identity is part of the allowlist.
  'arc-mainnet': [
    { authority: 'Circle', symbol: 'USDC', address: '0x3600000000000000000000000000000000000000' },
  ],
  'solana-mainnet': [
    { authority: 'Circle', symbol: 'USDC', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
    { authority: 'Tether', symbol: 'USDT', address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' },
  ],
}

export function getOfficialAsset(network: PortfolioNetwork, address: string): OfficialAsset | null {
  const assets = OFFICIAL_ASSETS[network]
  if (!assets) return null
  return assets.find(asset => network === 'solana-mainnet'
    ? address === asset.address
    : address.toLowerCase() === asset.address.toLowerCase()) ?? null
}

export function isOfficialCircleUsdc(network: PortfolioNetwork, address: string) {
  const asset = getOfficialAsset(network, address)
  return asset?.authority === 'Circle' && asset.symbol === 'USDC'
}
