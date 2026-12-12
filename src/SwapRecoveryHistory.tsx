import { useEffect, useState } from 'react'
import { readSwapArchive } from './lib/swapReceiptHistory'
import type { JupiterReceipt } from './lib/jupiterOrder'
import type { JupiterTradeRpc } from './lib/jupiterTradeRpc'
import { SwapReceiptDetails } from './SwapReceiptDetails'

export function SwapRecoveryHistory({ storageKey, currentSignature, tradeRpc }: { storageKey: string; currentSignature?: string; tradeRpc?: JupiterTradeRpc }) {
  const [history, setHistory] = useState<JupiterReceipt[]>([])
  const [unreadable, setUnreadable] = useState(false)
  useEffect(() => {
    const load = () => {
      try { setHistory(readSwapArchive(localStorage, storageKey)); setUnreadable(false) }
      catch { setUnreadable(true) }
    }
    load()
    const updated = (event: StorageEvent) => { if (event.key === null || event.key === `${storageKey}-unresolved`) load() }
    window.addEventListener('storage', updated)
    return () => window.removeEventListener('storage', updated)
  }, [storageKey, currentSignature])
  const previous = history.filter(receipt => receipt.signature !== currentSignature)
  if (unreadable) return <p role="alert">Saved swap history is unavailable.</p>
  if (!previous.length) return null
  return <details className="swap-recovery-history"><summary>Previous swaps · check before trading again ({previous.length})</summary>
    <ul>{previous.map(receipt => <li key={receipt.signature}>
      <a href={`https://solscan.io/tx/${receipt.signature}`} target="_blank" rel="noopener noreferrer">Check previous swap</a>
      <details className="swap-recovery-reference"><summary>Transaction reference</summary><code>{receipt.signature}</code></details>
      <SwapReceiptDetails receipt={receipt} tradeRpc={tradeRpc} />
    </li>)}</ul></details>
}

export function UnresolvedSwapChoice({ acknowledged, onCheck, onContinue }: { acknowledged: boolean; onCheck: () => void; onContinue: () => void }) {
  return <div>
    <p>The original swap may have completed. A new order could repeat the trade.</p>
    <button type="button" className="button-secondary" onClick={onCheck}>Check original status</button>
    {acknowledged ? <small>The original signature will be kept when you approve a new order.</small> :
      <button type="button" className="button-secondary" onClick={onContinue}>I understand. Start a separate swap</button>}
  </div>
}
