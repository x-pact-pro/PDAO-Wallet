import { describe, expect, it } from 'vitest'
import { directSolanaPaymentMessage } from './directSolanaPaymentMessage'
import { DirectSolanaPaymentIntegrityError, DirectSolanaWalletApprovalError, isDirectSolanaWalletApprovalRejection } from './directSolanaPaymentErrors'

describe('direct Solana payment messages', () => {
  it('recognizes wallet approval rejection codes without swallowing local or integrity errors', () => {
    expect(isDirectSolanaWalletApprovalRejection({ context: { __code: 4001000 } })).toBe(true)
    expect(isDirectSolanaWalletApprovalRejection({ code: 4001, message: 'Rejected' })).toBe(true)
    expect(isDirectSolanaWalletApprovalRejection(new Error('User rejected the request.'))).toBe(true)
    expect(isDirectSolanaWalletApprovalRejection(new Error('The passphrase did not unlock this wallet.'))).toBe(false)
    expect(isDirectSolanaWalletApprovalRejection(new Error('The wallet changed the transaction after it was prepared.'))).toBe(false)
  })

  it('explains the common preflight failure without saying the payment was sent', () => {
    expect(directSolanaPaymentMessage(new Error('Your token account is missing, frozen, or does not match the selected token.')))
      .toContain('unavailable or linked to a different token')
    expect(directSolanaPaymentMessage(new Error('Network RPC returned HTTP 503.')))
      .toContain('Check your connection and selected token')
    for (const message of ['Invalid network RPC response.', 'The Solana RPC is not on Mainnet.']) {
      expect(directSolanaPaymentMessage(new Error(message))).toContain('Solana could not verify')
    }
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

  it('distinguishes token balance from SOL fee and account-rent shortfalls', () => {
    expect(directSolanaPaymentMessage(new Error('Your USDC balance does not cover the payment and 10% fee.')))
      .toContain('selected token balance is too low')
    expect(directSolanaPaymentMessage(new Error('Your SOL balance does not cover the network fee and token-account rent.')))
      .toContain('Add SOL to cover the network fee')
    expect(directSolanaPaymentMessage(new Error('Your SOL balance does not cover the amount, 10% fee, and network fee.')))
      .toContain('needs more SOL')
    expect(directSolanaPaymentMessage(new Error('Some unknown balance does not cover a cost.')))
      .not.toContain('selected asset and SOL')
  })

  it('treats malformed token accounts and preparation responses as verification failures', () => {
    for (const message of [
      'Solana did not return a usable blockhash.',
      'Solana did not return the required token-account rent.',
      'Solana returned an invalid token account.',
      'Unexpected network response',
    ]) {
      expect(directSolanaPaymentMessage(new Error(message))).toContain('No payment was sent.')
      expect(directSolanaPaymentMessage(new Error(message))).toContain('Solana could not verify')
    }
  })

  it('keeps wallet approval failures separate from RPC preparation errors', () => {
    const walletFailure = new DirectSolanaWalletApprovalError()
    expect(directSolanaPaymentMessage(walletFailure)).toContain('approve it again')
    expect(directSolanaPaymentMessage(walletFailure)).toContain('No payment was sent.')
    expect(directSolanaPaymentMessage(new Error('Solana returned an invalid payment response.')))
      .toContain('Solana could not verify')
    expect(directSolanaPaymentMessage(new Error('The wallet returned an invalid payment response.')))
      .not.toContain('Solana could not verify')
    expect(directSolanaPaymentMessage(new Error('Unlock this wallet once before signing.')))
      .not.toContain('approve it again')
    expect(directSolanaPaymentMessage(new Error('The local wallet changed. Select it and review the payment again.')))
      .toContain('Select the wallet again')
    expect(directSolanaPaymentMessage(new Error('The passphrase did not unlock this wallet.')))
      .toContain('current passphrase')
  })

  it('keeps changed or invalid wallet transactions separate from approval rejection', () => {
    for (const error of [
      new DirectSolanaPaymentIntegrityError('The wallet changed the merchant payment or PDAO fee. No payment was sent.'),
      new Error('The wallet changed the transaction after it was prepared.'),
      new Error('The wallet returned an invalid signature for the selected account.'),
    ]) {
      expect(directSolanaPaymentMessage(error)).toContain('No payment was sent.')
      expect(directSolanaPaymentMessage(error)).toContain('review the payment again')
      expect(directSolanaPaymentMessage(error)).not.toContain('approve it again')
    }
  })

  it('does not describe merchant or fee-account problems as payer balance problems', () => {
    expect(directSolanaPaymentMessage(new Error('Merchant token account is missing, frozen, or does not match the selected token.')))
      .toContain('merchant cannot receive')
    expect(directSolanaPaymentMessage(new Error('PDAO fee token account is missing, frozen, or does not match the selected token.')))
      .toContain('fee destination is not ready')
  })
})
