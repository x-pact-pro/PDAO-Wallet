import { useAuth0 } from '@auth0/auth0-react'
import { Capacitor } from '@capacitor/core'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import LiveVoiceControls from './LiveVoiceControls'
import { createDirectVoiceSession, directVoiceAvailability } from './lib/directVoiceSession'
import { nativeVoiceUsbQaEnabled, trustedVoiceOrigin, type LiveVoiceRole, type VoicePolicy } from './lib/liveVoice'
import { getVoiceActivity, subscribeVoiceActivity } from './lib/voiceActivity'

export type AssistantVoiceProps = {
  role: LiveVoiceRole
  scopeKey: string
  language?: string
  policy?: VoicePolicy
  researchActive: boolean
  disabled?: boolean
  onActiveChange?: (active: boolean) => void
  onSignIn?: () => void
  onLanguageChange?: (locale: string) => void
}

export default function AssistantVoice(props: AssistantVoiceProps) {
  const { isAuthenticated, isLoading, user, getAccessTokenSilently } = useAuth0()
  const [captions, setCaptions] = useState(false)
  const language = props.language || 'en-US'
  const nativeUsbQa = nativeVoiceUsbQaEnabled(import.meta.env.MODE, import.meta.env.PDAO_VOICE_USB_QA, Capacitor.getPlatform())
  const origin = typeof window === 'undefined' ? undefined
    : trustedVoiceOrigin(window.PDAO_CONFIG.voice?.origin, window.location.origin, import.meta.env.DEV, nativeUsbQa)
  const availability = directVoiceAvailability({
    origin, authenticated: Boolean(isAuthenticated && user?.sub), authLoading: isLoading,
    signInAvailable: Boolean(props.onSignIn), language, researchActive: props.researchActive,
    audioAvailable: typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof window !== 'undefined' && Boolean(window.AudioContext) &&
      typeof AudioWorkletNode !== 'undefined' && typeof WebSocket !== 'undefined',
  })
  const owner = JSON.stringify([user?.iss, user?.sub, props.scopeKey])
  const allowed = availability.kind === 'ready' && !props.disabled
  const notify = useRef(props.onActiveChange)
  notify.current = props.onActiveChange
  const maxOrder = props.policy?.maxOrderUsd, dailyBudget = props.policy?.dailyBudgetUsd
  const session = useMemo(() => createDirectVoiceSession({
    allowed, origin: origin ?? '', role: props.role, language,
    policy: props.role === 'bot' ? { maxOrderUsd: maxOrder, dailyBudgetUsd: dailyBudget } : undefined,
    getToken: options => getAccessTokenSilently(options),
    onActiveChange: active => notify.current?.(active),
  }), [allowed, origin, props.role, language, owner, maxOrder, dailyBudget, getAccessTokenSilently])
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const activity = useSyncExternalStore(subscribeVoiceActivity, getVoiceActivity, () => null)
  useEffect(() => {
    const stop = () => session.stop()
    const onHide = () => { if (document.hidden) stop() }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') stop() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', stop)
    window.addEventListener('keydown', onKey)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('keydown', onKey)
    }
  }, [session])
  const elsewhere = activity !== null && snapshot.phase === 'idle'
  return <LiveVoiceControls availability={elsewhere && availability.kind === 'ready'
    ? { kind: 'unavailable', message: 'Finish the other voice session before starting Talk.' } : availability}
    snapshot={snapshot} language={language} captions={captions} disabled={props.disabled}
    onStart={() => { void session.start(captions) }} onStop={() => session.stop()}
    onSignIn={props.onSignIn} onLanguageChange={props.onLanguageChange}
    onCaptionsChange={enabled => { setCaptions(enabled); session.clearCaptions() }} />
}
