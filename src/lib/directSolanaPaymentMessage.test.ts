import { describe, expect, it } from 'vitest'
import { directSolanaPaymentMessage } from './directSolanaPaymentMessage'

describe('direct Solana payment messages', () => {
  it('explains the common preflight failure without saying the payment was sent', () => {
    expect(directSolanaPaymentMessage(new Error('Your token account is missing, frozen, or does not match the selected token.')))
      .toContain('Choose the wallet that holds it')
    expect(directSolanaPaymentMessage(new Error('Network RPC returned HTTP 503.')))
      .toBe('Solana could not prepare the payment right now. Check your connection and try again. No payment was sent.')
  })

  it('gives a safe fallback for the generic review error shown before signing', () => {
    expect(directSolanaPaymentMessage(new Error('unknown preflight failure')))
      .toContain('No payment was sent.')
  })

  it('preserves clear amount, wallet-lock, and earlier-payment guidance', () => {
    expect(directSolanaPaymentMessage(new Error('Enter a valid amount.'))).toBe('Enter a valid amount.')
    expect(directSolanaPaymentMessage(new Error('Unlock this wallet once before signing.'))).toContain('current passphrase')
    expect(directSolanaPaymentMessage(new Error('Check the previous payment before starting another.'))).toContain('earlier wallet transaction')
  })
})
