import { useEffect, useRef, useState } from 'react'
import { createVoiceConversation, type VoiceConversationState, type VoiceTurn } from './voiceConversation'
import { DEFAULT_VOICE_LANGUAGE, VoiceInteractionError, type VoiceAdapter } from './voiceInteraction'

export type VoiceConversationOptions = {
  scopeKey: string
  language?: string
  onTurn: VoiceTurn
  disabled?: boolean
  adapter: VoiceAdapter
}

/** Route/account/language changes and backgrounding stop; none automatically resume. */
export function useVoiceConversation(options: VoiceConversationOptions) {
  const { scopeKey, language = DEFAULT_VOICE_LANGUAGE, adapter, disabled = false } = options
  const latest = useRef(options)
  latest.current = options
  const controller = useRef<ReturnType<typeof createVoiceConversation> | null>(null)
  const [state, setState] = useState<VoiceConversationState>({
    phase: 'idle', active: false, turns: 0, message: '', error: '', needsStop: false,
  })
  useEffect(() => {
    const fresh = () => latest.current.scopeKey === scopeKey &&
      (latest.current.language ?? DEFAULT_VOICE_LANGUAGE) === language && !latest.current.disabled &&
      document.visibilityState !== 'hidden'
    const engine = createVoiceConversation(adapter, async (text, signal) => {
      if (signal.aborted || !fresh()) throw new VoiceInteractionError('cancelled')
      const answer = await latest.current.onTurn(text, signal)
      if (signal.aborted || !fresh()) throw new VoiceInteractionError('cancelled')
      return answer
    })
    controller.current = engine
    setState(engine.getSnapshot())
    const unsubscribe = engine.subscribe(() => setState(engine.getSnapshot()))
    const hidden = () => { if (document.visibilityState === 'hidden') void engine.stop() }
    const leaving = () => { void engine.stop() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', leaving)
    return () => {
      unsubscribe(); engine.dispose()
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', leaving)
      if (controller.current === engine) controller.current = null
    }
  }, [adapter, scopeKey, language])
  useEffect(() => { if (disabled) void controller.current?.stop() }, [disabled])
  return {
    ...state,
    start: () => {
      if (latest.current.disabled || document.visibilityState === 'hidden') return false
      return controller.current?.start(language) ?? false
    },
    stop: () => controller.current?.stop() ?? Promise.resolve(),
    interrupt: () => controller.current?.interrupt() ?? Promise.resolve(),
  }
}
