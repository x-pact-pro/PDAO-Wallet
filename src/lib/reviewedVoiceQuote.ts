import { SOL_MINT, USDC_MINT, type JupiterIntent } from './jupiterOrder.ts'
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

function swapDisplayUnits(value: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals)
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return (value / scale).toString() + (fraction ? `.${fraction}` : '')
}

export function describeInspectedQuote(intent: JupiterIntent, inspection: InspectedSwap): ReviewedVoiceQuote {
  const tokenDecimals = intent.token?.decimals ?? 6
  const inputDecimals = intent.inputMint === SOL_MINT ? 9 : tokenDecimals
  const outputDecimals = intent.outputMint === SOL_MINT ? 9 : tokenDecimals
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

function assetName(mint: string): string {
  if (mint === SOL_MINT) return 'SOL'
  if (mint === USDC_MINT) return 'USDC'
  return 'selected SPL token'
}

export function quoteReviewQuestion(quote: ReviewedVoiceQuote): string {
  const outputAsset = assetName(quote.outputMint)
  const selectedMint = [quote.inputMint, quote.outputMint].find(mint => mint !== SOL_MINT && mint !== USDC_MINT)
  return [
    `Explain my inspected Jupiter Metis swap on Solana Mainnet. Input: ${quote.inputAmount} ${assetName(quote.inputMint)}.`,
    ...(selectedMint ? [`Selected SPL mint: ${selectedMint}.`] : []),
    `Estimated output: ${quote.estimatedOutput} ${outputAsset}. Minimum received: ${quote.minimumOutput} ${outputAsset}.`,
    `Slippage: ${quote.slippageBps} basis points. Jupiter fee: ${quote.platformFeeBps} basis points${quote.feeMint ? ` in ${assetName(quote.feeMint)}` : ''}.`,
    `Network fee ceiling: ${quote.networkFeeCeilingSol} SOL. Account rent ceiling: ${quote.rentCeilingSol} SOL.`,
    `Expires ${new Date(quote.expiresAt).toISOString()}. Explain the displayed estimates, minima and ceilings. A different size needs a fresh quote. I approve in my wallet.`,
  ].join(' ')
}
