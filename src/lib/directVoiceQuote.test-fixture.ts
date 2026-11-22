import type { ReviewedVoiceQuote } from './reviewedVoiceQuote'

/** Synthetic reviewed amounts only; never fetches a quote or signs a transaction. */
export function voiceQuoteFixture(overrides: Partial<ReviewedVoiceQuote> = {}): ReviewedVoiceQuote {
  return {
    reference: '11111111-1111-4111-8111-111111111111',
    expiresAt: Date.now() + 25_000,
    network: 'solana-mainnet', provider: 'jupiter-metis',
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    inputAmount: '0.1', estimatedOutput: '15.000001', minimumOutput: '14.850001',
    slippageBps: 100, platformFeeBps: 0, feeMint: null,
    networkFeeCeilingSol: '0.001', rentCeilingSol: '0.002',
    ...overrides,
  }
}
