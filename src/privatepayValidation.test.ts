import { describe, expect, it } from 'vitest'
import { inspectPrivatePayChallenge } from './privatepayValidation'

const valid = () => ({
  x402Version: 2,
  resource: { url: 'https://agents.privatedao.org/api/jobs/job-001/privatepay' },
  accepts: [{
    scheme: 'exact-magicblock',
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    amount: '550000',
    payTo: '11111111111111111111111111111111',
    extra: {
      cluster: 'mainnet-private',
      settlement: 'ephemeral-rollup',
      paymentId: 'a'.repeat(64),
      transaction: 'AQID',
    }
  }]
})
describe('PrivatePAY exact-magicblock provider challenge', () => {
  it('validates quote and job before any wallet transaction is signed', () => {
    expect(inspectPrivatePayChallenge(valid(), '550000', 'job-001').paymentId).toBe('a'.repeat(64))
  })
  it('rejects public payment schemes, networks, wrong mints and wrong amounts', () => {
    for (const patch of [
      { scheme: 'exact' }, { network: 'eip155:8453' },
      { network: 'solana-devnet' }, { asset: 'USDC' }, { amount: '550001' },
    ]) {
      const item = valid()
      Object.assign(item.accepts[0], patch)
      expect(() => inspectPrivatePayChallenge(item, '550000', 'job-001')).toThrow()
    }
  })
  it('rejects missing privacy rail metadata and ambiguous accepted routes', () => {
    const item = valid()
    item.accepts[0].extra.cluster = 'mainnet'
    expect(() => inspectPrivatePayChallenge(item, '550000', 'job-001')).toThrow()
    const doubled = valid()
    doubled.accepts.push({ ...doubled.accepts[0] })
    expect(() => inspectPrivatePayChallenge(doubled, '550000', 'job-001')).toThrow()
  })
  it('rejects wrong job or external redirect resource', () => {
    const item = valid()
    expect(() => inspectPrivatePayChallenge(item, '550000', 'job-other')).toThrow()
    item.resource.url = 'https://evil.example/api/jobs/job-001/privatepay'
    expect(() => inspectPrivatePayChallenge(item, '550000', 'job-001')).toThrow()
  })
  it('rejects incomplete facilitator references and missing provider transactions', () => {
    const item = valid()
    item.accepts[0].extra.paymentId = 'short'
    expect(() => inspectPrivatePayChallenge(item, '550000', 'job-001')).toThrow()
    item.accepts[0].extra.paymentId = 'a'.repeat(64)
    item.accepts[0].extra.transaction = ''
    expect(() => inspectPrivatePayChallenge(item, '550000', 'job-001')).toThrow()
  })
})
