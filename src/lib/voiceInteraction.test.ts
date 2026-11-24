import { afterEach, expect, it, vi } from 'vitest'
import {
  createBrowserVoiceAdapter, createNativeVoiceAdapter, DEFAULT_VOICE_LANGUAGE,
  MAX_VOICE_PLAYBACK, MAX_VOICE_TRANSCRIPT, normalizeVoiceLanguage, voiceError,
  type BrowserRecognition, type BrowserVoiceEnvironment, type PdaoVoicePlugin,
} from './voiceInteraction'

const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
const signal = () => new AbortController().signal
const listedVoice = (lang: string): SpeechSynthesisVoice => ({
  lang, name: `Fixture ${lang}`, default: lang === 'en-US', localService: true, voiceURI: `fixture:${lang}`,
})
function browser(options: { prefixed?: boolean; secure?: boolean; voices?: string[] } = {}) {
  const instances: Recognition[] = [], spoken: SpeechSynthesisUtterance[] = []
  let voices = (options.voices ?? ['ar-EG', 'en-US']).map(listedVoice)
  const events = new EventTarget()
  class Recognition implements BrowserRecognition {
    lang = ''; continuous = true; interimResults = true; maxAlternatives = 9
    onresult: BrowserRecognition['onresult'] = null
    onerror: BrowserRecognition['onerror'] = null
    onend: BrowserRecognition['onend'] = null
    start = vi.fn()
    abort = vi.fn()
    constructor() { instances.push(this) }
    result(text: string, final = true) {
      this.onresult?.({ results: [{ isFinal: final, length: 1, 0: { transcript: text } }] })
    }
  }
  class Utterance {
    lang = ''; voice: SpeechSynthesisVoice | null = null
    onend: SpeechSynthesisUtterance['onend'] = null
    onerror: SpeechSynthesisUtterance['onerror'] = null
    text: string
    constructor(text: string) { this.text = text }
  }
  const speak = vi.fn((value: SpeechSynthesisUtterance) => { spoken.push(value) }), cancel = vi.fn()
  const environment: BrowserVoiceEnvironment = {
    isSecureContext: options.secure ?? true,
    ...(options.prefixed ? { webkitSpeechRecognition: Recognition } : { SpeechRecognition: Recognition }),
    SpeechSynthesisUtterance: Utterance as unknown as BrowserVoiceEnvironment['SpeechSynthesisUtterance'],
    speechSynthesis: { getVoices: () => voices, speak, cancel,
      addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) },
  }
  return { adapter: createBrowserVoiceAdapter(environment), environment, instances, spoken, speak, cancel,
    updateVoices(languages: string[]) { voices = languages.map(listedVoice); events.dispatchEvent(new Event('voiceschanged')) } }
}
function native(overrides: Partial<PdaoVoicePlugin> = {}) {
  const plugin = {
    availability: vi.fn(async () => ({ input: true, output: true })),
    recognize: vi.fn(async () => ({ text: 'Synthetic English draft' })),
    speak: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    ...overrides,
  }
  return { plugin, adapter: createNativeVoiceAdapter(plugin) }
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('uses explicit English by default, with valid optional BCP47 languages and no locale inference', () => {
  expect(DEFAULT_VOICE_LANGUAGE).toBe('en-US')
  expect(normalizeVoiceLanguage(' EN-us ')).toBe('en-US')
  expect(normalizeVoiceLanguage('ar-eg')).toBe('ar-EG')
  expect(normalizeVoiceLanguage('zh-Hant-TW')).toBe('zh-Hant-TW')
  const tooLongForModel = `en-x-${Array(6).fill('abcdefgh').join('-')}-abcde`
  expect(tooLongForModel.length).toBe(64)
  for (const language of ['', 'en_US', 'en-US,ar-EG', tooLongForModel]) expect(() => normalizeVoiceLanguage(language)).toThrow()
})
it('availability is read-only and does not claim permission or language recognition has been verified', async () => {
  const f = browser()
  const availability = await f.adapter.availability('en-US')
  expect(availability.input).toMatchObject({ supported: true, available: true, languageSupport: 'unknown' })
  expect(availability.input.description).toContain('checked when you start')
  expect(availability.output).toMatchObject({ languageSupport: 'exact', voiceLanguage: 'en-US' })
  expect(f.instances).toHaveLength(0); expect(f.speak).not.toHaveBeenCalled()
})
it.each([false, true])('English browser recognition is one-shot and only yields a final editable transcript after end (prefixed=%s)', async prefixed => {
  const f = browser({ prefixed })
  let returned = false
  const text = f.adapter.recognize('en-US', signal()).then(value => { returned = true; return value })
  const instance = f.instances[0]
  expect(instance).toMatchObject({ lang: 'en-US', continuous: false, interimResults: false, maxAlternatives: 1 })
  expect(instance.start).toHaveBeenCalledTimes(1)
  instance.result('Unfinished words', false); await flush(); expect(returned).toBe(false)
  instance.result(' Review the bot risk limits. '); await flush(); expect(returned).toBe(false)
  instance.onend?.()
  expect(await text).toBe('Review the bot risk limits.')
  expect(instance.onresult).toBeNull(); expect(instance.onend).toBeNull()
})
it('browser input abort discards final/late results and detaches all handlers', async () => {
  const f = browser(), control = new AbortController()
  const pending = f.adapter.recognize('en-US', control.signal)
  const expected = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  const instance = f.instances[0], lateEnd = instance.onend, lateResult = instance.onresult
  instance.result('Do not publish this cancelled draft')
  control.abort(); await f.adapter.stop(); await expected
  lateResult?.({ results: [{ isFinal: true, length: 1, 0: { transcript: 'Late injected words' } }] }); lateEnd?.()
  expect(instance.abort).toHaveBeenCalledTimes(1)
  expect(instance.onresult).toBeNull(); expect(instance.onerror).toBeNull(); expect(instance.onend).toBeNull()
})
it.each([
  ['not-allowed', 'permission_denied'], ['service-not-allowed', 'permission_denied'],
  ['network', 'provider_unavailable'], ['audio-capture', 'microphone_unavailable'],
  ['language-not-supported', 'language_unavailable'], ['no-speech', 'no_speech'],
])('maps recognition error %s honestly and allows an explicit retry after stopping', async (error, code) => {
  const f = browser(), pending = f.adapter.recognize('en-US', signal())
  const expected = expect(pending).rejects.toMatchObject({ code })
  f.instances[0].onerror?.({ error }); await expected; await f.adapter.stop()
  const retry = f.adapter.recognize('en-US', signal())
  f.instances[1].result('Retry English transcript'); f.instances[1].onend?.()
  expect(await retry).toBe('Retry English transcript')
})
it('recognition with no final result is not presented as a successful empty transcript', async () => {
  const f = browser(), pending = f.adapter.recognize('en-US', signal())
  const expected = expect(pending).rejects.toMatchObject({ code: 'no_speech' })
  f.instances[0].result('interim only', false); f.instances[0].onend?.()
  await expected; await f.adapter.stop()
})
it('caps recognition duration and rejects oversized results instead of silently changing a draft', async () => {
  vi.useFakeTimers()
  const f = browser(), pending = f.adapter.recognize('en-US', signal())
  const expected = expect(pending).rejects.toMatchObject({ code: 'timeout' })
  await vi.advanceTimersByTimeAsync(60_000); await expected; await f.adapter.stop()
  const next = f.adapter.recognize('en-US', signal())
  const oversized = expect(next).rejects.toMatchObject({ code: 'invalid_text' })
  f.instances[1].result('a'.repeat(MAX_VOICE_TRANSCRIPT + 1)); await oversized; await f.adapter.stop()
  expect(f.instances[1].abort).toHaveBeenCalledTimes(1)
})
it('reports unsupported/insecure input separately from output voice support', async () => {
  const absent = createBrowserVoiceAdapter({ isSecureContext: true })
  expect((await absent.availability('en-US')).input).toMatchObject({ supported: false, available: false })
  await expect(absent.recognize('en-US', signal())).rejects.toMatchObject({ code: 'unsupported' })
  const insecure = browser({ secure: false })
  expect((await insecure.adapter.availability('en-US')).input).toMatchObject({ supported: true, available: false })
  expect((await insecure.adapter.availability('en-US')).output.available).toBe(true)
  await expect(insecure.adapter.recognize('en-US', signal())).rejects.toMatchObject({ code: 'unavailable' })
  expect(insecure.instances).toHaveLength(0)
})
it('waits for a voice list and exposes missing or related language support without promising a service', async () => {
  const f = browser({ voices: [] }), changed = vi.fn(), unsubscribe = f.adapter.subscribeAvailability(changed)
  expect((await f.adapter.availability('en-US')).output).toMatchObject({ supported: true, available: false, languageSupport: 'unknown' })
  f.updateVoices(['ar-EG'])
  expect(changed).toHaveBeenCalledTimes(1)
  expect((await f.adapter.availability('en-US')).output).toMatchObject({ available: false, languageSupport: 'missing' })
  await expect(f.adapter.speak('en-US', 'English text', signal())).rejects.toMatchObject({ code: 'language_unavailable' })
  f.updateVoices(['en-GB'])
  expect((await f.adapter.availability('en-US')).output).toMatchObject({ available: true, languageSupport: 'related', voiceLanguage: 'en-GB' })
  unsubscribe(); f.updateVoices(['en-US']); expect(changed).toHaveBeenCalledTimes(2)
})
it('English TTS starts only on speak, selects English and stays pending until actual completion', async () => {
  const f = browser()
  await f.adapter.availability('en-US'); expect(f.speak).not.toHaveBeenCalled()
  let finished = false
  const pending = f.adapter.speak('en-US', 'The bot remains paused.', signal()).then(() => { finished = true })
  expect(f.spoken[0]).toMatchObject({ lang: 'en-US', text: 'The bot remains paused.', voice: { lang: 'en-US' } })
  await flush(); expect(finished).toBe(false)
  f.spoken[0].onend?.({} as SpeechSynthesisEvent); await pending; expect(finished).toBe(true)
})
it('TTS cancellation and errors cannot be reported as successful playback', async () => {
  const f = browser(), pending = f.adapter.speak('en-US', 'Stop this.', signal())
  const expected = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  const late = f.spoken[0].onend
  await f.adapter.stop(); late?.call(f.spoken[0], {} as SpeechSynthesisEvent); await expected
  expect(f.cancel).toHaveBeenCalledTimes(1)
  const retry = f.adapter.speak('en-US', 'Retry.', signal())
  const failed = expect(retry).rejects.toMatchObject({ code: 'provider_unavailable' })
  f.spoken[1].onerror?.({ error: 'network' } as SpeechSynthesisErrorEvent)
  await failed; await f.adapter.stop()
})
it('does not queue speech, accept invalid output text, or start an already aborted request', async () => {
  const f = browser(), control = new AbortController()
  control.abort()
  await expect(f.adapter.recognize('en-US', control.signal)).rejects.toMatchObject({ code: 'cancelled' })
  expect(f.instances[0].start).not.toHaveBeenCalled()
  const pending = f.adapter.recognize('en-US', signal())
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  await expect(f.adapter.speak('en-US', 'Cannot overlap microphone.', signal())).rejects.toMatchObject({ code: 'busy' })
  expect(f.speak).not.toHaveBeenCalled()
  await f.adapter.stop(); await cancelled
  for (const text of ['', 'x'.repeat(MAX_VOICE_PLAYBACK + 1), 'text\u0000', '<speak><audio src="https://example.invalid/audio"/></speak>']) {
    await expect(f.adapter.speak('en-US', text, signal())).rejects.toMatchObject({ code: 'invalid_text' })
  }
})
it('native availability does not infer installed/available speech or microphone permission from registration', async () => {
  const f = native()
  const unavailable = createNativeVoiceAdapter(f.plugin, false)
  expect((await unavailable.availability('en-US')).input).toMatchObject({ supported: false, available: false })
  expect(f.plugin.availability).not.toHaveBeenCalled()
  const status = await f.adapter.availability('en-US')
  expect(status.input).toMatchObject({ supported: true, available: true, languageSupport: 'unknown' })
  expect(f.plugin.recognize).not.toHaveBeenCalled(); expect(f.plugin.speak).not.toHaveBeenCalled()
  const missing = native({ availability: async () => ({ input: false, output: false }) })
  expect((await missing.adapter.availability('en-US')).output.available).toBe(false)
})
it('native availability requests are deduplicated and time out without inventing service support', async () => {
  vi.useFakeTimers()
  const availability = vi.fn(() => new Promise<{ input: boolean; output: boolean }>(() => {}))
  const f = native({ availability })
  const a = f.adapter.availability('en-US'), b = f.adapter.availability('ar-EG')
  await vi.advanceTimersByTimeAsync(3000)
  expect(availability).toHaveBeenCalledTimes(1)
  for (const result of await Promise.all([a, b])) expect(result.input).toMatchObject({ supported: true, available: false })
})
it('native English recognition and TTS use the exact plugin contract; optional Arabic is preserved', async () => {
  const f = native()
  expect(await f.adapter.recognize('en-US', signal())).toBe('Synthetic English draft')
  expect(f.plugin.recognize).toHaveBeenCalledWith({ language: 'en-US' })
  await f.adapter.speak('en-US', 'English response', signal())
  expect(f.plugin.speak).toHaveBeenCalledWith({ language: 'en-US', text: 'English response' })
  await f.adapter.recognize('ar-EG', signal())
  expect(f.plugin.recognize).toHaveBeenLastCalledWith({ language: 'ar-EG' })
})
it('native TTS resolves only when the plugin completes, not when playback is requested', async () => {
  let complete!: () => void
  const f = native({ speak: () => new Promise<void>(resolve => { complete = resolve }) })
  let finished = false
  const pending = f.adapter.speak('en-US', 'Completion fixture', signal()).then(() => { finished = true })
  await flush(); expect(finished).toBe(false)
  complete(); await pending; expect(finished).toBe(true)
})
it('aborts native work on scope cancellation and ignores late transcripts while waiting for device stop', async () => {
  let reply!: (value: { text: string }) => void, stopped!: () => void
  const stop = vi.fn(() => new Promise<void>(resolve => { stopped = resolve }))
  const f = native({ recognize: () => new Promise(resolve => { reply = resolve }), stop })
  const control = new AbortController(), pending = f.adapter.recognize('en-US', control.signal)
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  control.abort(); await flush()
  reply({ text: 'Late result from a previous account/draft' }); await cancelled
  await expect(f.adapter.speak('en-US', 'Cannot race stop', signal())).rejects.toMatchObject({ code: 'busy' })
  const completion = f.adapter.stop(); stopped(); await completion
  await f.adapter.speak('en-US', 'New explicit request after stop', signal())
  expect(stop).toHaveBeenCalledTimes(1)
})
it('failed native stop keeps the device reserved until an explicit successful stop retry', async () => {
  const stop = vi.fn().mockRejectedValueOnce(new Error('synthetic stop failure')).mockResolvedValue(undefined)
  const f = native({ recognize: () => new Promise(() => {}), stop })
  const pending = f.adapter.recognize('en-US', signal())
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  await expect(f.adapter.stop()).rejects.toMatchObject({ code: 'stop_failed' }); await cancelled
  await expect(f.adapter.speak('en-US', 'Blocked pending stop', signal())).rejects.toMatchObject({ code: 'busy' })
  await f.adapter.stop()
  await f.adapter.speak('en-US', 'Recovered', signal())
})
it('bounds a hung native stop and preserves the reservation instead of overlapping microphone requests', async () => {
  vi.useFakeTimers()
  const f = native({ recognize: () => new Promise(() => {}), stop: () => new Promise(() => {}) })
  const pending = f.adapter.recognize('en-US', signal())
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  const stopping = expect(f.adapter.stop()).rejects.toMatchObject({ code: 'stop_failed' })
  await vi.advanceTimersByTimeAsync(5000); await stopping; await cancelled
  await expect(f.adapter.recognize('en-US', signal())).rejects.toMatchObject({ code: 'busy' })
})
it('redacts unknown provider errors rather than echoing transcripts or device payloads', () => {
  const error = voiceError({ message: 'private transcript should never appear', code: 'UNKNOWN_DEVICE_ERROR' })
  expect(error.code).toBe('failed'); expect(error.message).not.toContain('private transcript')
})
it.each([
  ['busy', 'busy'], ['invalid_text', 'invalid_text'], ['unsupported', 'unsupported'], ['too_long', 'invalid_text'],
])('honors the native plugin error code %s', (nativeCode, expected) => {
  expect(voiceError({ code: nativeCode, message: 'private provider detail' }).code).toBe(expected)
  expect(voiceError(new Error(nativeCode)).code).toBe(expected)
})
