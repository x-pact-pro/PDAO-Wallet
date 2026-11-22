import { blockhash } from '@solana/kit'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { FinalizedSwapDetails, SwapReceiptDetails } from './SwapReceiptDetails'
import type { FinalizedSwap } from './lib/finalizedSwap'
import { SOL_MINT, USDC_MINT, type JupiterReceipt } from './lib/jupiterOrder'
import type { TradePriceReview, VerifiedTradeFill } from './lib/executionPrice'

const review: TradePriceReview = { inputMint: SOL_MINT, outputMint: USDC_MINT, inputDecimals: 9, outputDecimals: 6,
  inputLabel: 'SOL', outputLabel: 'USDC', inputUnits: '1000000000', expectedOutputUnits: '120000000', minimumOutputUnits: '118800000' }
const fill: VerifiedTradeFill = { inputMint: SOL_MINT, outputMint: USDC_MINT, inputDecimals: 9, outputDecimals: 6,
  inputUnits: '1000000000', outputUnits: '119400000' }
const receipt: JupiterReceipt = { signature: 'fixture', blockhash: blockhash(SOL_MINT), lastValidBlockHeight: '10', priceReview: review }
const details: FinalizedSwap = { slot: '10', payer: 'fixture owner', successful: true, networkFee: '0.000005', nativeChange: '−1.002005',
  tokenChanges: [{ mint: USDC_MINT, amount: '+119.4' }], fill }

function render(r: JupiterReceipt, d: FinalizedSwap) { return renderToStaticMarkup(<FinalizedSwapDetails receipt={r} details={d} />) }

it('keeps the finalized lookup user initiated and shows verified execution, reference and charges separately', () => {
  const initial = renderToStaticMarkup(<SwapReceiptDetails receipt={receipt} />)
  expect(initial).toContain('View finalized receipt'); expect(initial).not.toContain('Realized execution price')
  const html = render(receipt, details)
  for (const label of ['USDC per 1 SOL', SOL_MINT, USDC_MINT, 'Reviewed price</dt><dd>120', 'Minimum reviewed rate</dt><dd>118.8',
    'Realized execution price</dt><dd>119.4', '50 bps adverse', 'Network fee charged</dt><dd>0.000005 SOL',
    'Account rent charged or refunded</dt><dd>Separate amount unavailable', '−1.002005 SOL']) expect(html).toContain(label)
})

it('recovers a legacy signature and retains independently verified fill even without local review', () => {
  const { priceReview: _, ...old } = receipt
  const html = render(old, details)
  expect(html).toContain('Reviewed price</dt><dd>Unavailable for this receipt'); expect(html).toContain('Realized execution price</dt><dd>119.4')
  expect(html).toContain('Difference from reviewed price</dt><dd>Unavailable'); expect(html).not.toContain('bps')
  const unknown = render(old, { ...details, fill: null })
  expect(unknown).toContain('both swap legs must be verified'); expect(unknown).toContain('0.000005 SOL')
})

it('withholds price on partial evidence, mint mismatch or failed execution even if payer and token net deltas are available', () => {
  for (const sample of [{ ...details, fill: null }, { ...details, fill: { ...fill, outputMint: SOL_MINT } }, { ...details, successful: false }]) {
    const html = render(receipt, sample)
    expect(html).not.toContain('Realized execution price</dt><dd>119.4'); expect(html).not.toContain('bps adverse')
    expect(html).toContain('Difference from reviewed price</dt><dd>Unavailable'); expect(html).toContain('−1.002005 SOL')
    expect(html).toContain(sample.successful ? 'both swap legs must be verified' : 'No fill · transaction failed')
  }
})
