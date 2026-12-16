import { useId } from 'react'
import { LockKeyhole } from 'lucide-react'
import type { PrivacyMode } from './lib/localMandate'
import './BotPrivacyPolicy.css'

export const privacyChoices = {
  public_only: { label: 'Public only', detail: 'Jupiter and Pump trades use public funds. The asset and amount are visible on Solana.' },
  private_only: { label: 'Private only', detail: 'Private transfers hide the asset and amount from public view. Sender and recipient addresses remain visible. Public swaps and withdrawals are unavailable.' },
  mixed: { label: 'Mixed', detail: 'Keep transfers private, or review a separate approval for each public withdrawal and trade.' },
} satisfies Record<PrivacyMode, { label: string; detail: string }>

export function BotPrivacyPolicy({ mode, onChange }: { mode: PrivacyMode; onChange: (mode: PrivacyMode) => void }) {
  const id = useId()
  return <fieldset className="bot-privacy" aria-describedby={`${id}-detail`}>
    <legend>Privacy settings</legend>
    <div className="bot-privacy-brand"><LockKeyhole size={18} aria-hidden="true" /><span>Privacy tools</span></div>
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
