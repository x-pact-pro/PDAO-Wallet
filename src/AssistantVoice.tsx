import { useAuth0 } from '@auth0/auth0-react'
import { AudioLines, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import VoiceConversation, { type VoiceConversationProps } from './VoiceConversation'
import { LIVE_VOICE_AUDIENCE, runLiveVoice, trustedVoiceOrigin, type LiveVoiceRole, type LiveVoiceState, type VoicePolicy } from './lib/liveVoice'
import { reserveVoiceActivity } from './lib/voiceActivity'

type Props = VoiceConversationProps & {
  role: LiveVoiceRole
  policy?: VoicePolicy
  researchActive: boolean
}

export default function AssistantVoice(props: Props) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const origin = trustedVoiceOrigin(window.PDAO_CONFIG.voice?.origin, window.location.origin, import.meta.env.DEV)
  const supported = ['en', 'fr', 'it', 'de', 'es', 'pt', 'hi'].includes((props.language || 'en-US').split('-')[0].toLowerCase())
  const canStream = Boolean(origin && isAuthenticated && supported && !props.researchActive)
  const [deviceMode, setDeviceMode] = useState(false)
  const [captions, setCaptions] = useState(false)
  const [lines, setLines] = useState<{ role: string; text: string }[]>([])
  const [state, setState] = useState<LiveVoiceState | null>(null)
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  const notify = useRef(props.onActiveChange)
  notify.current = props.onActiveChange
  const stop = () => active.current?.abort()
  useEffect(() => {
    setLines([]); setError('')
    const onHide = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', stop)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', stop)
    }
  }, [props.scopeKey, props.language, canStream])
  useEffect(() => { if (props.disabled) stop() }, [props.disabled])
  const start = async () => {
    if (!canStream || !origin || props.disabled || active.current) return
    const controller = new AbortController()
    const release = reserveVoiceActivity('conversation', async () => controller.abort())
    if (!release) { setError('Finish the other voice session first.'); return }
    active.current = controller
    notify.current?.(true)
    setError(''); setState('connecting'); setLines([])
    try {
      await runLiveVoice({
        origin, role: props.role, policy: props.policy, signal: controller.signal,
        language: props.language || 'en-US',
        token: async () => {
          const token = await getAccessTokenSilently({ authorizationParams: { audience: LIVE_VOICE_AUDIENCE } })
          if (!token) throw new Error('Sign in to use live voice.')
          return token
        },
        onState: setState,
        onCaption: captions ? (role, text) => setLines(previous => [...previous.slice(-11), { role, text }]) : undefined,
      })
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Live voice could not connect.')
    } finally {
      release()
      if (active.current === controller) { active.current = null; setState(null); notify.current?.(false) }
    }
  }
  if (!canStream || deviceMode) return <>
    <VoiceConversation {...props} />
    {canStream && <button type="button" className="text-action" onClick={() => setDeviceMode(false)}>Use direct audio</button>}
  </>
  return <section className="voice-conversation" aria-label="Direct voice conversation">
    <div className="voice-conversation-actions">
      {state ? <button type="button" className="button-secondary" onClick={stop}><Square size={15} />Stop conversation</button>
        : <button type="button" className="button-primary" disabled={props.disabled} onClick={() => void start()}><AudioLines size={16} />Talk</button>}
      <span role="status">{state === 'speaking' ? 'Speaking · interrupt anytime' : state === 'listening' ? 'Listening' : state === 'connecting' ? 'Connecting…' : 'Direct audio'}</span>
    </div>
    {!state && <p>Talk streams your microphone to PrivateDAO and Amazon Bedrock. Stop at any time.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <details><summary>Voice options</summary>
      <label><input type="checkbox" disabled={Boolean(state)} checked={captions}
        onChange={event => { setCaptions(event.target.checked); setLines([]) }} /> Show live captions</label>
      <button type="button" className="text-action" disabled={Boolean(state)} onClick={() => setDeviceMode(true)}>Use device speech</button>
    </details>
    {captions && lines.length > 0 && <div role="log" aria-label="Live captions">
      {lines.map((line, index) => <p key={index} dir="auto"><b>{line.role === 'user' ? 'You' : 'PDAO'}</b> {line.text}</p>)}
    </div>}
  </section>
}
