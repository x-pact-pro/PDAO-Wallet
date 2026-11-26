import { copyVoiceQuote, LIVE_VOICE_AUDIENCE, runLiveVoice, VOICE_QUOTE_EXPIRED, voiceQuoteIsCurrent, type LiveVoiceState } from './liveVoice'
import type { ReviewedVoiceQuote } from './reviewedVoiceQuote'
import { reserveVoiceActivity } from './voiceActivity'

export const DIRECT_VOICE_LANGUAGES = [
  ['en-US', 'English'], ['fr-FR', 'Français'], ['it-IT', 'Italiano'], ['de-DE', 'Deutsch'],
  ['es-ES', 'Español'], ['pt-BR', 'Português'], ['hi-IN', 'हिन्दी'],
] as const

export type DirectVoiceAvailability = { kind: 'ready' | 'signin' | 'unavailable'; message: string }
export function directVoiceAvailability(options: {
  origin?: string; authenticated: boolean; authLoading: boolean; signInAvailable: boolean
  language: string; researchActive: boolean; audioAvailable: boolean
  quote?: Readonly<ReviewedVoiceQuote>
}): DirectVoiceAvailability {
  if (!options.origin) return { kind: 'unavailable', message: 'Direct voice is not configured in this release.' }
  if (options.quote && !voiceQuoteIsCurrent(options.quote)) return { kind: 'unavailable', message: VOICE_QUOTE_EXPIRED }
  if (!options.authenticated && !options.signInAvailable) {
    return { kind: 'signin', message: 'Sign-in for Talk is unavailable in this release.' }
  }
  if (options.authLoading) return { kind: 'unavailable', message: 'Checking your account for Talk…' }
  if (!options.authenticated) return { kind: 'signin', message: options.signInAvailable
    ? 'Sign in to start a direct audio conversation.' : 'Sign-in for Talk is unavailable in this release.' }
  if (!/^(?:en|fr|it|de|es|pt|hi)(?:-[A-Z]{2})?$/.test(options.language)) {
    return { kind: 'unavailable', message: 'Choose a supported Talk language in Voice options.' }
  }
  if (options.researchActive) return { kind: 'unavailable', message: 'Turn off Search the web to use Talk. Text search remains available.' }
  if (!options.audioAvailable) return { kind: 'unavailable', message: 'This device needs microphone access and Web Audio for Talk.' }
  return { kind: 'ready', message: 'Direct audio conversation' }
}

type LiveOptions = Parameters<typeof runLiveVoice>[0]
export type DirectVoiceSnapshot = {
  phase: 'idle' | 'stopping' | LiveVoiceState
  error?: { authorize: boolean; message: string }
  captions: { role: 'user' | 'assistant'; text: string }[]
}

function publicError(reason: unknown): NonNullable<DirectVoiceSnapshot['error']> {
  const message = reason instanceof Error ? reason.message : ''
  if (message === 'Sign in to use live voice.') {
    return { authorize: true, message: 'Authorize your account to use Talk. No microphone session will resume automatically.' }
  }
  const messages = new Map([
    [VOICE_QUOTE_EXPIRED, VOICE_QUOTE_EXPIRED],
    ['Allow microphone access to start live voice.', 'Allow microphone access to start Talk.'],
    ['The microphone was disconnected.', 'The microphone was disconnected. Check it and try Talk again.'],
    ['Live voice usage limit reached.', 'Your voice usage limit has been reached. Text remains available.'],
    ['The live voice service is unavailable.', 'The direct voice service is unavailable. Try again later.'],
    ['The live voice service took too long to connect.', 'The voice service took too long to connect. Try again.'],
    ['The connection is too slow for live voice.', 'The connection is too slow for Talk. Try again on a stronger connection.'],
    ['The live voice connection closed.', 'The voice connection ended. Start Talk again when ready.'],
  ])
  return { authorize: false, message: messages.get(message) ?? 'Talk could not continue. Try again when ready.' }
}

/** Owns one direct PCM transport. There is deliberately no transcript/onTurn adapter. */
export function createDirectVoiceSession(options: {
  allowed: boolean
  origin: string
  role: LiveOptions['role']
  language: string
  policy?: LiveOptions['policy']
  quote?: LiveOptions['quote']
  getToken: (options: { authorizationParams: { audience: string } }) => Promise<string | undefined>
  onActiveChange?: (active: boolean) => void
  run?: typeof runLiveVoice
}) {
  const quote = options.quote ? copyVoiceQuote(options.quote) : undefined
  let snapshot: DirectVoiceSnapshot = { phase: 'idle', captions: [] }
  let current: AbortController | undefined
  const listeners = new Set<() => void>()
  const publish = (next: DirectVoiceSnapshot) => { snapshot = next; listeners.forEach(fn => fn()) }
  const stop = () => {
    if (!current || current.signal.aborted) return
    current.abort()
    publish({ ...snapshot, phase: 'stopping' })
  }
  return {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    getSnapshot: () => snapshot,
    stop,
    clearCaptions() { publish({ ...snapshot, captions: [] }) },
    async start(captions = false) {
      if (!options.allowed || current) return
      if (quote && !voiceQuoteIsCurrent(quote)) {
        publish({ phase: 'idle', captions: [], error: publicError(new Error(VOICE_QUOTE_EXPIRED)) })
        return
      }
      const controller = new AbortController()
      const release = reserveVoiceActivity('conversation', async () => stop())
      if (!release) {
        publish({ phase: 'idle', captions: [], error: { authorize: false, message: 'Finish the other voice session first.' } })
        return
      }
      current = controller
      publish({ phase: 'connecting', captions: [] })
      options.onActiveChange?.(true)
      const valid = () => current === controller && !controller.signal.aborted
      try {
        await (options.run ?? runLiveVoice)({
          origin: options.origin, role: options.role, language: options.language, policy: options.policy,
          ...(quote ? { quote } : {}),
          signal: controller.signal,
          token: async () => {
            controller.signal.throwIfAborted()
            if (quote && !voiceQuoteIsCurrent(quote)) throw new Error(VOICE_QUOTE_EXPIRED)
            let token: string | undefined
            try {
              token = await options.getToken({ authorizationParams: { audience: LIVE_VOICE_AUDIENCE } })
            } catch (reason) {
              const code = reason && typeof reason === 'object' && 'error' in reason ? reason.error : ''
              if (['login_required', 'consent_required', 'interaction_required'].includes(String(code))) {
                throw new Error('Sign in to use live voice.')
              }
              throw new Error('Account access is unavailable.')
            }
            controller.signal.throwIfAborted()
            if (quote && !voiceQuoteIsCurrent(quote)) throw new Error(VOICE_QUOTE_EXPIRED)
            if (!token) throw new Error('Sign in to use live voice.')
            return token
          },
          onState: phase => { if (valid()) publish({ ...snapshot, phase }) },
          onCaption: captions ? (role, text) => {
            if (valid()) publish({ ...snapshot, captions: [...snapshot.captions.slice(-11), { role, text: text.slice(0, 6000) }] })
          } : undefined,
        })
      } catch (reason) {
        if (valid()) publish({ ...snapshot, error: publicError(reason),
          ...(reason instanceof Error && reason.message === VOICE_QUOTE_EXPIRED ? { captions: [] } : {}) })
      } finally {
        release()
        if (current === controller) {
          current = undefined
          publish({ ...snapshot, phase: 'idle' })
          options.onActiveChange?.(false)
        }
      }
    },
  }
}
