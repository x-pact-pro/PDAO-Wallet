import { useAuth0 } from '@auth0/auth0-react'
import { Capacitor } from '@capacitor/core'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import LiveVoiceControls from './LiveVoiceControls'
import { createDirectVoiceSession, directVoiceAvailability } from './lib/directVoiceSession'
import { copyBotVoicePolicy, copyVoiceQuote, nativeVoiceUsbQaEnabled, trustedVoiceOrigin, voiceQuoteIsCurrent, type LiveVoiceRole, type VoicePolicy } from './lib/liveVoice'
import type { ReviewedVoiceQuote } from './lib/reviewedVoiceQuote'
import { getVoiceActivity, subscribeVoiceActivity } from './lib/voiceActivity'

export type AssistantVoiceProps = {
  role: LiveVoiceRole
  scopeKey: string
  language?: string
  policy?: VoicePolicy
  quote?: Readonly<ReviewedVoiceQuote>
  researchActive: boolean
  disabled?: boolean
  onActiveChange?: (active: boolean) => void
  onSignIn?: () => void
  onLanguageChange?: (locale: string) => void
}

export default function AssistantVoice(props: AssistantVoiceProps) {
  const { isAuthenticated, isLoading, user, getAccessTokenSilently } = useAuth0()
  const [captions, setCaptions] = useState(false)
  const [, refreshQuoteAvailability] = useState(0)
  const quoteKey = props.quote ? JSON.stringify(copyVoiceQuote(props.quote)) : undefined
  const quote = useMemo(() => quoteKey ? Object.freeze(JSON.parse(quoteKey) as ReviewedVoiceQuote) : undefined, [quoteKey])
  const language = props.language || 'en-US'
  const nativeUsbQa = nativeVoiceUsbQaEnabled(import.meta.env.MODE, import.meta.env.PDAO_VOICE_USB_QA, Capacitor.getPlatform())
  const origin = typeof window === 'undefined' ? undefined
    : trustedVoiceOrigin(window.PDAO_CONFIG.voice?.origin, window.location.origin, import.meta.env.DEV, nativeUsbQa)
  const policy = props.role === 'bot' ? copyBotVoicePolicy(props.policy ?? {}) : undefined
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  const availability = directVoiceAvailability({
    origin, authenticated: Boolean(isAuthenticated && user?.sub), authLoading: isLoading,
    signInAvailable: Boolean(props.onSignIn), language, researchActive: props.researchActive, quote,
    audioAvailable: !nativeAndroid && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof window !== 'undefined' && Boolean(window.AudioContext) &&
      typeof AudioWorkletNode !== 'undefined' && typeof WebSocket !== 'undefined',
  })
  const owner = JSON.stringify([user?.iss, user?.sub, props.scopeKey])
  const allowed = availability.kind === 'ready' && !props.disabled
  const notify = useRef(props.onActiveChange)
  notify.current = props.onActiveChange
  // Compare the wire values so that an identical form rerender keeps the current conversation.
  const policyKey = JSON.stringify(policy)
  const session = useMemo(() => createDirectVoiceSession({
    allowed, origin: origin ?? '', role: props.role, language,
    policy: policyKey ? JSON.parse(policyKey) as VoicePolicy : undefined,
    quote,
    getToken: options => getAccessTokenSilently(options),
    onActiveChange: active => notify.current?.(active),
  }), [allowed, origin, props.role, language, owner, policyKey, getAccessTokenSilently, quote])
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const activity = useSyncExternalStore(subscribeVoiceActivity, getVoiceActivity, () => null)
  // Replacing a policy, quote, account or route stops its audio before the next controls paint.
  useLayoutEffect(() => {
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
  useEffect(() => {
    if (!quote) return
    const expire = () => {
      session.stop()
      refreshQuoteAvailability(value => value + 1)
    }
    // The quote may cross its deadline between render and effect installation.
    if (!voiceQuoteIsCurrent(quote)) {
      if (allowed) expire()
      return
    }
    const timer = setTimeout(expire, Math.max(0, quote.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [quote, session, allowed])
  const elsewhere = activity !== null && snapshot.phase === 'idle'
  if (availability.kind === 'ready' && policy?.planning) {
    availability.message = policy.planning.status === 'saved'
      ? 'Talk shares your saved planning settings.' : 'Talk shares your unsaved planning draft.'
  }
  if (nativeAndroid) return null
  return <LiveVoiceControls availability={elsewhere && availability.kind === 'ready'
    ? { kind: 'unavailable', message: 'Finish the other voice session before starting Talk.' } : availability}
    snapshot={snapshot} language={language} captions={captions} disabled={props.disabled} quoteShared={Boolean(quote)}
    onStart={() => { void session.start(captions) }} onStop={() => session.stop()}
    onSignIn={props.onSignIn} onLanguageChange={props.onLanguageChange}
    onCaptionsChange={enabled => { setCaptions(enabled); session.clearCaptions() }} />
}
