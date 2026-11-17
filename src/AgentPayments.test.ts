import { describe, it, expect } from 'vitest'
import { parseExactUsdcIntent } from './AgentPayments'

const mainnet = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const recipient = '11111111111111111111111111111111'
const intent = (changes: Record<string, unknown> = {}) => ({
  job_id: 'job-123',
  network: mainnet,
  mint,
  amount_base_units: '100000',
  recipient,
  expires_at: new Date(Date.now() + 120_000).toISOString(),
  ...changes,
})
describe('Solana Mainnet USDC payment intent fail-closed validation', () => {
  it('accepts only exact current Mainnet mint, amount, recipient and job binding', () => {
    const x = parseExactUsdcIntent(intent(), 'job-123')
    expect(x.amountBaseUnits).toBe('100000')
    expect(x.mint).toBe(mint)
    expect(x.network).toBe('solana-mainnet-beta')
  })
  it('rejects ambiguous or unsupported network and any other asset', () => {
    expect(() => parseExactUsdcIntent(intent({ network: 'solana' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ network: 'solana-devnet' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ network: 'eip155:8453' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ mint: 'USDC' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ mint: 'So11111111111111111111111111111111111111112' }), 'job-123')).toThrow()
  })
  it('rejects stale jobs and invalid amounts', () => {
    expect(() => parseExactUsdcIntent(intent({ job_id: 'job-other' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ amount_base_units: '0' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ amount_base_units: '0.1' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ amount_base_units: '18446744073709551616' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ expires_at: new Date(Date.now() - 1000).toISOString() }), 'job-123')).toThrow()
  })
  it('rejects job identifiers that can forge an approval screen', () => {
    expect(() => parseExactUsdcIntent(intent({ job_id: 'job-123\nAmount: 0' }), 'job-123\nAmount: 0')).toThrow('job ID')
    expect(() => parseExactUsdcIntent(intent({ job_id: 'x'.repeat(65) }), 'x'.repeat(65))).toThrow('job ID')
  })
  it('rejects missing valid recipient, asset and expiry', () => {
    expect(() => parseExactUsdcIntent(intent({ recipient: 'not-a-solana-address' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ recipient: '' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ mint: '' }), 'job-123')).toThrow()
    expect(() => parseExactUsdcIntent(intent({ expires_at: '' }), 'job-123')).toThrow()
  })
})
