import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDirectVoiceSession, directVoiceAvailability } from './directVoiceSession'
import { getVoiceActivity, reserveVoiceActivity, stopVoiceActivity } from './voiceActivity'
import { LIVE_VOICE_AUDIENCE, VOICE_QUOTE_EXPIRED, type runLiveVoice } from './liveVoice'
import { voiceQuoteFixture } from './directVoiceQuote.test-fixture'

type Options = Parameters<typeof runLiveVoice>[0]
const options = {
  origin: 'https://voice.privatedao.org', authenticated: true, authLoading: false,
  signInAvailable: true, language: 'en-US', researchActive: false, audioAvailable: true,
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(allowed = true, quote?: Options['quote']) {
  const calls: Options[] = []
  const pending = deferred<void>()
  const run = vi.fn((input: Options) => {
    calls.push(input)
    input.signal.addEventListener('abort', () => pending.resolve(), { once: true })
    return pending.promise
  })
  const getToken = vi.fn(async () => 'synthetic-token')
  const active = vi.fn()
  const session = createDirectVoiceSession({ allowed, origin: options.origin, role: 'ask', language: 'en-US',
    run, getToken, onActiveChange: active, quote })
  return { session, run, calls, getToken, active, pending }
}
afterEach(async () => { await stopVoiceActivity(); vi.useRealTimers() })

describe('direct audio availability', () => {
  it('keeps unconfigured service ahead of sign-in and never invents availability', () => {
    expect(directVoiceAvailability({ ...options, origin: undefined, authenticated: false }))
      .toEqual({ kind: 'unavailable', message: 'Direct voice is not configured in this release.' })
  })
  it('distinguishes explicit sign-in, missing sign-in and account loading', () => {
    expect(directVoiceAvailability({ ...options, authenticated: false }).kind).toBe('signin')
    expect(directVoiceAvailability({ ...options, authenticated: false, signInAvailable: false, authLoading: true }).message)
      .toContain('Sign-in for Talk is unavailable')
    expect(directVoiceAvailability({ ...options, authLoading: true }).message).toContain('Checking your account')
  })
  it('does not invite sign-in or Talk for an expired quote and preserves the unconfigured-service reason', () => {
    const quote = voiceQuoteFixture({ expiresAt: Date.now() - 1 })
    expect(directVoiceAvailability({ ...options, quote, authenticated: false }))
      .toEqual({ kind: 'unavailable', message: VOICE_QUOTE_EXPIRED })
    expect(directVoiceAvailability({ ...options, quote, origin: undefined }).message)
      .toBe('Direct voice is not configured in this release.')
  })
  it.each([
    [{ language: 'ar-EG' }, 'supported Talk language'],
    [{ language: 'en-US-ignore' }, 'supported Talk language'],
    [{ researchActive: true }, 'Turn off Search the web'],
    [{ audioAvailable: false }, 'microphone access and Web Audio'],
  ] as const)('reports the actual unsupported condition %# without fallback', (override, reason) => {
    expect(directVoiceAvailability({ ...options, ...override })).toMatchObject({ kind: 'unavailable', message: expect.stringContaining(reason) })
  })
})

describe('direct voice lifecycle', () => {
  it('does not launch a transport or request a token unless explicitly allowed and started', async () => {
    const f = fixture(false)
    await f.session.start()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.getToken).not.toHaveBeenCalled()
    expect(f.active).not.toHaveBeenCalled()
  })
  it('uses one direct session, exact audience, optional captions and real state callbacks until Stop', async () => {
    const f = fixture()
    const pending = f.session.start()
    await f.session.start()
    expect(f.run).toHaveBeenCalledTimes(1)
    expect(f.calls[0].onCaption).toBeUndefined()
    expect(await f.calls[0].token()).toBe('synthetic-token')
    expect(f.getToken).toHaveBeenCalledExactlyOnceWith({ authorizationParams: { audience: LIVE_VOICE_AUDIENCE } })
    expect(f.session.getSnapshot().phase).toBe('connecting')
    for (const phase of ['listening', 'speaking', 'listening', 'speaking', 'listening'] as const) {
      f.calls[0].onState(phase)
      expect(f.session.getSnapshot().phase).toBe(phase)
    }
    f.session.stop()
    await pending
    expect(f.calls[0].signal.aborted).toBe(true)
    expect(f.active.mock.calls).toEqual([[true], [false]])
    expect(getVoiceActivity()).toBeNull()
  })
  it('discards late states/captions and token resolution after Stop or owner/route cleanup', async () => {
    const f = fixture()
    const token = deferred<string>()
    f.getToken.mockReturnValue(token.promise)
    const pending = f.session.start(true)
    const tokenResult = f.calls[0].token()
    f.calls[0].onCaption?.('user', 'Synthetic visible caption')
    f.session.stop()
    await pending
    const stopped = f.session.getSnapshot()
    f.calls[0].onState('speaking')
    f.calls[0].onCaption?.('assistant', 'Must not appear')
    token.resolve('late-synthetic-token')
    await expect(tokenResult).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.session.getSnapshot()).toBe(stopped)
    const nextOwner = fixture()
    expect(nextOwner.session.getSnapshot()).toEqual({ phase: 'idle', captions: [] })
  })
  it('sanitizes failures, offers explicit authorization, and never retries/falls back', async () => {
    const getToken = vi.fn().mockRejectedValue({ error: 'consent_required', error_description: 'private text' })
    const run = vi.fn(async (input: Options) => { await input.token() })
    const session = createDirectVoiceSession({ allowed: true, origin: options.origin, role: 'bot',
      language: 'en-US', run, getToken })
    await session.start()
    expect(run).toHaveBeenCalledTimes(1)
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', error: { authorize: true } })
    expect(JSON.stringify(session.getSnapshot())).not.toContain('private text')
    expect(getVoiceActivity()).toBeNull()
    getToken.mockRejectedValue(new Error('a-private-token-value'))
    await session.start()
    expect(run).toHaveBeenCalledTimes(2)
    expect(session.getSnapshot().error).toEqual({ authorize: false, message: 'Talk could not continue. Try again when ready.' })
  })
  it('refuses overlap with dictation/playback and bounds opt-in captions', async () => {
    const release = reserveVoiceActivity('playback', async () => {})
    const f = fixture()
    await f.session.start()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.session.getSnapshot().error?.message).toContain('other voice session')
    release?.()
    const pending = f.session.start(true)
    for (let i = 0; i < 20; i++) f.calls[0].onCaption?.('assistant', `Synthetic caption ${i}`)
    expect(f.session.getSnapshot().captions).toHaveLength(12)
    f.session.clearCaptions()
    expect(f.session.getSnapshot().captions).toEqual([])
    f.session.stop()
    await pending
  })
  it('rechecks expiry when Talk is clicked without acquiring identity or an activity lease', async () => {
    vi.useFakeTimers()
    const quote = voiceQuoteFixture(), f = fixture(true, quote)
    vi.setSystemTime(quote.expiresAt)
    await f.session.start()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.getToken).not.toHaveBeenCalled()
    expect(f.active).not.toHaveBeenCalled()
    expect(getVoiceActivity()).toBeNull()
    expect(f.session.getSnapshot()).toEqual({
      phase: 'idle', captions: [], error: { authorize: false, message: VOICE_QUOTE_EXPIRED },
    })
  })
  it.each(['quote-reference', 'account-scope'] as const)(
    '%s replacement aborts the prior session and requires a fresh explicit start', async change => {
      const quote = voiceQuoteFixture()
      const prior = fixture(true, quote), pending = prior.session.start(true)
      prior.calls[0].onCaption?.('assistant', 'Old quote caption')
      prior.session.stop()
      await pending
      const next = fixture(true, change === 'quote-reference'
        ? voiceQuoteFixture({ reference: '22222222-2222-4222-8222-222222222222' }) : quote)
      expect(next.run).not.toHaveBeenCalled()
      expect(next.getToken).not.toHaveBeenCalled()
      prior.calls[0].onState('speaking')
      prior.calls[0].onCaption?.('assistant', 'Late old quote')
      expect(next.session.getSnapshot()).toEqual({ phase: 'idle', captions: [] })
      const nextPending = next.session.start()
      expect(prior.calls[0].signal.aborted).toBe(true)
      expect(next.calls[0].quote?.reference).toBe(change === 'quote-reference'
        ? '22222222-2222-4222-8222-222222222222' : quote.reference)
      next.session.stop()
      await nextPending
    },
  )
  it('discards a token resolving after quote expiry and reports no authorization or automatic retry', async () => {
    vi.useFakeTimers()
    const quote = voiceQuoteFixture(), token = deferred<string>()
    const getToken = vi.fn(() => token.promise)
    const run = vi.fn(async (input: Options) => { await input.token() })
    const session = createDirectVoiceSession({
      allowed: true, origin: options.origin, role: 'ask', language: 'en-US', quote, getToken, run,
    })
    const pending = session.start()
    vi.setSystemTime(quote.expiresAt)
    token.resolve('late-synthetic-token')
    await pending
    expect(run).toHaveBeenCalledOnce()
    expect(session.getSnapshot()).toEqual({
      phase: 'idle', captions: [], error: { authorize: false, message: VOICE_QUOTE_EXPIRED },
    })
    expect(getVoiceActivity()).toBeNull()
  })
})
