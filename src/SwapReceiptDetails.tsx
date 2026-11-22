import { useEffect, useRef, useState } from 'react'
import { readFinalizedSwap, type FinalizedSwap } from './lib/finalizedSwap'
import { USDC_MINT, SOL_MINT, type JupiterReceipt } from './lib/jupiterOrder'

export function SwapReceiptDetails({ receipt }: { receipt: JupiterReceipt }) {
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
      const observed = await readFinalizedSwap(receipt, AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]))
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
  return <dl className="finalized-swap-details">
    <dt>Finalized slot</dt><dd>{details.slot}</dd>
    <dt>Signing wallet</dt><dd><bdi dir="ltr">{details.payer}</bdi></dd>
    <dt>Transaction result</dt><dd>{details.successful ? 'Succeeded' : 'Failed'}</dd>
    <dt>Network fee charged</dt><dd>{details.networkFee} SOL</dd>
    <dt>Net SOL balance change, including fees and rent</dt><dd>{details.nativeChange} SOL</dd>
    <dt>Token balance changes for this wallet</dt><dd>{details.tokenChanges === null ? 'Token balance data unavailable'
      : details.tokenChanges.length === 0 ? 'No change recorded' : details.tokenChanges.map(change =>
        <div key={change.mint}>{change.amount} {change.mint === USDC_MINT ? 'USDC' : change.mint === SOL_MINT ? 'wSOL' : <bdi dir="ltr">{change.mint}</bdi>}</div>)}</dd>
  </dl>
}
