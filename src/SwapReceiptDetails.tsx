import { useEffect, useRef, useState } from 'react'
import type { JupiterTradeRpc } from './lib/jupiterTradeRpc'
import { readFinalizedSwap, type FinalizedSwap } from './lib/finalizedSwap'
import { parseTradePriceReview, tradePriceSummary, verifiedFillPrice } from './lib/executionPrice'
import { USDC_MINT, SOL_MINT, type JupiterReceipt } from './lib/jupiterOrder'

export function SwapReceiptDetails({ receipt, tradeRpc }: { receipt: JupiterReceipt; tradeRpc?: JupiterTradeRpc }) {
  const [details, setDetails] = useState<FinalizedSwap>()
  const [state, setState] = useState<'idle' | 'loading' | 'unavailable'>('idle')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  async function load() {
    if (active.current) return
    const request = new AbortController()
    active.current = request
    setState('loading')
    try {
      const observed = await readFinalizedSwap(receipt, AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]), tradeRpc)
      if (!request.signal.aborted) { setDetails(observed); setState('idle') }
    } catch {
      if (!request.signal.aborted) setState('unavailable')
    } finally { active.current = null }
  }

  if (!details) return <div>
    <button type="button" className="button-secondary" disabled={state === 'loading'} onClick={() => void load()}>
      {state === 'loading' ? 'Reading finalized receipt…' : state === 'unavailable' ? 'Retry receipt details' : 'View finalized receipt'}
    </button>
    {state === 'unavailable' && <p role="status">Solana could not provide verified details for the original signature.</p>}
  </div>
  return <FinalizedSwapDetails receipt={receipt} details={details} />
}

function assetLabel(mint: string) {
  return mint === SOL_MINT ? 'SOL' : mint === USDC_MINT ? 'USDC' : mint
}

export function FinalizedSwapDetails({ receipt, details }: { receipt: JupiterReceipt; details: FinalizedSwap }) {
  const review = parseTradePriceReview(receipt.priceReview)
  const fill = details.successful ? details.fill : null
  const prices = review ? tradePriceSummary(review, fill) : null
  const realized = prices ? prices.realized : verifiedFillPrice(fill)
  const direction = prices?.direction ?? (realized && fill ? `${assetLabel(fill.outputMint)} per 1 ${assetLabel(fill.inputMint)}` : null)
  const inputMint = review?.inputMint ?? (realized ? fill?.inputMint : null)
  const outputMint = review?.outputMint ?? (realized ? fill?.outputMint : null)
  return <dl className="finalized-swap-details">
    <dt>Finalized slot</dt><dd>{details.slot}</dd>
    <dt>Signing wallet</dt><dd><bdi dir="ltr">{details.payer}</bdi></dd>
    <dt>Transaction result</dt><dd>{details.successful ? 'Succeeded' : 'Failed'}</dd>
    {direction && <><dt>Price unit</dt><dd><bdi>{direction}</bdi></dd></>}
    {inputMint && outputMint && <><dt>Input mint</dt><dd><bdi dir="ltr">{inputMint}</bdi></dd><dt>Output mint</dt><dd><bdi dir="ltr">{outputMint}</bdi></dd></>}
    <dt>Reviewed price</dt><dd>{prices?.quoted ?? 'Unavailable for this receipt'}</dd>
    {prices && <><dt>Minimum reviewed rate</dt><dd>{prices.minimum}</dd></>}
    <dt>Realized execution price</dt><dd>{realized ?? (details.successful ? 'Unavailable · both swap legs must be verified' : 'No fill · transaction failed')}</dd>
    {realized && fill && <><dt>Verified input</dt><dd>{fill.inputUnits} atomic units</dd><dt>Verified output</dt><dd>{fill.outputUnits} atomic units</dd></>}
    <dt>Difference from reviewed price</dt><dd>{prices?.difference ?? 'Unavailable'}</dd>
    <dt>Network fee charged</dt><dd>{details.networkFee} SOL</dd>
    <dt>Account rent charged or refunded</dt><dd>Separate amount unavailable</dd>
    <dt>Net SOL balance change, including fees and rent</dt><dd>{details.nativeChange} SOL</dd>
    <dt>Token balance changes for this wallet</dt><dd>{details.tokenChanges === null ? 'Token balance data unavailable'
      : details.tokenChanges.length === 0 ? 'No change recorded' : details.tokenChanges.map(change =>
        <div key={change.mint}>{change.amount} {change.mint === USDC_MINT ? 'USDC' : change.mint === SOL_MINT ? 'wSOL' : <bdi dir="ltr">{change.mint}</bdi>}</div>)}</dd>
  </dl>
}
