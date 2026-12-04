import { describe, expect, it } from 'vitest'
import { localMarketRoute, selectMarketLeg } from './marketPair'
import { ETH_USDC_ADDRESS, getCatalogTradeToken, NATIVE_ETH_ADDRESS, NATIVE_SOL_ADDRESS, SOL_USDC_ADDRESS, type TradeToken } from './tradeTokens'

const sol = getCatalogTradeToken('solana', NATIVE_SOL_ADDRESS)!
const usdc = getCatalogTradeToken('solana', SOL_USDC_ADDRESS)!
const eth = getCatalogTradeToken('ethereum', NATIVE_ETH_ADDRESS)!
const ethUsdc = getCatalogTradeToken('ethereum', ETH_USDC_ADDRESS)!
const sameSymbol: TradeToken = { chain: 'solana', symbol: 'USDC', name: 'Other mint', address: 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump' }
const pair = { pay: sol, receive: usdc }

describe('selecting the legs of a market swap', () => {
  it('preserves the other selected mint even when symbols collide', () => {
    const next = selectMarketLeg(pair, 'pay', sameSymbol)
    expect(next).toEqual({ pay: sameSymbol, receive: usdc })
    expect(localMarketRoute(next)).toBe('jupiter')
    expect(localMarketRoute(selectMarketLeg(next, 'receive', sol))).toBe('jupiter')
  })
  it('routes any distinct Solana token pair through the guarded Jupiter desk', () => {
    const jup = { chain: 'solana' as const, address: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', name: 'Jupiter' }
    const bonk = { chain: 'solana' as const, address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK', name: 'Bonk' }
    expect(localMarketRoute({ pay: jup, receive: bonk })).toBe('jupiter')
    expect(localMarketRoute({ pay: jup, receive: jup })).toBeUndefined()
  })
  it('flips direction only when selecting the actual opposite asset', () => {
    expect(selectMarketLeg(pair, 'pay', usdc)).toEqual({ pay: usdc, receive: sol })
    expect(selectMarketLeg(pair, 'receive', usdc)).toEqual(pair)
  })
  it('opens the corresponding market on the selected network with an exact same-chain pair', () => {
    expect(selectMarketLeg(pair, 'pay', eth)).toEqual({ pay: eth, receive: ethUsdc })
    const next = selectMarketLeg(pair, 'receive', eth)
    expect(next).toEqual({ pay: ethUsdc, receive: eth })
    expect(localMarketRoute(next)).toBe('ethereum')
    expect(localMarketRoute({ pay: eth, receive: usdc })).toBeUndefined()
  })
})
