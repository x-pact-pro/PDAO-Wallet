import {
  DEFAULT_VOICE_LANGUAGE, MAX_VOICE_PLAYBACK, MAX_VOICE_TRANSCRIPT,
  normalizeVoiceLanguage, voiceError, VoiceInteractionError, type VoiceAdapter,
} from './voiceInteraction'
import { reserveVoiceActivity } from './voiceActivity'

export const VOICE_CONVERSATION_LIMITS = Object.freeze({
  replyMs: 60_000, listenMs: 60_000,
  playbackMs: 180_000, availabilityMs: 4000, cooldownMs: 750, silenceBackoffMs: 1500,
})
export type VoiceConversationPhase = 'idle' | 'checking' | 'listening' | 'thinking' |
  'speaking' | 'waiting' | 'stopping' | 'error'
export type VoiceConversationState = {
  phase: VoiceConversationPhase
  active: boolean
  turns: number
  message: string
  error: string
  needsStop: boolean
}
export type VoiceTurn = (text: string, signal: AbortSignal) => Promise<string>
type Session = {
  language: string
  abort: AbortController
  operation?: AbortController
  kind?: 'input' | 'output' | 'turn'
  finishing?: Promise<void>
  interruption?: Promise<void>
  turns: number
  silence: number
  lastReply: string
  release?: () => void
}
const initial = (): VoiceConversationState =>
  ({ phase: 'idle', active: false, turns: 0, message: '', error: '', needsStop: false })

function cancelled() { return new VoiceInteractionError('cancelled') }
function bounded<T>(work: () => Promise<T>, control: AbortController, duration: number): Promise<T> {
  if (control.signal.aborted) return Promise.reject(cancelled())
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout)
      control.signal.removeEventListener('abort', onAbort)
    }
    const success = (value: T) => { cleanup(); resolve(value) }
    const failure = (reason: unknown) => { cleanup(); reject(reason) }
    const onAbort = () => failure(cancelled())
    const timeout = setTimeout(() => {
      failure(new VoiceInteractionError('timeout'))
      control.abort()
    }, duration)
    control.signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(() => {
      if (control.signal.aborted) throw cancelled()
      return work()
    }).then(success, failure)
    // Both late success and late rejection are consumed even if abort wins.
  })
}
function pause(duration: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(cancelled()) }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort); resolve()
    }, duration)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
/* eslint-disable no-control-regex -- Speech must be bounded plain text. */
function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    throw new VoiceInteractionError('invalid_text')
  return value.trim()
}
const comparable = (value: string) => value.toLocaleLowerCase('en-US').replace(/[\s.!?,;:]+/g, ' ').trim()

/** Explicitly started conversation with bounded operations and no automatic submission retries. */
export function createVoiceConversation(adapter: VoiceAdapter, onTurn: VoiceTurn) {
  let state = initial(), current: Session | undefined, disposed = false
  let stopDebt: Session | undefined
  const listeners = new Set<() => void>()
  const publish = (next: Partial<VoiceConversationState>) => {
    state = { ...state, ...next }
    if (!disposed) listeners.forEach(listener => listener())
  }
  const alive = (session: Session) => !disposed && current === session && !session.abort.signal.aborted
  const release = (session: Session) => {
    session.release?.()
    if (current === session) current = undefined
  }
  const halt = () => adapter.stop().catch(() => { throw new VoiceInteractionError('stop_failed') })
  function finish(session: Session, message: string, error = '', needsStop = false): Promise<void> {
    if (session.finishing) return session.finishing
    session.abort.abort()
    session.operation?.abort()
    publish({ phase: 'stopping', message: 'Stopping…', error: '', active: true })
    session.finishing = (async () => {
      if (session.kind === 'input' || session.kind === 'output') {
        try { await halt() } catch {
          needsStop = true; error = new VoiceInteractionError('stop_failed').message
        }
      }
      if (needsStop) { stopDebt = session; current = undefined }
      else release(session)
      publish({
        phase: error ? 'error' : 'idle', active: false, turns: session.turns,
        message, error, needsStop,
      })
    })()
    return session.finishing
  }
  async function step<T>(session: Session, kind: Session['kind'], duration: number,
    work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!alive(session)) throw cancelled()
    const operation = new AbortController()
    session.operation = operation; session.kind = kind
    const abort = () => operation.abort()
    session.abort.signal.addEventListener('abort', abort, { once: true })
    try {
      return await bounded(() => work(operation.signal), operation, duration)
    } finally { session.abort.signal.removeEventListener('abort', abort) }
  }
  async function run(session: Session) {
    try {
      const availability = await step(session, undefined, VOICE_CONVERSATION_LIMITS.availabilityMs,
        () => adapter.availability(session.language))
      if (!alive(session)) return
      if (!availability.input.available || !availability.output.available)
        throw new VoiceInteractionError('unavailable')
      while (alive(session)) {
        publish({ phase: 'listening', message: 'Listening…' })
        let question: string
        try {
          question = text(await step(session, 'input', VOICE_CONVERSATION_LIMITS.listenMs,
            signal => adapter.recognize(session.language, signal)), MAX_VOICE_TRANSCRIPT)
        } catch (error) {
          if (!alive(session)) return
          if (voiceError(error).code !== 'no_speech') throw error
          // Await the failed input's actual stop before a single delayed retry.
          await halt()
          session.kind = undefined; session.operation = undefined
          if (++session.silence >= 2) {
            await finish(session, 'Conversation stopped after silence. Tap Talk when you’re ready.')
            return
          }
          publish({ phase: 'waiting', message: 'No speech heard. Listening again shortly…' })
          await pause(VOICE_CONVERSATION_LIMITS.silenceBackoffMs, session.abort.signal)
          continue
        }
        if (!alive(session)) return
        session.kind = undefined; session.operation = undefined; session.silence = 0
        if (comparable(question) === comparable(session.lastReply)) {
          await finish(session, 'Possible playback feedback detected. Conversation stopped; tap Talk to continue.')
          return
        }
        publish({ phase: 'thinking', message: 'Thinking…' })
        let answer: string
        try {
          answer = text(await step(session, 'turn', VOICE_CONVERSATION_LIMITS.replyMs,
            signal => onTurn(question, signal)), MAX_VOICE_PLAYBACK)
        } catch (error) {
          if (!alive(session)) return
          const timeout = voiceError(error).code === 'timeout'
          await finish(session, '', timeout
            ? 'The reply timed out. Conversation stopped; try Talk again or use text.'
            : 'The reply could not be completed or read aloud. Conversation stopped; use the chat or try Talk again.')
          return
        }
        if (!alive(session)) return
        session.kind = undefined; session.operation = undefined
        session.lastReply = answer
        session.turns++
        publish({ phase: 'speaking', message: 'Speaking…', turns: session.turns })
        try {
          await step(session, 'output', VOICE_CONVERSATION_LIMITS.playbackMs,
            signal => adapter.speak(session.language, answer, signal))
        } catch (error) {
          if (!alive(session)) return
          if (!session.interruption) throw error
          await session.interruption
        }
        if (!alive(session)) return
        session.interruption = undefined; session.kind = undefined; session.operation = undefined
        // Never arm recognition while TTS is pending, or immediately on its end.
        publish({ phase: 'waiting', message: 'Ready for your next turn…' })
        await pause(VOICE_CONVERSATION_LIMITS.cooldownMs, session.abort.signal)
      }
    } catch (error) {
      if (!alive(session)) return
      const failure = voiceError(error)
      // A busy rejection did not acquire hardware; cleanup must not cancel it.
      if (failure.code === 'busy' || failure.code === 'stop_failed') session.kind = undefined
      await finish(session, '', failure.message, failure.code === 'busy' || failure.code === 'stop_failed')
    }
  }
  async function stop() {
    if (current) await finish(current, 'Conversation stopped.')
    else if (stopDebt) {
      publish({ phase: 'stopping', active: true })
      try {
        await halt()
        release(stopDebt); stopDebt = undefined
        publish({ phase: 'idle', active: false, needsStop: false, error: '', message: 'Voice request cancelled.' })
      } catch { publish({ phase: 'error', active: false, error: new VoiceInteractionError('stop_failed').message }) }
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    start(language = DEFAULT_VOICE_LANGUAGE) {
      if (disposed || current || state.needsStop) return false
      let normalized: string
      try { normalized = normalizeVoiceLanguage(language) } catch (error) {
        publish({ phase: 'error', error: voiceError(error).message }); return false
      }
      const session: Session = {
        language: normalized, abort: new AbortController(), turns: 0, silence: 0,
        lastReply: '',
      }
      const lease = reserveVoiceActivity('conversation', async () => {
        await stop()
        if (state.needsStop) throw new VoiceInteractionError('stop_failed')
      })
      if (!lease) {
        publish({ phase: 'error', error: 'Voice is active elsewhere. Stop it before starting here.' })
        return false
      }
      session.release = lease; current = session
      publish({ ...initial(), phase: 'checking', message: 'Checking voice…', active: true })
      void run(session)
      return true
    },
    stop,
    async interrupt() {
      const session = current
      if (!session || !alive(session) || state.phase !== 'speaking' || session.interruption) return
      publish({ phase: 'stopping', message: 'Interrupting reply…' })
      session.operation?.abort()
      session.interruption = halt()
      // run() also awaits this promise before it can start another recording.
      try { await session.interruption } catch { /* run reports the failed stop */ }
    },
    dispose() {
      disposed = true; listeners.clear()
      if (current) void finish(current, 'Conversation stopped.')
    },
  }
}
