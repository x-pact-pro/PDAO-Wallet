import { useEffect, useState } from 'react'
import { Gift, Snowflake, Sparkles } from 'lucide-react'
import { isPdaoChristmasSwapOfferActive, PDAO_SWAP_OFFER_END_AT, PDAO_SWAP_OFFER_START_AT } from './lib/pdaoSwapFeePolicy'
import './ChristmasSwapOffer.css'

export function ChristmasSwapOffer() {
  const [active, setActive] = useState(() => isPdaoChristmasSwapOfferActive())

  useEffect(() => {
    const now = Date.now()
    const nextBoundary = now < PDAO_SWAP_OFFER_START_AT ? PDAO_SWAP_OFFER_START_AT
      : now < PDAO_SWAP_OFFER_END_AT ? PDAO_SWAP_OFFER_END_AT : undefined
    if (nextBoundary === undefined) return
    const timer = window.setTimeout(() => setActive(isPdaoChristmasSwapOfferActive()), Math.max(0, nextBoundary - now + 50))
    return () => window.clearTimeout(timer)
  }, [active])

  if (!active) return null

  return <aside className="pdao-christmas-offer" aria-label="Christmas swap offer">
    <div className="pdao-christmas-offer-icon" aria-hidden="true"><Gift size={18} /><Snowflake size={12} /></div>
    <div className="pdao-christmas-offer-copy">
      <span className="pdao-christmas-offer-kicker"><Sparkles size={12} aria-hidden="true" /> Christmas offer · through Dec 31</span>
      <strong>0% PDAO platform fee on eligible wallet swaps</strong>
      <p>Jupiter spot swaps on Solana and same-network swaps via LI.FI. Network gas and provider fees still apply. Standard PDAO fees return automatically Jan 1, 2027. Cross-network bridges and agent-delegated trades are excluded.</p>
    </div>
    <span className="pdao-christmas-offer-badge">0%</span>
  </aside>
}
