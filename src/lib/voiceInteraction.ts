import { Capacitor, registerPlugin } from '@capacitor/core'

export const DEFAULT_VOICE_LANGUAGE = 'en-US'
export const MAX_VOICE_TRANSCRIPT = 1200
export const MAX_VOICE_PLAYBACK = 6000
export type VoiceErrorCode = 'unsupported' | 'unavailable' | 'language_unavailable' | 'invalid_language' |
  'permission_denied' | 'microphone_unavailable' | 'provider_unavailable' | 'no_speech' |
  'cancelled' | 'timeout' | 'busy' | 'invalid_text' | 'failed' | 'stop_failed'
const messages: Record<VoiceErrorCode, string> = {
  unsupported: 'This speech API is not supported in this environment. You can still type your message.',
  unavailable: 'The speech service is not available. Check device services or installed voices, then refresh availability.',
  language_unavailable: 'A speech voice or recognition service for this language is unavailable. Choose another language or install language support.',
  invalid_language: 'Enter a valid language tag, such as ar-EG or en-US.',
  permission_denied: 'Speech access was denied or blocked. Check microphone permission and browser or device policy before retrying.',
  microphone_unavailable: 'No usable microphone was found. Check your microphone and device settings.',
  provider_unavailable: 'The speech provider could not be reached. Check connectivity or type your message.',
  no_speech: 'No speech was recognized. Start a new recording or type your message.',
  cancelled: 'Voice operation cancelled.',
  timeout: 'The voice operation timed out. Try a shorter utterance or shorter playback text.',
  busy: 'Another voice operation is active or still stopping. Stop voice before trying again.',
  invalid_text: 'The voice text is empty, invalid or too long. Use a shorter plain-text message.',
  failed: 'The speech service could not complete this request. Retry or use text.',
  stop_failed: 'The device did not confirm that voice stopped. Retry Stop voice before starting another operation.',
}
export class VoiceInteractionError extends Error {
  readonly code: VoiceErrorCode
  constructor(code: VoiceErrorCode) { super(messages[code]); this.name = 'VoiceInteractionError'; this.code = code }
}
export function normalizeVoiceLanguage(value: string): string {
  try {
    if (typeof value !== 'string' || value.trim().length > 63 || !value.trim()) throw new Error()
    const [language] = Intl.getCanonicalLocales(value.trim())
    if (!language) throw new Error()
    return language
  } catch { throw new VoiceInteractionError('invalid_language') }
}
export function voiceError(error: unknown): VoiceInteractionError {
  if (error instanceof VoiceInteractionError) return error
  const detail = error && typeof error === 'object'
    ? error as { code?: string; error?: string; name?: string; message?: string } : {}
  const nativeMessage = ['busy', 'invalid_text', 'unsupported', 'too_long'].includes(detail.message ?? '') ? detail.message : undefined
  const code = String(detail.error ?? detail.code ?? nativeMessage ?? detail.name ?? '').toLowerCase().replaceAll('_', '-')
  if (code === 'busy') return new VoiceInteractionError('busy')
  if (code === 'unsupported') return new VoiceInteractionError('unsupported')
  if (['invalid-text', 'too-long', 'text-too-long'].includes(code)) return new VoiceInteractionError('invalid_text')
  if (['aborted', 'aborterror', 'cancelled', 'canceled', 'interrupted'].includes(code)) return new VoiceInteractionError('cancelled')
  if (['not-allowed', 'service-not-allowed', 'permission-denied', 'securityerror', 'notallowederror'].includes(code)) return new VoiceInteractionError('permission_denied')
  if (['audio-capture', 'microphone-unavailable'].includes(code)) return new VoiceInteractionError('microphone_unavailable')
  if (['network', 'provider-unavailable'].includes(code)) return new VoiceInteractionError('provider_unavailable')
  if (code === 'no-speech') return new VoiceInteractionError('no_speech')
  if (['language-not-supported', 'language-unavailable', 'voice-unavailable'].includes(code)) return new VoiceInteractionError('language_unavailable')
  if (['unimplemented', 'unavailable', 'synthesis-unavailable'].includes(code)) return new VoiceInteractionError('unavailable')
  return new VoiceInteractionError('failed')
}
/* eslint-disable no-control-regex -- Reject non-text controls in speech-provider output. */
function checkedText(value: unknown, max: number) {
  // Speech is plain text. No HTML/SSML evaluation and no model submission.
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    throw new VoiceInteractionError('invalid_text')
  return value.trim()
}
function checkedPlayback(value: unknown) {
  const text = checkedText(value, MAX_VOICE_PLAYBACK)
  // Some browser engines accept SSML. This component accepts plain text only,
  // never XML instructions or externally referenced audio from a model response.
  if (/<(?:[!?]|\/?[A-Za-z][^>]*>)/.test(text)) throw new VoiceInteractionError('invalid_text')
  return text
}

export type VoiceCapability = {
  supported: boolean
  available: boolean
  languageSupport: 'unknown' | 'exact' | 'related' | 'missing'
  description: string
  voiceLanguage?: string
}
export type VoiceAvailability = { platform: 'browser' | 'android'; input: VoiceCapability; output: VoiceCapability }
export type VoiceAdapter = {
  availability(language: string): Promise<VoiceAvailability>
  recognize(language: string, signal: AbortSignal): Promise<string>
  speak(language: string, text: string, signal: AbortSignal): Promise<void>
  stop(): Promise<void>
  subscribeAvailability(listener: () => void): () => void
}
export interface PdaoVoicePlugin {
  recognize(options: { language: string }): Promise<{ text: string }>
  speak(options: { language: string; text: string }): Promise<void>
  stop(): Promise<void>
  availability(): Promise<{ input: boolean; output: boolean }>
}

type Work<T> = {
  start(resolve: (value: T) => void, reject: (error: unknown) => void): void
  halt(): void | Promise<void>
  detach(): void
}
/** A single hardware request, no queue. Late device/browser callbacks cannot publish after abort. */
function createRunner() {
  let active: { cancel(): Promise<void> } | undefined
  return {
    stop: () => active?.cancel() ?? Promise.resolve(),
    run<T>(signal: AbortSignal, duration: number, work: Work<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(new VoiceInteractionError('cancelled'))
      if (active) return Promise.reject(new VoiceInteractionError('busy'))
      return new Promise<T>((resolve, reject) => {
        let finished = false, stopping: Promise<void> | undefined
        const detach = () => {
          clearTimeout(timer); signal.removeEventListener('abort', onAbort); work.detach()
        }
        const settle = (error?: unknown, value?: T) => {
          if (finished) return
          if (error) { void cancel(voiceError(error).code).catch(() => {}); return }
          finished = true; detach()
          if (active === request) active = undefined
          resolve(value!)
        }
        const cancel = (reason: VoiceErrorCode = 'cancelled'): Promise<void> => {
          if (stopping) return stopping
          if (!finished) { finished = true; detach(); reject(new VoiceInteractionError(reason)) }
          let timerId: ReturnType<typeof setTimeout>
          // Keep the reservation if stopping fails: do not overlap unknown device work.
          stopping = Promise.race([
            Promise.resolve().then(() => work.halt()),
            new Promise<never>((_resolve, fail) => { timerId = setTimeout(() => fail(new VoiceInteractionError('stop_failed')), 5000) }),
          ]).then(() => { if (active === request) active = undefined })
            .catch(() => { throw new VoiceInteractionError('stop_failed') })
            .finally(() => { clearTimeout(timerId); stopping = undefined })
          return stopping
        }
        const request = { cancel: () => cancel() }
        const onAbort = () => { void cancel().catch(() => {}) }
        const timer = setTimeout(() => { void cancel('timeout').catch(() => {}) }, duration)
        active = request
        signal.addEventListener('abort', onAbort, { once: true })
        try { work.start(value => settle(undefined, value), error => settle(error)) }
        catch (error) {
          // A throwing start must also close/release any partially opened device request.
          const failure = voiceError(error)
          void cancel(failure.code).catch(() => {})
        }
      })
    },
  }
}

type RecognitionResult = { isFinal: boolean; length: number; [index: number]: { transcript: string } }
export interface BrowserRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  abort(): void
}
export type BrowserVoiceEnvironment = {
  isSecureContext?: boolean
  SpeechRecognition?: new () => BrowserRecognition
  webkitSpeechRecognition?: new () => BrowserRecognition
  speechSynthesis?: Pick<SpeechSynthesis, 'getVoices' | 'speak' | 'cancel' | 'addEventListener' | 'removeEventListener'>
  SpeechSynthesisUtterance?: new (text: string) => SpeechSynthesisUtterance
}
function chooseVoice(voices: SpeechSynthesisVoice[], language: string) {
  const normalized = voices.flatMap(voice => {
    try { return [{ voice, language: normalizeVoiceLanguage(voice.lang) }] } catch { return [] }
  })
  return normalized.find(item => item.language === language) ??
    normalized.find(item => item.language.split('-')[0] === language.split('-')[0])
}
const capability = (supported: boolean, available: boolean, description: string): VoiceCapability =>
  ({ supported, available, description, languageSupport: 'unknown' })

export function createBrowserVoiceAdapter(environment: BrowserVoiceEnvironment): VoiceAdapter {
  const runner = createRunner()
  const recognition = environment.SpeechRecognition ?? environment.webkitSpeechRecognition
  const synthesis = environment.speechSynthesis
  const Utterance = environment.SpeechSynthesisUtterance
  return {
    async availability(value) {
      const language = normalizeVoiceLanguage(value)
      const input = capability(Boolean(recognition), Boolean(recognition) && environment.isSecureContext === true,
        !recognition ? 'Speech input API is not supported here. Type your message.'
          : environment.isSecureContext !== true ? 'Speech input needs a secure browser context.'
            : 'Speech input API is supported. Permission, microphone, provider and language availability are checked when you start.')
      const output = capability(Boolean(synthesis && Utterance), false, 'Speech output API is not supported here.')
      if (synthesis && Utterance) {
        const voices = synthesis.getVoices(), selected = chooseVoice(voices, language)
        output.available = Boolean(selected)
        output.languageSupport = selected ? selected.language === language ? 'exact' : 'related' : voices.length ? 'missing' : 'unknown'
        output.voiceLanguage = selected?.language
        output.description = selected
          ? `Voice listed for ${selected.language}${selected.language !== language ? `; a related voice for requested ${language}` : ''}. Playback still depends on the speech service.`
          : voices.length ? 'No listed voice matches this language. Choose another language or install a voice.'
            : 'Speech output API is supported, but its voice list is not ready or no voices are installed. Refresh availability.'
      }
      return { platform: 'browser', input, output }
    },
    async recognize(value, signal) {
      const language = normalizeVoiceLanguage(value)
      if (!recognition) throw new VoiceInteractionError('unsupported')
      if (environment.isSecureContext !== true) throw new VoiceInteractionError('unavailable')
      const instance = new recognition()
      instance.lang = language; instance.continuous = false; instance.interimResults = false; instance.maxAlternatives = 1
      let transcript = ''
      return runner.run(signal, 60_000, {
        start(resolve, reject) {
          instance.onresult = event => {
            try {
              const final = Array.from(event.results).filter(result => result.isFinal)
              if (final.length) transcript = checkedText(final.map(result => result[0]?.transcript ?? '').join(' '), MAX_VOICE_TRANSCRIPT)
            } catch (error) { reject(error) }
          }
          instance.onerror = event => reject(event)
          instance.onend = () => transcript ? resolve(transcript) : reject(new VoiceInteractionError('no_speech'))
          instance.start()
        },
        halt: () => instance.abort(),
        detach: () => { instance.onresult = null; instance.onerror = null; instance.onend = null },
      })
    },
    async speak(value, text, signal) {
      const language = normalizeVoiceLanguage(value), content = checkedPlayback(text)
      if (!synthesis || !Utterance) throw new VoiceInteractionError('unsupported')
      const selected = chooseVoice(synthesis.getVoices(), language)
      if (!selected) throw new VoiceInteractionError('language_unavailable')
      const utterance = new Utterance(content)
      utterance.lang = language; utterance.voice = selected.voice
      return runner.run<void>(signal, 180_000, {
        start(resolve, reject) {
          utterance.onend = () => resolve()
          utterance.onerror = event => reject(event)
          synthesis.speak(utterance)
        },
        halt: () => synthesis.cancel(),
        detach: () => { utterance.onend = null; utterance.onerror = null },
      })
    },
    stop: runner.stop,
    subscribeAvailability(listener) {
      synthesis?.addEventListener('voiceschanged', listener)
      return () => synthesis?.removeEventListener('voiceschanged', listener)
    },
  }
}

export function createNativeVoiceAdapter(plugin: PdaoVoicePlugin, installed = true): VoiceAdapter {
  const runner = createRunner()
  let checking: Promise<{ input: boolean; output: boolean }> | undefined
  const check = () => {
    if (!checking) {
      let timer: ReturnType<typeof setTimeout>
      checking = Promise.race([
        Promise.resolve().then(() => plugin.availability()),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new VoiceInteractionError('unavailable')), 3000) }),
      ]).finally(() => { clearTimeout(timer); checking = undefined })
    }
    return checking
  }
  return {
    async availability(language) {
      normalizeVoiceLanguage(language)
      let status: { input: boolean; output: boolean } | undefined
      if (installed) {
        try {
          const value = await check()
          if (typeof value.input === 'boolean' && typeof value.output === 'boolean') status = value
        } catch { /* A registered plugin is not evidence that a speech service is available. */ }
      }
      const describe = (kind: 'input' | 'output') => capability(installed, status?.[kind] === true,
        !installed ? 'Native voice plugin is not installed in this build.'
          : !status ? 'Device speech availability could not be checked. Refresh availability or use text.'
            : !status[kind] ? `Device reports speech ${kind} unavailable. Check installed speech services.`
              : `Device reports speech ${kind} available. ${kind === 'input' ? 'Permission and language' : 'Language'} support are checked when started.`)
      return { platform: 'android', input: describe('input'), output: describe('output') }
    },
    async recognize(value, signal) {
      const language = normalizeVoiceLanguage(value)
      if (!installed) throw new VoiceInteractionError('unsupported')
      return runner.run<string>(signal, 60_000, {
        start(resolve, reject) {
          void plugin.recognize({ language }).then(result => resolve(checkedText(result?.text, MAX_VOICE_TRANSCRIPT))).catch(reject)
        },
        halt: () => plugin.stop(),
        detach: () => {},
      })
    },
    async speak(value, text, signal) {
      const language = normalizeVoiceLanguage(value), content = checkedPlayback(text)
      if (!installed) throw new VoiceInteractionError('unsupported')
      return runner.run<void>(signal, 180_000, {
        start(resolve, reject) { void plugin.speak({ language, text: content }).then(resolve, reject) },
        halt: () => plugin.stop(),
        detach: () => {},
      })
    },
    stop: runner.stop,
    subscribeAvailability: () => () => {},
  }
}

export const nativeVoice = registerPlugin<PdaoVoicePlugin>('PdaoVoice')
let sharedAdapter: VoiceAdapter | undefined
/** One shared device reservation across Ask and Bots, acquired only on explicit action. */
export function getVoiceAdapter(): VoiceAdapter {
  return sharedAdapter ??= Capacitor.getPlatform() === 'android'
    ? createNativeVoiceAdapter(nativeVoice, Capacitor.isPluginAvailable('PdaoVoice'))
    : createBrowserVoiceAdapter(globalThis as unknown as BrowserVoiceEnvironment)
}
