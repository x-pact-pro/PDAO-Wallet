import { ETH_USDC_ADDRESS, NATIVE_ETH_ADDRESS, NATIVE_SOL_ADDRESS, SOL_USDC_ADDRESS, getCatalogTradeToken, tradeTokenKey, type TradeToken } from './tradeTokens'

export type MarketPair = { pay: TradeToken; receive: TradeToken }
export type MarketLeg = keyof MarketPair

export function selectMarketLeg(pair: MarketPair, leg: MarketLeg, token: TradeToken): MarketPair {
  const opposite = leg === 'pay' ? pair.receive : pair.pay
  if (tradeTokenKey(token) === tradeTokenKey(opposite)) return { pay: pair.receive, receive: pair.pay }
  let other = opposite
  if (opposite.chain !== token.chain) {
    const native = token.chain === 'solana' ? NATIVE_SOL_ADDRESS : NATIVE_ETH_ADDRESS
    const stable = token.chain === 'solana' ? SOL_USDC_ADDRESS : ETH_USDC_ADDRESS
    other = getCatalogTradeToken(token.chain, token.address === native ? stable : native)!
  }
  return leg === 'pay' ? { pay: token, receive: other } : { pay: other, receive: token }
}

export function localMarketRoute({ pay, receive }: MarketPair): 'jupiter' | 'ethereum' | undefined {
  if (pay.chain !== receive.chain || tradeTokenKey(pay) === tradeTokenKey(receive)) return
  if (pay.chain === 'solana') return pay.address === NATIVE_SOL_ADDRESS || receive.address === NATIVE_SOL_ADDRESS ? 'jupiter' : undefined
  const addresses = [pay.address.toLowerCase(), receive.address.toLowerCase()]
  if (addresses.includes(NATIVE_ETH_ADDRESS) && addresses.includes(ETH_USDC_ADDRESS.toLowerCase())) return 'ethereum'
}
