import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Mic, Square, Volume2 } from 'lucide-react'
import { getVoiceAdapter, normalizeVoiceLanguage, voiceError, VoiceInteractionError, type VoiceAvailability } from './lib/voiceInteraction'
import { getVoiceActivity, reserveVoiceActivity, subscribeVoiceActivity } from './lib/voiceActivity'
import './VoiceControls.css'

export type VoiceControlsProps = {
  scopeKey: string
  language: string
  onLanguageChange: (language: string) => void
  onTranscript: (text: string, language: string) => void
  playbackText?: string
  disabled?: boolean
  label?: string
  onActiveChange?: (active: boolean) => void
}
export default function VoiceControls(props: VoiceControlsProps) {
  return <VoiceWorkspace key={props.scopeKey} {...props} />
}
function VoiceWorkspace({ language, onLanguageChange, onTranscript, playbackText = '', disabled = false, label = 'Voice', onActiveChange }: VoiceControlsProps) {
  const adapter = useRef(getVoiceAdapter()).current
  const activity = useSyncExternalStore(subscribeVoiceActivity, getVoiceActivity, () => null)
  const reservation = useRef<(() => void) | null>(null)
  const activeChanged = useRef(onActiveChange)
  activeChanged.current = onActiveChange
  const active = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const mounted = useRef(true)
  const availabilityGeneration = useRef(0)
  const languageNow = useRef(language)
  languageNow.current = language
  const [languageDraft, setLanguageDraft] = useState(language)
  const [availability, setAvailability] = useState<VoiceAvailability | null>(null)
  const [checking, setChecking] = useState(true)
  const [phase, setPhase] = useState<'idle' | 'input' | 'output' | 'stopping'>('idle')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [needsStop, setNeedsStop] = useState(false)
  const id = useId()
  const release = (lease: () => void) => {
    lease()
    if (reservation.current === lease) reservation.current = null
  }
  const cancelOwnedOperation = () => {
    const control = active.current, lease = reservation.current
    control?.abort(); active.current = null
    // A failed stop remains globally reserved for explicit Stop recovery.
    if (control && lease) void adapter.stop().then(() => release(lease)).catch(() => {})
  }
  const refreshAvailability = async () => {
    const request = ++availabilityGeneration.current
    setChecking(true)
    try {
      const result = await adapter.availability(languageNow.current)
      if (mounted.current && request === availabilityGeneration.current) setAvailability(result)
    } catch (reason) {
      if (mounted.current && request === availabilityGeneration.current) {
        setAvailability(null); setError(voiceError(reason).message)
      }
    } finally { if (mounted.current && request === availabilityGeneration.current) setChecking(false) }
  }
  useEffect(() => {
    mounted.current = true
    const unsubscribe = adapter.subscribeAvailability(() => void refreshAvailability())
    return () => {
      mounted.current = false; generation.current++; availabilityGeneration.current++
      cancelOwnedOperation(); unsubscribe(); activeChanged.current?.(false)
    }
  }, [adapter])
  useEffect(() => {
    // A changed language/draft availability boundary cannot publish an earlier transcript.
    generation.current++; cancelOwnedOperation()
    setPhase('idle'); setLanguageDraft(language); setAvailability(null); setNotice('')
    void refreshAvailability()
  }, [language, disabled])
  const stop = async () => {
    generation.current++; active.current?.abort(); active.current = null
    setPhase('stopping'); setError(''); setNotice('')
    try {
      await adapter.stop()
      if (reservation.current) release(reservation.current)
      if (mounted.current) { setNeedsStop(false); setNotice('Voice request cancelled. No transcript was added.') }
    } catch (reason) {
      if (mounted.current) { setNeedsStop(true); setError(voiceError(reason).message) }
    } finally { if (mounted.current) setPhase('idle') }
  }
  const run = async (kind: 'input' | 'output') => {
    if (disabled || phase !== 'idle' || needsStop) return
    const lease = reserveVoiceActivity(kind === 'input' ? 'dictation' : 'playback', async () => {
      await stop()
      if (reservation.current) throw new VoiceInteractionError('stop_failed')
    })
    if (!lease) { setError('Voice is active elsewhere. Stop it before starting here.'); return }
    reservation.current = lease
    const request = ++generation.current, control = new AbortController()
    let retainReservation = false
    active.current = control
    setError(''); setNotice(''); setPhase(kind)
    try {
      const selectedLanguage = normalizeVoiceLanguage(language)
      if (kind === 'input') {
        const transcript = await adapter.recognize(selectedLanguage, control.signal)
        if (!mounted.current || control.signal.aborted || generation.current !== request) return
        onTranscript(transcript, selectedLanguage)
        setNotice('Draft updated. Review it before sending.')
      } else {
        await adapter.speak(selectedLanguage, playbackText, control.signal)
        if (!mounted.current || control.signal.aborted || generation.current !== request) return
        setNotice('Playback finished.')
      }
    } catch (reason) {
      const failure = voiceError(reason)
      retainReservation = failure.code === 'busy' || failure.code === 'stop_failed'
      if (mounted.current && generation.current === request) {
        setError(failure.message)
        if (retainReservation) setNeedsStop(true)
      }
    } finally {
      if (!retainReservation) {
        try { await adapter.stop(); release(lease) } catch {
          if (mounted.current) { setNeedsStop(true); setError(new VoiceInteractionError('stop_failed').message) }
        }
      }
      if (mounted.current && generation.current === request) { active.current = null; setPhase('idle') }
    }
  }
  const applyLanguage = () => {
    try {
      const value = normalizeVoiceLanguage(languageDraft)
      generation.current++; active.current?.abort(); active.current = null
      setError(''); onLanguageChange(value); setLanguageDraft(value)
    } catch (reason) { setError(voiceError(reason).message) }
  }
  const busy = phase !== 'idle'
  useEffect(() => { activeChanged.current?.(busy || needsStop) }, [busy, needsStop])
  const elsewhere = activity !== null && !reservation.current
  return <section className="voice-controls" aria-label={`${label} controls`}>
    <div className="voice-controls-actions">
      <button type="button" className="button-secondary" disabled={disabled || elsewhere || busy || needsStop || !availability?.input.available}
        aria-label="Dictate to draft" onClick={() => void run('input')}><Mic size={15} aria-hidden="true" />Dictate</button>
      <button type="button" className="button-secondary" disabled={disabled || elsewhere || busy || needsStop || !playbackText.trim() || !availability?.output.available}
        onClick={() => void run('output')}><Volume2 size={15} aria-hidden="true" />Read reply</button>
      {(busy || needsStop) && <button type="button" className="button-secondary" disabled={phase === 'stopping'}
        onClick={() => void stop()}><Square size={13} aria-hidden="true" />Stop voice</button>}
    </div>
    {phase === 'input' && <p role="status">Dictation requested. Speech services may process audio online; Stop discards this recording.</p>}
    {phase === 'output' && <p role="status">Read-aloud in progress.</p>}
    {phase === 'stopping' && <p role="status">Stopping voice…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!busy && !notice && !error && !checking && availability && !availability.input.available &&
      <p>Dictation is unavailable here. You can still type.</p>}
    <details className="voice-controls-options"><summary>Voice options</summary>
      <div className="voice-controls-language">
        <label htmlFor={`${id}-language`}>Speech language</label>
        <input id={`${id}-language`} list={`${id}-languages`} value={languageDraft} maxLength={63}
          disabled={busy || disabled} autoComplete="off" spellCheck={false}
          onChange={event => setLanguageDraft(event.target.value)} />
        <datalist id={`${id}-languages`}><option value="en-US">English</option><option value="ar-EG">العربية — مصر</option>
          <option value="ar-SA">العربية</option><option value="fr-FR">Français</option><option value="es-ES">Español</option></datalist>
        <button type="button" className="button-secondary" disabled={busy || disabled || languageDraft === language}
          onClick={applyLanguage}>Use language</button>
      </div>
      <p>English (en-US) is the default. Optional language tags include ar-EG. Current language: {language}.</p>
      <p>{availability?.input.description ?? (checking ? 'Checking speech input availability…' : 'Speech input availability could not be checked.')}</p>
      <p>{availability?.output.description ?? (checking ? 'Checking speech output availability…' : 'Speech output availability could not be checked.')}</p>
      <p>Browser or device services may process audio and playback text online. Dictation only fills the editable draft; it never sends a message or runs a bot.</p>
      {!playbackText.trim() && <p>A response is needed before Read reply is available.</p>}
      <button type="button" className="button-secondary" disabled={busy || checking} onClick={() => void refreshAvailability()}>Refresh voice availability</button>
    </details>
  </section>
}
