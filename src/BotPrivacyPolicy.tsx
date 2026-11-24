import { useId } from 'react'
import type { PrivacyMode } from './lib/localMandate'
import './BotPrivacyPolicy.css'

export const privacyChoices = {
  public_only: { label: 'Public only', detail: 'Jupiter and Pump trades use public funds. The asset and amount are visible on Solana.' },
  private_only: { label: 'Private only', detail: 'Default Ring transfers hide the asset and amount. Sender and recipient addresses stay visible. Public swaps and withdrawals are blocked.' },
  mixed: { label: 'Mixed', detail: 'Ring transfers can stay private. A withdrawal and the following public trade each need their own signed permission.' },
} satisfies Record<PrivacyMode, { label: string; detail: string }>

export function BotPrivacyPolicy({ mode, onChange }: { mode: PrivacyMode; onChange: (mode: PrivacyMode) => void }) {
  const id = useId()
  return <fieldset className="bot-privacy" aria-describedby={`${id}-detail`}>
    <legend>Execution privacy</legend>
    <div className="bot-privacy-brand">
      <img src={`${import.meta.env.BASE_URL}assets/helius-privacy-icon.svg`} alt="" width="32" height="22" />
      <span>Helius Privacy Rings</span>
    </div>
    <div className="bot-privacy-modes">
      {(Object.keys(privacyChoices) as PrivacyMode[]).map(value =>
        <label key={value}>
          <input type="radio" name={`${id}-mode`} value={value} checked={mode === value} onChange={() => onChange(value)} />
          <span>{privacyChoices[value].label}</span>
        </label>)}
    </div>
    <p id={`${id}-detail`} aria-live="polite">{privacyChoices[mode].detail}</p>
  </fieldset>
}
