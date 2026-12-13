import { AudioLines, Square, Volume2 } from 'lucide-react'
import { useId } from 'react'
import { DIRECT_VOICE_LANGUAGES, type DirectVoiceAvailability, type DirectVoiceSnapshot } from './lib/directVoiceSession'
import './LiveVoiceControls.css'

export type LiveVoiceControlsProps = {
  availability: DirectVoiceAvailability
  snapshot: DirectVoiceSnapshot
  language: string
  captions: boolean
  quoteShared?: boolean
  disabled?: boolean
  onStart: () => void
  onStop: () => void
  onSignIn?: () => void
  onLanguageChange?: (language: string) => void
  onCaptionsChange: (enabled: boolean) => void
}

export default function LiveVoiceControls({
  availability, snapshot, language, captions, quoteShared = false, disabled = false, onStart, onStop, onSignIn,
  onLanguageChange, onCaptionsChange,
}: LiveVoiceControlsProps) {
  const languageId = useId()
  const active = snapshot.phase !== 'idle'
  const authorize = availability.kind === 'signin' ||
    (availability.kind === 'ready' && snapshot.error?.authorize)
  const status = snapshot.phase === 'speaking' ? 'Speaking · speak to interrupt'
    : snapshot.phase === 'listening' ? 'Listening'
    : snapshot.phase === 'connecting' ? 'Connecting…'
    : snapshot.phase === 'stopping' ? 'Stopping…'
    : availability.message
  const listed = DIRECT_VOICE_LANGUAGES.some(([locale]) => locale === language)
  return <section className="live-voice-controls" aria-label="Direct voice conversation" data-voice-state={snapshot.phase}>
    <div className="live-voice-row">
      <span className="live-voice-mark" aria-hidden="true">
        {snapshot.phase === 'speaking' ? <Volume2 size={21} /> : <AudioLines size={21} />}
        {active && <span className="live-voice-bars"><i /><i /><i /></span>}
      </span>
      {active
        ? <button type="button" className="button-secondary" onClick={onStop} disabled={snapshot.phase === 'stopping'}>
          <Square size={14} aria-hidden="true" />Stop conversation</button>
        : authorize && onSignIn
          ? <button type="button" className="button-primary" disabled={disabled} onClick={onSignIn}>Sign in for Talk</button>
          : availability.kind === 'ready' && !authorize
            ? <button type="button" className="button-primary" disabled={disabled} onClick={onStart}>Talk</button>
            : null}
      <span className="live-voice-status" role="status" aria-live="polite">{status}</span>
    </div>
    {!active && availability.kind !== 'unavailable' &&
      <p>Talk sends your microphone audio to PDAO Wallet’s assistant on Amazon Bedrock. {quoteShared
        ? 'It also shares this quote for explanation; Talk cannot sign or send a transaction.'
        : 'Stop at any time.'}</p>}
    {snapshot.error && <p className="form-error" role="alert">
      {snapshot.error.authorize && !onSignIn ? 'Sign-in for Talk is unavailable in this release.' : 'Talk couldn’t complete this request. Try again.'}
    </p>}
    <details className="live-voice-options">
      <summary>Voice options</summary>
      <label htmlFor={languageId}>Speech language</label>
      <select id={languageId} value={language} disabled={active || !onLanguageChange}
        onChange={event => onLanguageChange?.(event.target.value)}>
        {DIRECT_VOICE_LANGUAGES.map(([locale, label]) => <option key={locale} value={locale}>{label}</option>)}
        {!listed && <option value={language}>{language}</option>}
      </select>
      <label className="live-voice-caption-option">
        <input type="checkbox" checked={captions} disabled={active}
          onChange={event => onCaptionsChange(event.target.checked)} />Show live captions
      </label>
      <p>Speak while a reply plays to interrupt it. Escape stops Talk. Text questions are separate; Talk never sends a typed draft.</p>
    </details>
    {captions && snapshot.captions.length > 0 && <div className="live-voice-captions" role="log" aria-label="Live captions">
      {snapshot.captions.map((line, index) => <p key={index} dir="auto"><b>{line.role === 'user' ? 'You' : 'PDAO'}</b> {line.text}</p>)}
    </div>}
  </section>
}
