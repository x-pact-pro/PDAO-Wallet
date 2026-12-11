import { describe, expect, it } from 'vitest'
import { tradeUserMessage } from './tradeUserMessage'

describe('trade user messages', () => {
  it('hides the compute budget implementation error shown in the reported swap failure', () => {
    expect(tradeUserMessage('Swap has a compute price without an explicit compute limit.'))
      .toBe('We couldn’t prepare this swap safely. Refresh the quote and try again.')
  })

  it.each([
    ['Price floor below the requested minimum output', 'The price moved beyond your protection limit. Refresh the quote to continue.'],
    ['InsufficientFundsForRent', 'Your wallet may not have enough tokens or SOL for this swap and its network fee.'],
    ['User rejected the request', 'Your wallet declined the swap.'],
  ])('maps provider error %s to an actionable message', (error, expected) => {
    expect(tradeUserMessage(error)).toBe(expected)
  })
})
