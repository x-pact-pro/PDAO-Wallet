import { describe, expect, it } from 'vitest'
import { bridgeUserMessage, delegatedTradeUserMessage, exchangeRequestUserMessage } from './operationUserMessage'

describe('user-facing operation errors', () => {
  it('turns provider and storage errors into supportable Exchange instructions', () => {
    expect(exchangeRequestUserMessage('MongoError: request failed (HTTP 503)'))
      .toBe('This service is temporarily unavailable. Check the saved request again shortly.')
    expect(exchangeRequestUserMessage('The original payment proof may already be submitted.'))
      .toContain('Refresh its status')
  })

  it('does not expose Agent Exchange or RPC error text', () => {
    const message = delegatedTradeUserMessage('RPC provider error: invalid response from database')
    expect(message).toBe('We couldn’t complete this trading step. Check the saved mandate before trying again.')
    expect(message).not.toMatch(/RPC|database|provider/i)
  })

  it('directs a missing trading source wallet separately from the mandate owner', () => {
    expect(delegatedTradeUserMessage('Connect the dedicated trading wallet with Solana message signing.'))
      .toBe('Connect the dedicated trading wallet with Solana message signing, then review this request again.')
    expect(delegatedTradeUserMessage('Connect the owner wallet with Solana message signing.'))
      .toBe('Connect the listed owner wallet and review this request again.')
  })

  it('gives bridge input guidance while hiding service errors', () => {
    expect(bridgeUserMessage('Enter a complete 0x deBridge order ID.')).toBe('Enter the complete order ID from deBridge.')
    expect(bridgeUserMessage('SQL failure in bridge provider (HTTP 502)'))
      .toBe('The bridge service did not respond. Check your connection and try again.')
  })
})
