import { ExternalLink } from 'lucide-react'
import './SwapLimitDesk.css'

export function SwapLimitDesk() {
  return (
    <section className="swap-limit-desk card-surface" aria-label="Solana limit orders">
      <h2>Limit orders</h2>
      <p>Choose your token pair, enter the amount and set your target price and expiry on Jupiter. Review the order there before signing.</p>
      <a className="button-primary" href="https://jup.ag/limit" target="_blank" rel="noopener noreferrer">
        Open Jupiter Limit <ExternalLink size={16} aria-hidden="true" />
      </a>
    </section>
  )
}
