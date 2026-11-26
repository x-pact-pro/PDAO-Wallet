import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createVoiceConversation, VOICE_CONVERSATION_LIMITS as limits } from './voiceConversation'
import { getVoiceActivity, reserveVoiceActivity, stopVoiceActivity } from './voiceActivity'
import { VoiceInteractionError, type VoiceAdapter } from './voiceInteraction'

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
type Input = ReturnType<typeof deferred<string>> & { language: string; signal: AbortSignal }
type Output = ReturnType<typeof deferred<void>> & { language: string; text: string; signal: AbortSignal }
type Turn = ReturnType<typeof deferred<string>> & { text: string; signal: AbortSignal }
const engines: ReturnType<typeof createVoiceConversation>[] = []
const stops: ReturnType<typeof vi.fn<VoiceAdapter['stop']>>[] = []
function fixture() {
  const inputs: Input[] = [], outputs: Output[] = [], turns: Turn[] = []
  const stop = vi.fn<VoiceAdapter['stop']>(async () => {})
  stops.push(stop)
  // Deferred ports deliberately ignore abort to test late/misbehaving providers.
  // No browser/native voice API, microphone, TTS, network or model is called.
  const adapter: VoiceAdapter = {
    availability: vi.fn<VoiceAdapter['availability']>(async () => ({
      platform: 'browser', input: { supported: true, available: true, languageSupport: 'unknown', description: 'Test port' },
      output: { supported: true, available: true, languageSupport: 'exact', description: 'Test port' },
    })),
    recognize: vi.fn((language, signal) => {
      const pending = { ...deferred<string>(), language, signal }; inputs.push(pending); return pending.promise
    }),
    speak: vi.fn((language, text, signal) => {
      const pending = { ...deferred<void>(), language, text, signal }; outputs.push(pending); return pending.promise
    }),
    stop, subscribeAvailability: () => () => {},
  }
  const onTurn = vi.fn((text: string, signal: AbortSignal) => {
    const pending = { ...deferred<string>(), text, signal }; turns.push(pending); return pending.promise
  })
  const engine = createVoiceConversation(adapter, onTurn)
  engines.push(engine)
  return { adapter, engine, stop, onTurn, inputs, outputs, turns }
}
async function listening(f: ReturnType<typeof fixture>, language?: string) {
  expect(f.engine.start(language)).toBe(true); await flush()
  expect(f.engine.getSnapshot().phase).toBe('listening')
}
async function speaking(f: ReturnType<typeof fixture>) {
  await listening(f)
  f.inputs[0].resolve('Explain the current policy'); await flush()
  f.turns[0].resolve('The policy remains paused.'); await flush()
  expect(f.engine.getSnapshot().phase).toBe('speaking')
}
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  stops.forEach(stop => stop.mockResolvedValue(undefined))
  engines.forEach(engine => engine.dispose())
  await flush(); await stopVoiceActivity(); await flush()
  expect(getVoiceActivity()).toBeNull()
  engines.length = 0; stops.length = 0
  vi.useRealTimers(); vi.restoreAllMocks()
})

it('does nothing before explicit Start; defaults to English and checks both capabilities', async () => {
  const f = fixture()
  await flush()
  expect(f.adapter.availability).not.toHaveBeenCalled()
  expect(f.inputs).toHaveLength(0); expect(f.onTurn).not.toHaveBeenCalled()
  await listening(f)
  expect(f.inputs[0].language).toBe('en-US')
  expect(getVoiceActivity()).toBe('conversation')
})

it('has sequential multiple turns, waits for actual TTS completion and leaves an echo cooldown', async () => {
  const f = fixture()
  await listening(f, 'ar-EG')
  f.inputs[0].resolve('First complete utterance'); await flush()
  expect(f.engine.getSnapshot().phase).toBe('thinking')
  expect(f.outputs).toHaveLength(0)
  expect(f.turns[0].text).toBe('First complete utterance')
  f.turns[0].resolve('First reply'); await flush()
  expect(f.outputs[0]).toMatchObject({ language: 'ar-EG', text: 'First reply' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.inputs).toHaveLength(1)
  f.outputs[0].resolve(); await flush()
  expect(f.engine.getSnapshot().phase).toBe('waiting')
  await vi.advanceTimersByTimeAsync(limits.cooldownMs - 1)
  expect(f.inputs).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.inputs).toHaveLength(2)
  f.inputs[1].resolve('Second complete utterance'); await flush()
  f.turns[1].resolve('Second reply'); await flush()
  expect(f.outputs).toHaveLength(2)
  expect(f.engine.getSnapshot()).toMatchObject({ phase: 'speaking', turns: 2 })
  await f.engine.stop()
})

it('stops a recording and suppresses a late final utterance', async () => {
  const f = fixture(); await listening(f)
  await f.engine.stop()
  expect(f.inputs[0].signal.aborted).toBe(true)
  f.inputs[0].resolve('Late text must never send'); await flush()
  expect(f.onTurn).not.toHaveBeenCalled()
  expect(f.engine.getSnapshot()).toMatchObject({ active: false, phase: 'idle' })
})

it('aborts a submitted turn on Stop and ignores late success without promising server cancellation', async () => {
  const f = fixture(); await listening(f)
  f.inputs[0].resolve('Read-only question'); await flush()
  await f.engine.stop()
  expect(f.turns[0].signal.aborted).toBe(true)
  f.turns[0].resolve('Late backend answer'); await flush()
  expect(f.outputs).toHaveLength(0); expect(f.inputs).toHaveLength(1)
  expect(f.stop).not.toHaveBeenCalled() // no hardware was held while thinking
})

it('stops playback and ignores late completion without rearming the microphone', async () => {
  const f = fixture(); await speaking(f)
  await f.engine.stop()
  expect(f.outputs[0].signal.aborted).toBe(true)
  f.outputs[0].resolve(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs * 2)
  expect(f.inputs).toHaveLength(1)
})

it('interrupts across multiple turns only after confirmed stop and cooldown, without resending a turn', async () => {
  const f = fixture(); await speaking(f)
  const stopped = deferred<void>()
  f.stop.mockImplementationOnce(() => stopped.promise)
  const interrupt = f.engine.interrupt()
  expect(f.outputs[0].signal.aborted).toBe(true)
  f.outputs[0].resolve(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs * 2)
  expect(f.inputs).toHaveLength(1)
  expect(f.engine.getSnapshot().phase).toBe('stopping')
  stopped.resolve(); await interrupt; await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs)
  expect(f.inputs).toHaveLength(2)
  f.inputs[1].resolve('Now explain the limit'); await flush()
  f.turns[1].resolve('The next explanation.'); await flush()
  await f.engine.interrupt(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs)
  expect(f.inputs).toHaveLength(3)
  expect(f.onTurn).toHaveBeenCalledTimes(2)
  expect(f.turns.map(turn => turn.text)).toEqual(['Explain the current policy', 'Now explain the limit'])
})

it('silence retries once after backoff, then stops without any submitted turn', async () => {
  const f = fixture(); await listening(f)
  f.inputs[0].reject(new VoiceInteractionError('no_speech')); await flush()
  expect(f.engine.getSnapshot().phase).toBe('waiting')
  await vi.advanceTimersByTimeAsync(limits.silenceBackoffMs - 1)
  expect(f.inputs).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  f.inputs[1].reject(new VoiceInteractionError('no_speech')); await flush()
  expect(f.engine.getSnapshot()).toMatchObject({ active: false, phase: 'idle' })
  expect(f.engine.getSnapshot().message).toContain('silence')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.inputs).toHaveLength(2); expect(f.onTurn).not.toHaveBeenCalled()
})

it.each(['permission_denied', 'language_unavailable', 'provider_unavailable'] as const)(
  'stops on %s without automatic prompt or service retry', async code => {
    const f = fixture(); await listening(f)
    f.inputs[0].reject(new VoiceInteractionError(code)); await flush()
    expect(f.engine.getSnapshot().error).toBe(new VoiceInteractionError(code).message)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.inputs).toHaveLength(1); expect(f.onTurn).not.toHaveBeenCalled()
  })

it('times out an unresponsive model port, aborts it and ignores a late reply', async () => {
  const f = fixture(); await listening(f)
  f.inputs[0].resolve('Question with no reply yet'); await flush()
  await vi.advanceTimersByTimeAsync(limits.replyMs)
  expect(f.turns[0].signal.aborted).toBe(true)
  expect(f.engine.getSnapshot()).toMatchObject({ active: false, phase: 'error' })
  expect(f.engine.getSnapshot().error).toContain('timed out')
  f.turns[0].resolve('Too late'); await flush()
  expect(f.outputs).toHaveLength(0)
})

it('continues active conversation beyond eight turns and five minutes until explicit Stop', async () => {
  const f = fixture(); await listening(f)
  for (let turn = 0; turn < 12; turn++) {
    await vi.advanceTimersByTimeAsync(15_000)
    f.inputs[turn].resolve(`Distinct question number ${turn}`); await flush()
    await vi.advanceTimersByTimeAsync(10_000)
    f.turns[turn].resolve(`Distinct answer number ${turn}`); await flush()
    await vi.advanceTimersByTimeAsync(10_000)
    f.outputs[turn].resolve(); await flush()
    await vi.advanceTimersByTimeAsync(limits.cooldownMs)
  }
  expect(f.engine.getSnapshot()).toMatchObject({ active: true, phase: 'listening', turns: 12 })
  expect(f.inputs).toHaveLength(13); expect(f.onTurn).toHaveBeenCalledTimes(12)
  await f.engine.stop()
  expect(f.engine.getSnapshot().active).toBe(false)
  expect(f.inputs[12].signal.aborted).toBe(true)
})

it('does not resubmit exact playback echo as a model question', async () => {
  const f = fixture(); await speaking(f)
  f.outputs[0].resolve(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs)
  f.inputs[1].resolve('The policy remains paused.')
  await flush()
  expect(f.onTurn).toHaveBeenCalledTimes(1)
  expect(f.engine.getSnapshot().message).toContain('Possible playback feedback')
})

it('allows a user to repeat a question on a later complete speech turn', async () => {
  const f = fixture(); await speaking(f)
  f.outputs[0].resolve(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs)
  f.inputs[1].resolve('Explain the current policy'); await flush()
  expect(f.onTurn).toHaveBeenCalledTimes(2)
  expect(f.engine.getSnapshot()).toMatchObject({ active: true, phase: 'thinking' })
})

it('rejects invalid speech and oversized replies without silently truncating or speaking them', async () => {
  const f = fixture(); await listening(f)
  f.inputs[0].resolve('x'.repeat(1201)); await flush()
  expect(f.onTurn).not.toHaveBeenCalled()
  await listening(f)
  f.inputs[1].resolve('A valid question'); await flush()
  f.turns[0].resolve('x'.repeat(6001)); await flush()
  expect(f.outputs).toHaveLength(0)
  expect(f.engine.getSnapshot().error).toContain('could not be completed or read aloud')
})

it('shares an atomic reservation with Dictate/Read and other adapter instances, including thinking', async () => {
  const f = fixture(), other = fixture()
  const dictation = reserveVoiceActivity('dictation', async () => {})
  expect(dictation).not.toBeNull()
  expect(f.engine.start()).toBe(false)
  expect(f.adapter.availability).not.toHaveBeenCalled()
  dictation!()
  await listening(f)
  f.inputs[0].resolve('Question'); await flush()
  expect(other.engine.start()).toBe(false)
  expect(other.adapter.availability).not.toHaveBeenCalled()
  expect(reserveVoiceActivity('playback', async () => {})).toBeNull()
  await f.engine.stop()
  await listening(other)
})

it('a hardware busy failure cannot automatically stop an operation it did not acquire', async () => {
  const f = fixture()
  vi.mocked(f.adapter.recognize).mockRejectedValueOnce(new VoiceInteractionError('busy'))
  f.engine.start(); await flush()
  expect(f.stop).not.toHaveBeenCalled()
  expect(f.engine.getSnapshot().needsStop).toBe(true)
  await f.engine.stop()
  expect(f.stop).toHaveBeenCalledTimes(1)
  expect(getVoiceActivity()).toBeNull()
})

it('retains a failed stop reservation and allows only explicit recovery before restarting', async () => {
  const f = fixture(); await listening(f)
  f.stop.mockRejectedValueOnce(new Error('test stop unavailable'))
  await f.engine.stop()
  expect(f.engine.getSnapshot().needsStop).toBe(true)
  expect(getVoiceActivity()).toBe('conversation')
  expect(f.engine.start()).toBe(false)
  await stopVoiceActivity()
  expect(f.stop).toHaveBeenCalledTimes(2)
  expect(f.engine.getSnapshot().needsStop).toBe(false)
  await listening(f)
})

it('failed playback interruption does not retry stop or start another recording automatically', async () => {
  const f = fixture(); await speaking(f)
  f.stop.mockRejectedValueOnce(new Error('test stop unavailable'))
  await f.engine.interrupt(); await flush()
  expect(f.stop).toHaveBeenCalledTimes(1)
  expect(f.engine.getSnapshot().needsStop).toBe(true)
  f.outputs[0].resolve(); await flush()
  await vi.advanceTimersByTimeAsync(limits.cooldownMs * 2)
  expect(f.inputs).toHaveLength(1)
  await stopVoiceActivity()
  expect(f.stop).toHaveBeenCalledTimes(2)
})

it('account/route disposal aborts and cannot publish old replies into a new controller', async () => {
  const old = fixture(); await listening(old)
  old.inputs[0].resolve('Old account question'); await flush()
  const updates = vi.fn(); old.engine.subscribe(updates)
  old.engine.dispose(); await flush()
  expect(old.turns[0].signal.aborted).toBe(true)
  expect(old.engine.start()).toBe(false)
  const next = fixture(); await listening(next)
  old.turns[0].resolve('Old account late reply'); await flush()
  expect(old.outputs).toHaveLength(0); expect(next.onTurn).not.toHaveBeenCalled()
  expect(updates).not.toHaveBeenCalled()
})

it('unmount with unknown stop remains recoverable without silently releasing the hardware boundary', async () => {
  const f = fixture(); await listening(f)
  f.stop.mockRejectedValueOnce(new Error('test stop unavailable'))
  f.engine.dispose(); await flush()
  expect(getVoiceActivity()).toBe('conversation')
  const next = fixture()
  expect(next.engine.start()).toBe(false)
  await stopVoiceActivity()
  expect(getVoiceActivity()).toBeNull()
  await listening(next)
})

it('unavailable services and stale availability never start recording', async () => {
  const f = fixture(), capability = deferred<Awaited<ReturnType<VoiceAdapter['availability']>>>()
  vi.mocked(f.adapter.availability).mockReturnValueOnce(capability.promise)
  f.engine.start(); await flush()
  await f.engine.stop()
  capability.resolve({
    platform: 'android',
    input: { supported: true, available: true, languageSupport: 'unknown', description: 'Test port' },
    output: { supported: true, available: true, languageSupport: 'unknown', description: 'Test port' },
  })
  await flush(); expect(f.inputs).toHaveLength(0)
  vi.mocked(f.adapter.availability).mockResolvedValueOnce({
    platform: 'android',
    input: { supported: true, available: false, languageSupport: 'unknown', description: 'Test port' },
    output: { supported: true, available: true, languageSupport: 'unknown', description: 'Test port' },
  })
  f.engine.start(); await flush()
  expect(f.inputs).toHaveLength(0)
  expect(f.engine.getSnapshot().error).toContain('not available')
})
