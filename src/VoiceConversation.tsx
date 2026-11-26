import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Mic, Square } from 'lucide-react'
import { getConversationVoiceAdapter } from './lib/conversationVoiceAdapter'
import { useVoiceConversation } from './lib/useVoiceConversation'
import { getVoiceActivity, stopVoiceActivity, subscribeVoiceActivity } from './lib/voiceActivity'
import { DEFAULT_VOICE_LANGUAGE, voiceError, type VoiceAdapter, type VoiceAvailability } from './lib/voiceInteraction'
import type { VoiceTurn } from './lib/voiceConversation'
import './VoiceConversation.css'

export type VoiceConversationProps = {
  scopeKey: string
  language?: string
  onTurn: VoiceTurn
  disabled?: boolean
  onActiveChange?: (active: boolean) => void
  adapter?: VoiceAdapter
}

export default function VoiceConversation({
  scopeKey, language = DEFAULT_VOICE_LANGUAGE, onTurn, disabled = false, onActiveChange,
  adapter = getConversationVoiceAdapter(),
}: VoiceConversationProps) {
  const conversation = useVoiceConversation({ scopeKey, language, adapter, onTurn, disabled })
  const activity = useSyncExternalStore(subscribeVoiceActivity, getVoiceActivity, () => null)
  const [availability, setAvailability] = useState<VoiceAvailability | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [availabilityError, setAvailabilityError] = useState('')
  const [recoveryError, setRecoveryError] = useState('')
  const changed = useRef(onActiveChange)
  changed.current = onActiveChange
  useEffect(() => { changed.current?.(conversation.active || conversation.needsStop) },
    [conversation.active, conversation.needsStop])
  useEffect(() => () => { changed.current?.(false) }, [])
  useEffect(() => {
    let mounted = true, generation = 0
    setAvailability(null); setAvailabilityError('')
    const check = async () => {
      const request = ++generation
      try {
        const result = await adapter.availability(language)
        if (mounted && request === generation) { setAvailability(result); setAvailabilityError('') }
      } catch (error) {
        if (mounted && request === generation) { setAvailability(null); setAvailabilityError(voiceError(error).message) }
      }
    }
    void check()
    const unsubscribe = adapter.subscribeAvailability(() => { void check() })
    return () => { mounted = false; unsubscribe() }
  }, [adapter, language, refresh])
  const ready = availability?.input.available && availability.output.available
  const unavailable = availabilityError || (availability && !availability.input.available
    ? availability.input.description : availability && !availability.output.available
      ? availability.output.description : '')
  const elsewhere = activity !== null && !conversation.active && !conversation.needsStop
  const start = () => { setRecoveryError(''); conversation.start() }
  const stopOther = async () => {
    setRecoveryError('')
    try { await stopVoiceActivity() } catch (error) { setRecoveryError(voiceError(error).message) }
  }
  return <section className="voice-conversation" aria-label="Voice conversation">
    <div className="voice-conversation-actions">
      <button type="button" className="button-secondary" aria-pressed={conversation.active}
        disabled={disabled || !ready || conversation.active || conversation.needsStop || elsewhere}
        onClick={start}><Mic size={15} aria-hidden="true" />Talk</button>
      {conversation.phase === 'speaking' && <button type="button" className="button-secondary"
        onClick={() => void conversation.interrupt()}>Interrupt reply</button>}
      {(conversation.active || conversation.needsStop) && <button type="button" className="button-secondary"
        disabled={conversation.phase === 'stopping'} onClick={() => void conversation.stop()}>
        <Square size={13} aria-hidden="true" />Stop conversation</button>}
      {elsewhere && <button type="button" className="button-secondary" onClick={() => void stopOther()}>Stop voice</button>}
      {conversation.message && <span className="voice-conversation-status" role="status">{conversation.message}</span>}
    </div>
    {!conversation.active && <>
      <p>Talk sends each spoken turn to the assistant and reads replies until you stop. Speech services may process audio online. Avoid wallet secrets.</p>
      {unavailable && <p role="status">{unavailable}</p>}
    </>}
    {(conversation.error || recoveryError) && <p className="form-error" role="alert">{conversation.error || recoveryError}</p>}
    <details><summary>Conversation details</summary>
      <p>Speech language: {language}. English (en-US) is the default. Permission and language support are checked when Talk starts.</p>
      <p>{availability?.input.description ?? (availabilityError || 'Checking conversation voice availability…')}</p>
      {availability && <p>{availability.output.description}</p>}
      <p>Talk keeps listening after each reply until you stop. After silence, listening retries once with a delay. Stop cancels the current request; an already submitted question may still be processed by the assistant.</p>
      <p>Interrupt reply stops playback, then listens for your next turn. Dictate remains separate and only fills the editable draft. Talk cannot approve a payment, sign a transaction or run a bot.</p>
      <button type="button" className="button-secondary" disabled={conversation.active}
        onClick={() => setRefresh(value => value + 1)}>Refresh conversation availability</button>
    </details>
  </section>
}
