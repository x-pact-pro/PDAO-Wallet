import { Coins, LockKeyhole, Sparkles, UsersRound } from 'lucide-react'
import './PredictionRoomsPreview.css'

/** A marketing preview only. Prediction rooms are not available for deposits yet. */
export default function PredictionRoomsPreview() {
  return <section className="prediction-preview card-surface" aria-labelledby="prediction-preview-title">
    <div className="prediction-preview-main">
      <div className="prediction-preview-heading">
        <span className="prediction-preview-eyebrow"><Sparkles size={14} aria-hidden="true" /> PDAO PREDICTION MARKET LAUNCHPAD</span>
        <span className="prediction-preview-status"><i aria-hidden="true" /> IN DEVELOPMENT</span>
      </div>
      <h2 id="prediction-preview-title">Launch a market for your community.</h2>
      <p className="prediction-preview-copy">Turn a question into a private prediction market. Set access, rules and payout terms, then invite your audience to participate.</p>
      <div className="prediction-preview-benefits">
        <div><LockKeyhole size={15} aria-hidden="true" /><span><b>Private by invite</b><small>Bring your community in</small></span></div>
        <div><UsersRound size={15} aria-hidden="true" /><span><b>Creator-defined terms</b><small>Set the question and rules</small></span></div>
        <div><Coins size={15} aria-hidden="true" /><span><b>Clear payout split</b><small>Show the terms before joining</small></span></div>
      </div>
    </div>
    <aside className="prediction-preview-pricing" aria-label="Planned room pricing">
      <span className="prediction-preview-pricing-label">PLANNED MARKET PRICING</span>
      <strong>$5 <small>to create a market</small></strong>
      <span className="prediction-preview-pricing-rule" />
      <b>15% platform fee</b>
      <small>on confirmed market deposits</small>
      <span className="prediction-preview-note">Planned for a future release</span>
    </aside>
  </section>
}
