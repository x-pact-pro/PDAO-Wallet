import { Coins, LockKeyhole, Sparkles, UsersRound } from 'lucide-react'
import './PredictionRoomsPreview.css'

/** A marketing preview only. Prediction rooms are not available for deposits yet. */
export default function PredictionRoomsPreview() {
  return <section className="prediction-preview card-surface" aria-labelledby="prediction-preview-title">
    <div className="prediction-preview-main">
      <div className="prediction-preview-heading">
        <span className="prediction-preview-eyebrow"><Sparkles size={14} aria-hidden="true" /> PDAO COMMUNITY MARKETS</span>
        <span className="prediction-preview-status"><i aria-hidden="true" /> IN DEVELOPMENT</span>
      </div>
      <h2 id="prediction-preview-title">Your question. Your community. Your room.</h2>
      <p className="prediction-preview-copy">Create a private space for your community to make predictions. Set the rules, invite your audience, and make the payout terms clear from the start.</p>
      <div className="prediction-preview-benefits">
        <div><LockKeyhole size={15} aria-hidden="true" /><span><b>Private by invite</b><small>Bring your own audience</small></span></div>
        <div><UsersRound size={15} aria-hidden="true" /><span><b>Creator-led rules</b><small>Define the question and terms</small></span></div>
        <div><Coins size={15} aria-hidden="true" /><span><b>Clear payout terms</b><small>Know the split before joining</small></span></div>
      </div>
    </div>
    <aside className="prediction-preview-pricing" aria-label="Planned room pricing">
      <span className="prediction-preview-pricing-label">PLANNED ROOM PRICING</span>
      <strong>$5 <small>to create a room</small></strong>
      <span className="prediction-preview-pricing-rule" />
      <b>15% platform fee</b>
      <small>on confirmed room deposits</small>
      <span className="prediction-preview-note">Planned for a future release</span>
    </aside>
  </section>
}
