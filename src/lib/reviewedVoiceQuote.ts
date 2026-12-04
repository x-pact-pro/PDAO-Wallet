import { swapDisplayUnits } from './swapAmounts.ts'
import { jupiterSwapToken, SOL_MINT, USDC_MINT, type JupiterIntent } from './jupiterOrder.ts'
import type { InspectedSwap } from './solanaTransactionSecurity.ts'

/** Display information the customer chooses to discuss. The reference is local to this review. */
export type ReviewedVoiceQuote = Readonly<{
  reference: string
  expiresAt: number
  network: 'solana-mainnet'
  provider: 'jupiter-metis'
  inputMint: string
  outputMint: string
  inputAmount: string
  estimatedOutput: string
  minimumOutput: string
  slippageBps: number
  platformFeeBps: number
  feeMint: string | null
  networkFeeCeilingSol: string
  rentCeilingSol: string
}>


export function describeInspectedQuote(intent: JupiterIntent, inspection: InspectedSwap): ReviewedVoiceQuote {
  const inputDecimals = intent.inputMint === SOL_MINT ? 9 : jupiterSwapToken(intent, intent.inputMint).decimals
  const outputDecimals = intent.outputMint === SOL_MINT ? 9 : jupiterSwapToken(intent, intent.outputMint).decimals
  return Object.freeze({
    reference: crypto.randomUUID(),
    expiresAt: intent.expiresAt,
    network: 'solana-mainnet',
    provider: 'jupiter-metis',
    inputMint: intent.inputMint,
    outputMint: intent.outputMint,
    inputAmount: swapDisplayUnits(intent.inputAmount, inputDecimals),
    estimatedOutput: swapDisplayUnits(intent.quotedOutput, outputDecimals),
    minimumOutput: swapDisplayUnits(intent.minimumOutput, outputDecimals),
    slippageBps: intent.slippageBps,
    platformFeeBps: intent.platformFeeBps,
    feeMint: intent.feeMint,
    networkFeeCeilingSol: swapDisplayUnits(inspection.maxNetworkFee, 9),
    rentCeilingSol: swapDisplayUnits(inspection.maxAccountRent, 9),
  })
}

export function quoteReviewQuestion(quote: ReviewedVoiceQuote): string {
  const inputAsset = quote.inputMint === SOL_MINT ? 'SOL' : quote.inputMint === USDC_MINT ? 'USDC' : `SPL token ${quote.inputMint}`
  const outputAsset = quote.outputMint === SOL_MINT ? 'SOL' : quote.outputMint === USDC_MINT ? 'USDC' : `SPL token ${quote.outputMint}`
  const feeAsset = quote.feeMint === null ? '' : quote.feeMint === SOL_MINT ? 'SOL'
    : quote.feeMint === USDC_MINT ? 'USDC' : `SPL token ${quote.feeMint}`
  return [
    `Explain my inspected Jupiter Metis swap on Solana Mainnet. Input: ${quote.inputAmount} ${inputAsset}.`,
    `Estimated output: ${quote.estimatedOutput} ${outputAsset}. Minimum received: ${quote.minimumOutput} ${outputAsset}.`,
    `Slippage: ${quote.slippageBps} basis points. Jupiter fee: ${quote.platformFeeBps} basis points${feeAsset ? ` in ${feeAsset}` : ''}.`,
    `Network fee ceiling: ${quote.networkFeeCeilingSol} SOL. Account rent ceiling: ${quote.rentCeilingSol} SOL.`,
    `Expires ${new Date(quote.expiresAt).toISOString()}. Explain the displayed estimates, minima and ceilings. A different size needs a fresh quote. I approve in my wallet.`,
  ].join(' ')
}
