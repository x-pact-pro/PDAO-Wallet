/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildBotVoicePolicy, LIVE_VOICE_AUDIENCE, runLiveVoice, trustedVoiceOrigin, VOICE_QUOTE_EXPIRED, voicePolicy, type VoicePolicy } from './liveVoice'
import { defaultBotPolicy } from './botPolicy'
import { createDirectVoiceSession } from './directVoiceSession'
import { voiceQuoteFixture } from './directVoiceQuote.test-fixture'

const captureSource = readFileSync(new URL('./liveVoiceCapture.js', import.meta.url), 'utf8')
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const token = 'SYNTHETIC_LOCAL_TEST_TOKEN'
const ticket = 'A'.repeat(43)
const origin = 'https://voice.privatedao.org'
const actualFetch = globalThis.fetch
const running: { control: AbortController; outcome: Promise<{ ok: boolean; error?: Error }> }[] = []
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

type Processor = { process(inputs: Float32Array[][], outputs?: Float32Array[][]): boolean }
/** Execute the shipped worklet code, with real transferable ArrayBuffer semantics. */
function capture(rate: number, deliver: (bytes: ArrayBuffer) => void) {
  let constructor!: new () => Processor
  const transferred: ArrayBuffer[] = []
  class WorkletProcessor {
    port = { postMessage: (bytes: ArrayBuffer, transfer: ArrayBuffer[]) => {
      expect(transfer).toEqual([bytes])
      const received = structuredClone(bytes, { transfer })
      transferred.push(bytes)
      deliver(received)
    } }
  }
  runInNewContext(captureSource, {
    AudioWorkletProcessor: WorkletProcessor, sampleRate: rate, Int16Array,
    registerProcessor(name: string, implementation: new () => Processor) {
      expect(name).toBe('pdao-live-voice'); constructor = implementation
    },
  }, { filename: 'liveVoiceCapture.js', timeout: 1000 })
  const processor = new constructor()
  return {
    transferred,
    feed(samples: Float32Array, quantum = 128) {
      for (let offset = 0; offset < samples.length; offset += quantum) {
        const silentOutput = new Float32Array(Math.min(quantum, samples.length - offset))
        expect(processor.process([[samples.subarray(offset, offset + quantum)]], [[silentOutput]])).toBe(true)
        expect(silentOutput.every(value => value === 0)).toBe(true)
      }
    },
    empty() { return processor.process([]) },
  }
}

class Output {
  buffer!: { duration: number; data: Float32Array; sampleRate: number }
  onended: (() => void) | null = null
  connect = vi.fn()
  disconnect = vi.fn()
  start = vi.fn<(when: number) => void>()
  stop = vi.fn()
  end() { this.onended?.() }
}
class Socket {
  static OPEN = 1
  readyState = 0
  protocol = 'pdao.voice.v1'
  binaryType = ''
  bufferedAmount = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  frames: (string | ArrayBuffer)[] = []
  url: string
  protocols: string[]
  constructor(url: URL | string, protocols: string[]) { this.url = String(url); this.protocols = protocols }
  send = vi.fn((data: string | ArrayBuffer) => {
    this.frames.push(typeof data === 'string' ? data : data.slice(0))
  })
  close = vi.fn(() => { this.readyState = 3 })
  open() { this.readyState = 1; this.onopen?.() }
  message(data: unknown) { this.onmessage?.({ data }) }
}
type FixtureOptions = {
  rate?: number
  resume?: Promise<void>
  permission?: Promise<unknown>
  module?: Promise<void>
  token?: Promise<string>
  response?: Promise<unknown>
}
function fixture(options: FixtureOptions = {}) {
  const contexts: Context[] = [], worklets: Worklet[] = [], sockets: Socket[] = []
  const track = { stop: vi.fn(), onended: null as null | (() => void) }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const getUserMedia = vi.fn(async () => options.permission ? await options.permission : stream)
  class Context {
    state = 'running'
    sampleRate = options.rate ?? 48000
    currentTime = 10
    destination = {}
    outputs: Output[] = []
    media = { connect: vi.fn(), disconnect: vi.fn() }
    audioWorklet = { addModule: vi.fn(async (url: string) => {
      expect(url).toContain('liveVoiceCapture')
      await options.module
    }) }
    constructor() { contexts.push(this) }
    resume = vi.fn(async () => { await options.resume })
    close = vi.fn(async () => { this.state = 'closed' })
    createMediaStreamSource = vi.fn(() => this.media)
    createBuffer = vi.fn((channels: number, length: number, sampleRate: number) => {
      expect(channels).toBe(1)
      const data = new Float32Array(length)
      return { duration: length / sampleRate, data, sampleRate, getChannelData: () => data }
    })
    createBufferSource() { const source = new Output(); this.outputs.push(source); return source }
  }
  class Worklet {
    port = { onmessage: null as null | ((event: { data: ArrayBuffer }) => void) }
    processor: ReturnType<typeof capture>
    connect = vi.fn()
    disconnect = vi.fn()
    constructor(context: Context, name: string) {
      expect(name).toBe('pdao-live-voice')
      this.processor = capture(context.sampleRate, bytes => this.port.onmessage?.({ data: bytes }))
      worklets.push(this)
    }
  }
  class BrowserSocket extends Socket {
    constructor(url: URL | string, protocols: string[]) { super(url, protocols); sockets.push(this) }
  }
  const fetch = vi.fn(async () => options.response ? await options.response :
    { ok: true, status: 201, json: async () => ({ ticket }) })
  const getToken = vi.fn(async () => options.token ? await options.token : token)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('window', { AudioContext: Context })
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('AudioWorkletNode', Worklet)
  vi.stubGlobal('WebSocket', BrowserSocket)
  vi.stubGlobal('fetch', fetch)
  const states = vi.fn(), captions = vi.fn()
  function start(extra: Partial<Parameters<typeof runLiveVoice>[0]> = {}) {
    const control = new AbortController()
    const outcome: Promise<{ ok: boolean; error?: Error }> = runLiveVoice({
      origin, role: 'ask', language: 'en-US', token: getToken, signal: control.signal,
      onState: states, ...extra,
    }).then(() => ({ ok: true }), (error: Error) => ({ ok: false, error }))
    const run = { control, outcome }
    running.push(run)
    return run
  }
  return { start, contexts, worklets, sockets, stream, track, getUserMedia, fetch, getToken, states, captions }
}
async function connected(f: ReturnType<typeof fixture>, extra: Partial<Parameters<typeof runLiveVoice>[0]> = {}) {
  const run = f.start(extra); await flush()
  expect(f.sockets).toHaveLength(1)
  f.sockets[0].open()
  f.sockets[0].message(JSON.stringify({ type: 'ready' }))
  return run
}
function pcm(...samples: number[]): ArrayBuffer { return new Int16Array(samples).buffer }
function assertReleased(f: ReturnType<typeof fixture>) {
  expect(f.track.stop).toHaveBeenCalledTimes(1)
  expect(f.contexts[0].close).toHaveBeenCalledTimes(1)
  if (f.worklets[0]) {
    expect(f.worklets[0].port.onmessage).toBeNull()
    expect(f.worklets[0].disconnect).toHaveBeenCalledTimes(1)
  }
  if (f.sockets[0]) expect(f.sockets[0].close).toHaveBeenCalledTimes(1)
}
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  running.forEach(run => run.control.abort())
  await Promise.all(running.map(run => run.outcome))
  await flush(); running.length = 0
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})

it('pins the production voice origin and confines the development exception to loopback', () => {
  expect(LIVE_VOICE_AUDIENCE).toBe('https://wallet.privatedao.org/api')
  expect(trustedVoiceOrigin(origin, 'https://wallet.privatedao.org', false)).toBe(origin)
  expect(trustedVoiceOrigin('http://127.0.0.1:8787', 'http://localhost:5173', true)).toBe('http://127.0.0.1:8787')
  for (const value of [origin + '/', origin + '.example.invalid', 'http://voice.privatedao.org',
    'https://voice.privatedao.org@elsewhere.invalid', 'http://localhost:8787', '', null]) {
    expect(trustedVoiceOrigin(value, 'https://wallet.privatedao.org', false)).toBeUndefined()
  }
  for (const page of ['https://wallet.privatedao.org', 'http://localhost.example.invalid:5173']) {
    expect(trustedVoiceOrigin('http://127.0.0.1:8787', page, true)).toBeUndefined()
  }
  expect(trustedVoiceOrigin('http://127.0.0.1:8787', 'http://localhost:5173', false)).toBeUndefined()
})

it('bounds user-supplied planning amounts and preserves a zero limit', () => {
  expect(voicePolicy('0', '1000000')).toEqual({ maxOrderUsd: 0, dailyBudgetUsd: 1000000 })
  expect(voicePolicy('25.50', '100')).toEqual({ maxOrderUsd: 25.5, dailyBudgetUsd: 100 })
  expect(voicePolicy('25', '100', 'private_only')).toEqual({ maxOrderUsd: 25, dailyBudgetUsd: 100, privacyMode: 'private_only' })
  for (const value of ['', ' ', '-1', 'NaN', 'Infinity', '1000001']) expect(voicePolicy(value, value)).toEqual({})
})

it('projects the Bot form into typed settings, preserving zero, exact units, and the saved/draft distinction', () => {
  const form = { ...defaultBotPolicy, name: 'NEVER_SEND', strategy: 'Copy-trade research', maxOrder: '0',
    dailyBudget: '1000000', slippage: '10000', stopLoss: '0', takeProfit: '1000', privacyMode: 'mixed' as const,
    tokens: '$sol, USDC, SOL, SyntheticSecret, 0x0000000000000000000000000000000000000001, btc' }
  expect(buildBotVoicePolicy(form, false)).toStrictEqual({
    maxOrderUsd: 0, dailyBudgetUsd: 1_000_000, privacyMode: 'mixed',
    planning: { status: 'draft', strategy: 'Copy-trade research', network: 'Solana Mainnet',
      slippageBps: 10_000, stopLossPct: 0, takeProfitPct: 1000, watchSymbols: ['SOL', 'USDC', 'BTC'] },
  })
  for (const strategy of ['Momentum', 'DCA', 'Mean reversion', 'Launch scout', 'Copy-trade research', 'Custom']) {
    for (const network of ['Solana Mainnet', 'Base', 'Ethereum']) {
      const snapshot = buildBotVoicePolicy({ ...form, strategy, network, stopLoss: '1.75' }, true)
      expect(snapshot.planning).toMatchObject({ status: 'saved', strategy, network, stopLossPct: 1.75 })
      expect(snapshot.privacyMode).toBe(network === 'Solana Mainnet' ? 'mixed' : undefined)
    }
  }
})

it('omits out-of-range, malformed and absent values without converting missing limits to zero', () => {
  for (const raw of ['', ' ', 'Infinity', '1000001', '-1', '0x0000000000000000000000000000000000000001', '0 USDC']) {
    expect(buildBotVoicePolicy({ ...defaultBotPolicy, strategy: 'custom instructions', network: 'Personal chain',
      slippage: raw, stopLoss: raw, takeProfit: raw, maxOrder: raw, dailyBudget: raw, tokens: 'Other, other' }, false))
      .toStrictEqual({ planning: { status: 'draft' } })
  }
  const policy = buildBotVoicePolicy({ ...defaultBotPolicy, slippage: '10000.1', stopLoss: '1000.1', takeProfit: '1000.1' }, true)
  expect(policy.planning).toStrictEqual({ status: 'saved', strategy: 'Momentum', network: 'Solana Mainnet', watchSymbols: ['SOL', 'USDC'] })
})

it.each([8000, 11025, 12000, 16000, 44100, 48000, 96000])('actual capture processor emits exact 16kHz PCM frames at %iHz across quanta', rate => {
  const frames: ArrayBuffer[] = [], processor = capture(rate, bytes => frames.push(bytes))
  expect(processor.empty()).toBe(true)
  // 32/25 seconds is exactly forty 512-sample frames at 16kHz.
  const samples = new Float32Array(rate * 32 / 25).fill(0.5)
  processor.feed(samples, 127)
  expect(frames).toHaveLength(40)
  expect(frames.every(frame => frame.byteLength === 1024)).toBe(true)
  expect(processor.transferred.every(buffer => buffer.byteLength === 0)).toBe(true)
  const view = new DataView(frames[0])
  expect(Array.from({ length: 512 }, (_, index) => view.getInt16(index * 2, true))).toEqual(Array(512).fill(16384))
})

it('8kHz upsampling holds each signed sample twice without dropping fractional render quanta', () => {
  const frames: ArrayBuffer[] = [], processor = capture(8000, bytes => frames.push(bytes))
  const samples = Float32Array.from({ length: 256 }, (_, index) => [1, -1, 0, 0.5, -0.5][index % 5])
  processor.feed(samples.subarray(0, 127), 31)
  expect(frames).toHaveLength(0)
  processor.feed(samples.subarray(127), 31)
  expect(frames).toHaveLength(1)
  expect(Array.from(new Int16Array(frames[0]).subarray(0, 10))).toEqual([
    32767, 32767, -32768, -32768, 0, 0, 16384, 16384, -16384, -16384,
  ])
})

it('actual capture clips signed PCM, averages source samples, retains partial frames and leaves output silent', () => {
  const frames: ArrayBuffer[] = [], processor = capture(48000, bytes => frames.push(bytes))
  processor.feed(new Float32Array(3 * 511).fill(2), 128)
  expect(frames).toHaveLength(0)
  processor.feed(new Float32Array([1, 0, -1]))
  expect(frames).toHaveLength(1)
  const first = new Int16Array(frames[0])
  expect(first[0]).toBe(32767); expect(first[511]).toBe(0)
  processor.feed(new Float32Array(3 * 512).fill(-2))
  expect(new Int16Array(frames[1]).every(value => value === -32768)).toBe(true)
})

it('real entry sends a bounded ticket request, negotiates protocol, and drops capture until ready', async () => {
  const f = fixture(), run = f.start({ policy: { maxOrderUsd: 10 } })
  await flush()
  expect(f.getUserMedia).toHaveBeenCalledWith({ audio: {
    channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
  }, video: false })
  expect(f.fetch).toHaveBeenCalledWith(origin + '/v1/voice/tickets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, credentials: 'omit',
    redirect: 'error', cache: 'no-store', signal: run.control.signal,
  })
  const socket = f.sockets[0], capture = f.worklets[0].processor
  expect(socket.url).toBe('wss://voice.privatedao.org/v1/voice')
  expect(socket.url).not.toContain(token); expect(socket.url).not.toContain(ticket)
  expect(socket.protocols).toEqual(['pdao.voice.v1', 'pdao.ticket.' + ticket])
  expect(socket.binaryType).toBe('arraybuffer')
  capture.feed(new Float32Array(1536).fill(0.25))
  expect(socket.frames).toEqual([])
  socket.open()
  expect(JSON.parse(socket.frames[0] as string)).toEqual({ type: 'start', role: 'ask', language: 'en-US', captions: false })
  capture.feed(new Float32Array(1536).fill(0.25))
  expect(socket.frames).toHaveLength(1)
  socket.message('{"type":"ready"}')
  capture.feed(new Float32Array(1536).fill(0.25))
  expect(new Int16Array(socket.frames[1] as ArrayBuffer)).toEqual(new Int16Array(512).fill(8192))
  expect(f.states).toHaveBeenLastCalledWith('listening')
  run.control.abort(); expect((await run.outcome).ok).toBe(true)
  expect(socket.frames.at(-1)).toBe('{"type":"stop"}')
  assertReleased(f)
})

it('sends explicit bot policy only in bot start, opts into bounded captions, and ignores late callbacks', async () => {
  const f = fixture(), run = await connected(f, { role: 'bot', policy: { maxOrderUsd: 0, dailyBudgetUsd: 10 }, onCaption: f.captions })
  const socket = f.sockets[0]
  expect(JSON.parse(socket.frames[0] as string)).toEqual({
    type: 'start', role: 'bot', language: 'en-US', captions: true, policy: { maxOrderUsd: 0, dailyBudgetUsd: 10 },
  })
  for (const role of ['user', 'assistant']) socket.message(JSON.stringify({ type: 'caption', role, text: 'SYNTHETIC caption' }))
  socket.message(JSON.stringify({ type: 'caption', role: 'system', text: 'Ignored' }))
  socket.message(JSON.stringify({ type: 'caption', role: 'assistant', text: 'x'.repeat(6001) }))
  expect(f.captions).toHaveBeenCalledTimes(2)
  const late = socket.onmessage!, oldPort = f.worklets[0].port.onmessage!
  run.control.abort(); await run.outcome
  const stateCalls = f.states.mock.calls.length, frames = socket.frames.length
  late({ data: '{"type":"ready"}' }); late({ data: pcm(100) })
  late({ data: '{"type":"caption","role":"user","text":"late"}' })
  oldPort({ data: pcm(100) })
  expect(f.states).toHaveBeenCalledTimes(stateCalls)
  expect(socket.frames).toHaveLength(frames); expect(f.captions).toHaveBeenCalledTimes(2)
})

it.each(['ask', 'bot'] as const)('the %s PCM start freezes and projects the optional Bot snapshot before async setup', async role => {
  const f = fixture()
  const policy = { maxOrderUsd: 15, wallet: 'PRIVATE_FIXTURE', planning: { status: 'draft', network: 'Base',
    strategy: 'DCA', slippageBps: 0, stopLossPct: 5.25, watchSymbols: ['ETH', 'PRIVATE_FIXTURE'],
    takeProfitPct: 'PRIVATE_FIXTURE', details: 'PRIVATE_FIXTURE' } }
  const run = f.start({ role, policy: policy as unknown as VoicePolicy })
  policy.planning.status = 'saved'
  policy.planning.watchSymbols[0] = 'PDAO'
  await flush()
  const socket = f.sockets[0]
  socket.open()
  expect(JSON.parse(socket.frames[0] as string)).toStrictEqual({
    type: 'start', role, language: 'en-US', captions: false,
    ...(role === 'bot' && { policy: { maxOrderUsd: 15, planning: {
      status: 'draft', network: 'Base', strategy: 'DCA', slippageBps: 0, stopLossPct: 5.25, watchSymbols: ['ETH'],
    } } }),
  })
  expect(JSON.stringify([f.fetch.mock.calls, socket.url, socket.protocols])).not.toMatch(/planning|DCA|PRIVATE_FIXTURE/)
  socket.message('{"type":"ready"}')
  f.worklets[0].processor.feed(new Float32Array(1536).fill(.25))
  expect(new Int16Array(socket.frames[1] as ArrayBuffer)).toEqual(new Int16Array(512).fill(8192))
  run.control.abort()
  expect((await run.outcome).ok).toBe(true)
})

it.each(['ask', 'bot'] as const)('sends an immutable exact reviewed quote only in the %s start frame', async role => {
  const expected = voiceQuoteFixture()
  const quote = { ...expected, wallet: 'DO_NOT_SEND_ACCOUNT', signedTransaction: 'DO_NOT_SEND_BYTES' }
  const f = fixture(), run = f.start({ role, quote })
  quote.inputAmount = '999'
  quote.reference = '22222222-2222-4222-8222-222222222222'
  await flush()
  const socket = f.sockets[0]
  socket.open()
  const startFrame = JSON.parse(socket.frames[0] as string)
  expect(startFrame).toEqual({
    type: 'start', role, language: 'en-US', captions: false, quote: expected,
  })
  const [url, request] = f.fetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe(origin + '/v1/voice/tickets')
  expect(request.body).toBeUndefined()
  expect(JSON.stringify([f.fetch.mock.calls, socket.url, socket.protocols])).not.toContain(expected.reference)
  expect(startFrame.quote).not.toHaveProperty('wallet')
  expect(startFrame.quote).not.toHaveProperty('signedTransaction')
  expect(socket.frames.join('')).not.toMatch(/DO_NOT_SEND_(?:ACCOUNT|BYTES)/)
  run.control.abort()
  expect((await run.outcome).ok).toBe(true)
})

it.each([0, -1, 25_001, Number.NaN, Number.POSITIVE_INFINITY])(
  'rejects an expired or unbounded quote deadline (%s) before acquiring audio or identity', async remaining => {
    const f = fixture(), run = f.start({ quote: voiceQuoteFixture({ expiresAt: Date.now() + remaining }) })
    expect((await run.outcome).error?.message).toBe(VOICE_QUOTE_EXPIRED)
    expect(f.contexts).toHaveLength(0)
    expect(f.getUserMedia).not.toHaveBeenCalled()
    expect(f.getToken).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  },
)

it('quote expiry stops scheduled and queued playback and discards every late callback', async () => {
  const f = fixture(), run = await connected(f, {
    quote: voiceQuoteFixture({ expiresAt: Date.now() + 1000 }), onCaption: f.captions,
  })
  const socket = f.sockets[0], context = f.contexts[0]
  socket.message(new Int16Array(96_000).fill(123).buffer)
  const sources = [...context.outputs], lateMessage = socket.onmessage!, lateCapture = f.worklets[0].port.onmessage!
  const lateEnd = sources[0].onended
  await vi.advanceTimersByTimeAsync(1000)
  expect((await run.outcome).error?.message).toBe(VOICE_QUOTE_EXPIRED)
  const frames = socket.frames.length, states = f.states.mock.calls.length
  lateMessage({ data: pcm(456) })
  lateMessage({ data: '{"type":"caption","role":"assistant","text":"Old quote numbers"}' })
  lateCapture({ data: pcm(789) })
  context.currentTime += 5
  lateEnd?.()
  await vi.advanceTimersByTimeAsync(5000)
  expect(context.outputs).toEqual(sources)
  expect(socket.frames).toHaveLength(frames)
  expect(f.states).toHaveBeenCalledTimes(states)
  expect(f.captions).not.toHaveBeenCalled()
  for (const source of sources) expect(source.stop).toHaveBeenCalledOnce()
  assertReleased(f)
})

it.each(['resume', 'permission', 'module', 'token', 'response', 'body'] as const)(
  'quote expiry while awaiting %s closes the session and rejects late setup', async stage => {
    const gate = deferred<unknown>()
    const f = fixture({
      ...(stage === 'resume' ? { resume: gate.promise as Promise<void> } : {}),
      ...(stage === 'permission' ? { permission: gate.promise } : {}),
      ...(stage === 'module' ? { module: gate.promise as Promise<void> } : {}),
      ...(stage === 'token' ? { token: gate.promise as Promise<string> } : {}),
      ...(stage === 'response' ? { response: gate.promise } : {}),
      ...(stage === 'body' ? { response: Promise.resolve({ ok: true, status: 201, json: () => gate.promise }) } : {}),
    })
    const run = f.start({ quote: voiceQuoteFixture({ expiresAt: Date.now() + 1000 }) })
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    expect((await run.outcome).error?.message).toBe(VOICE_QUOTE_EXPIRED)
    if (stage === 'permission') gate.resolve(f.stream)
    else if (stage === 'token') gate.resolve(token)
    else if (stage === 'response') gate.resolve({ ok: true, status: 201, json: async () => ({ ticket }) })
    else if (stage === 'body') gate.resolve({ ticket })
    else gate.resolve(undefined)
    await flush()
    expect(f.sockets).toHaveLength(0)
    expect(f.contexts[0].close).toHaveBeenCalledOnce()
    if (stage === 'resume') expect(f.getUserMedia).not.toHaveBeenCalled()
    else expect(f.track.stop).toHaveBeenCalledOnce()
    if (['resume', 'permission', 'module', 'token'].includes(stage)) expect(f.fetch).not.toHaveBeenCalled()
  },
)

it.each(['socket-open', 'incoming-audio', 'microphone'] as const)(
  'checks the wall-clock quote deadline on %s even if a timer has not fired', async event => {
    const f = fixture(), quote = voiceQuoteFixture()
    const run = f.start({ quote })
    await flush()
    const socket = f.sockets[0]
    if (event !== 'socket-open') { socket.open(); socket.message('{"type":"ready"}') }
    vi.setSystemTime(quote.expiresAt)
    if (event === 'socket-open') socket.open()
    else if (event === 'incoming-audio') socket.message(pcm(123))
    else f.worklets[0].processor.feed(new Float32Array(1536).fill(0.25))
    expect((await run.outcome).error?.message).toBe(VOICE_QUOTE_EXPIRED)
    expect(f.contexts[0].outputs).toHaveLength(0)
    expect(socket.frames.filter(frame => frame instanceof ArrayBuffer)).toHaveLength(0)
    if (event === 'socket-open') expect(socket.frames).toEqual(['{"type":"stop"}'])
    assertReleased(f)
  },
)

it('server quote_expired stops actual audio and clears quote captions without retry or fallback', async () => {
  const f = fixture()
  const session = createDirectVoiceSession({
    allowed: true, origin, role: 'ask', language: 'en-US', quote: voiceQuoteFixture(), getToken: f.getToken,
  })
  const pending = session.start(true)
  try {
    await flush()
    const socket = f.sockets[0]
    socket.open(); socket.message('{"type":"ready"}')
    socket.message('{"type":"caption","role":"assistant","text":"Synthetic quoted minimum"}')
    socket.message(new Int16Array(96_000).fill(123).buffer)
    socket.message('{"type":"error","code":"quote_expired"}')
    await pending
    expect(session.getSnapshot()).toEqual({
      phase: 'idle', captions: [], error: { authorize: false, message: VOICE_QUOTE_EXPIRED },
    })
    expect(f.getToken).toHaveBeenCalledOnce()
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(f.sockets).toHaveLength(1)
    for (const source of f.contexts[0].outputs) expect(source.stop).toHaveBeenCalledOnce()
    assertReleased(f)
  } finally { session.stop(); await pending }
})

it('plays PCM24k in order, keeps microphone capture live, and interruption flushes every queued source', async () => {
  const f = fixture(), run = await connected(f)
  const socket = f.sockets[0], context = f.contexts[0]
  socket.message(pcm(-32768, -16384, 0, 16384, 32767))
  socket.message(pcm(8192, -8192))
  const [first, second] = context.outputs
  expect(first.buffer.sampleRate).toBe(24000)
  expect(Array.from(first.buffer.data)).toEqual([-1, -0.5, 0, 0.5, 32767 / 32768])
  expect(first.start).toHaveBeenCalledWith(10)
  expect(second.start).toHaveBeenCalledWith(10 + 5 / 24000)
  f.worklets[0].processor.feed(new Float32Array(1536).fill(-0.5))
  expect(new Int16Array(socket.frames.at(-1) as ArrayBuffer)[0]).toBe(-16384)
  socket.message('{"type":"interrupted"}')
  for (const source of context.outputs) {
    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(source.disconnect).toHaveBeenCalledTimes(1); expect(source.onended).toBeNull()
  }
  context.currentTime = 11
  socket.message(pcm(0, 123))
  expect(context.outputs[2].start).toHaveBeenCalledWith(11)
  context.outputs[2].end()
  expect(f.states).toHaveBeenLastCalledWith('listening')
  run.control.abort(); await run.outcome
})

it.each(['resume', 'permission', 'module', 'token', 'response', 'body'] as const)(
  'abort while awaiting %s discards late resources and never opens a socket', async stage => {
    const gate = deferred<unknown>()
    const f = fixture({
      ...(stage === 'resume' ? { resume: gate.promise as Promise<void> } : {}),
      ...(stage === 'permission' ? { permission: gate.promise } : {}),
      ...(stage === 'module' ? { module: gate.promise as Promise<void> } : {}),
      ...(stage === 'token' ? { token: gate.promise as Promise<string> } : {}),
      ...(stage === 'response' ? { response: gate.promise } : {}),
      ...(stage === 'body' ? { response: Promise.resolve({ ok: true, status: 201, json: () => gate.promise }) } : {}),
    })
    const run = f.start(); await flush()
    run.control.abort()
    expect((await run.outcome).ok).toBe(true)
    if (stage === 'permission') gate.resolve(f.stream)
    else if (stage === 'token') gate.resolve(token)
    else if (stage === 'response') gate.resolve({ ok: true, status: 201, json: async () => ({ ticket }) })
    else if (stage === 'body') gate.resolve({ ticket })
    else gate.resolve(undefined)
    await flush()
    expect(f.sockets).toHaveLength(0)
    expect(f.contexts[0].close).toHaveBeenCalledTimes(1)
    if (stage === 'resume') expect(f.getUserMedia).not.toHaveBeenCalled()
    else expect(f.track.stop).toHaveBeenCalledTimes(1)
    if (['resume', 'permission', 'module', 'token'].includes(stage)) expect(f.fetch).not.toHaveBeenCalled()
  })

it('late permission rejection after Stop cannot resurrect or reject the finished session', async () => {
  const permission = deferred<unknown>(), f = fixture({ permission: permission.promise }), run = f.start()
  await flush(); run.control.abort()
  expect((await run.outcome).ok).toBe(true)
  permission.reject(new DOMException('SYNTHETIC denial', 'NotAllowedError')); await flush()
  expect(f.getToken).not.toHaveBeenCalled(); expect(f.fetch).not.toHaveBeenCalled()
})

it.each([401, 403, 429, 503])('ticket HTTP %i fails honestly and releases capture without opening WebSocket', async status => {
  const f = fixture({ response: Promise.resolve({ ok: false, status }) }), run = f.start()
  const result = await run.outcome
  expect(result.ok).toBe(false)
  expect(result.error?.message).toContain(status === 429 ? 'usage limit' : status === 503 ? 'unavailable' : 'Sign in')
  expect(f.sockets).toHaveLength(0); assertReleased(f)
})

it('permission denial and token rejection release acquired resources before any network use', async () => {
  const f = fixture({ permission: Promise.reject(new DOMException('SYNTHETIC denial', 'NotAllowedError')) })
  const result = await f.start().outcome
  expect(result.error?.message).toContain('Allow microphone')
  expect(f.getToken).not.toHaveBeenCalled(); expect(f.fetch).not.toHaveBeenCalled()
  expect(f.contexts[0].close).toHaveBeenCalledTimes(1)
  const next = fixture({ token: Promise.reject(new Error('SYNTHETIC account unavailable')) })
  expect((await next.start().outcome).ok).toBe(false)
  expect(next.fetch).not.toHaveBeenCalled(); assertReleased(next)
})

it('requires matching negotiated protocol and ready before a connection deadline', async () => {
  const f = fixture(), run = f.start(); await flush()
  f.sockets[0].protocol = 'wrong.protocol'; f.sockets[0].open()
  expect((await run.outcome).error?.message).toContain('audio protocol')
  assertReleased(f)
  const pending = fixture(), next = pending.start(); await flush()
  pending.sockets[0].open()
  await vi.advanceTimersByTimeAsync(20000)
  expect((await next.outcome).error?.message).toContain('too long')
  assertReleased(pending)
})

it.each([new ArrayBuffer(0), new ArrayBuffer(3), new ArrayBuffer(192002), new Uint8Array([1, 2])])(
  'rejects invalid server audio with cleanup', async invalid => {
    const f = fixture(), run = await connected(f)
    f.sockets[0].message(invalid)
    expect((await run.outcome).error?.message).toContain('invalid audio')
    expect(f.contexts[0].outputs).toHaveLength(0); assertReleased(f)
  })

it('rejects audio before ready and fails closed on server error, disconnect or microphone loss', async () => {
  for (const reason of ['early-audio', 'server-error', 'close', 'microphone']) {
    const f = fixture(), run = f.start(); await flush()
    const socket = f.sockets[0]
    socket.open()
    if (reason !== 'early-audio') socket.message('{"type":"ready"}')
    if (reason === 'early-audio') socket.message(pcm(1))
    if (reason === 'server-error') socket.message('{"type":"error","message":"not displayed"}')
    if (reason === 'close') socket.onclose?.()
    if (reason === 'microphone') f.track.onended?.()
    const result = await run.outcome
    expect(result.ok).toBe(false)
    expect(result.error?.message).not.toContain('not displayed')
    assertReleased(f)
  }
})

it('bounds the microphone upload backlog', async () => {
  const f = fixture(), run = await connected(f)
  f.sockets[0].bufferedAmount = 128001
  f.worklets[0].processor.feed(new Float32Array(1536).fill(0.5))
  expect((await run.outcome).error?.message).toContain('too slow')
  assertReleased(f)
})

it('drains a 17.2-second burst in order with short scheduling lookahead and stays Speaking through its tail', async () => {
  const f = fixture(), run = await connected(f)
  const socket = f.sockets[0], context = f.contexts[0]
  const seconds = 17.2
  const frames = Array.from({ length: seconds * 10 }, (_, i) => new Int16Array(2400).fill(i + 1).buffer)
  for (const frame of frames) socket.message(frame)
  expect(context.outputs.length).toBeLessThanOrEqual(3)
  socket.message('{"type":"ready"}')
  expect(f.states.mock.calls).toEqual([['listening'], ['speaking']])

  let ended = 0
  for (let tick = 1; tick <= seconds * 40 + 2; tick++) {
    context.currentTime = 10 + tick / 40
    while (ended < context.outputs.length) {
      const source = context.outputs[ended]
      const [start] = source.start.mock.calls[0]
      if (start + source.buffer.duration > context.currentTime + 1e-9) break
      ended++
      source.end()
    }
    await vi.advanceTimersByTimeAsync(25)
    if (tick < seconds * 40) expect(f.states).toHaveBeenLastCalledWith('speaking')
  }
  expect(ended).toBe(frames.length)
  expect(context.outputs.map(source => source.buffer.data[0] * 32768)).toEqual(frames.map((_, i) => i + 1))
  for (const [i, source] of context.outputs.entries()) {
    expect(source.start.mock.calls[0][0]).toBeCloseTo(10 + i / 10, 6)
    expect(source.disconnect).toHaveBeenCalledOnce()
  }
  expect(f.states.mock.calls).toEqual([['listening'], ['speaking'], ['listening']])
  run.control.abort()
  expect((await run.outcome).ok).toBe(true)
  assertReleased(f)
})

it.each(['interruption', 'stop'] as const)('%s clears scheduled sources and the unscheduled tail', async action => {
  const f = fixture(), run = await connected(f)
  const socket = f.sockets[0], context = f.contexts[0]
  socket.message(new Int16Array(96_000).fill(123).buffer)
  const sources = [...context.outputs]
  const lateEnd = sources[0].onended
  expect(sources.length).toBeGreaterThan(0)
  expect(sources.length).toBeLessThan(40)
  if (action === 'interruption') socket.message('{"type":"interrupted"}')
  else run.control.abort()
  context.currentTime += 5
  lateEnd?.()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(context.outputs).toEqual(sources)
  for (const source of sources) {
    expect(source.stop).toHaveBeenCalledOnce()
    expect(source.disconnect).toHaveBeenCalledOnce()
  }
  if (action === 'interruption') {
    expect(f.states).toHaveBeenLastCalledWith('listening')
    socket.message(pcm(456))
    expect(context.outputs.at(-1)?.buffer.data[0]).toBe(456 / 32768)
    run.control.abort()
  } else expect(f.states).toHaveBeenLastCalledWith('speaking')
  expect((await run.outcome).ok).toBe(true)
  assertReleased(f)
})

it('bounds the combined scheduled audio and PCM backlog to 60 seconds', async () => {
  const f = fixture(), run = await connected(f)
  const socket = f.sockets[0], context = f.contexts[0]
  for (let i = 0; i < 15; i++) socket.message(new Int16Array(96_000).buffer)
  expect(f.states).toHaveBeenLastCalledWith('speaking')
  expect(context.outputs.length).toBeLessThanOrEqual(3)
  socket.message(pcm(1))
  expect((await run.outcome).error?.message).toContain('Playback fell behind')
  assertReleased(f)
})

it.each(['ask', 'bot'] as const)('direct %s entry performs two PCM turns and interruption, then Stop cleans up', async role => {
  const f = fixture()
  const session = createDirectVoiceSession({
    allowed: true, origin, role, language: 'en-US', getToken: f.getToken,
  })
  const pending = session.start()
  try {
    await flush()
    expect(f.sockets).toHaveLength(1)
    const socket = f.sockets[0]
    socket.open()
    socket.message('{"type":"ready"}')
    expect(JSON.parse(socket.frames[0] as string)).toMatchObject({ type: 'start', role, language: 'en-US', captions: false })
    for (let turn = 0; turn < 2; turn++) {
      expect(session.getSnapshot().phase).toBe('listening')
      f.worklets[0].processor.feed(new Float32Array(1536).fill(turn ? -0.2 : 0.2))
      expect(socket.frames.filter(frame => frame instanceof ArrayBuffer)).toHaveLength(turn + 1)
      socket.message(new Int16Array([0, 1024, -1024, 0]).buffer)
      expect(session.getSnapshot().phase).toBe('speaking')
      socket.message('{"type":"interrupted"}')
      expect(session.getSnapshot().phase).toBe('listening')
    }
    expect(f.getToken).toHaveBeenCalledExactlyOnceWith({ authorizationParams: { audience: LIVE_VOICE_AUDIENCE } })
  } finally {
    session.stop()
    await pending
  }
  expect(session.getSnapshot().phase).toBe('idle')
  expect(f.track.stop).toHaveBeenCalledTimes(1)
  expect(f.contexts[0].close).toHaveBeenCalledTimes(1)
  expect(f.sockets[0].close).toHaveBeenCalledTimes(1)
})

it('pre-aborted entry acquires no microphone or AudioContext', async () => {
  const f = fixture(), control = new AbortController(); control.abort()
  await expect(runLiveVoice({
    origin, role: 'ask', language: 'en-US', token: f.getToken, signal: control.signal, onState: f.states,
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.contexts).toHaveLength(0); expect(f.getUserMedia).not.toHaveBeenCalled()
})

it('real entry supports 8kHz capture by delivering the full 16kHz PCM frame rate', async () => {
  const f = fixture({ rate: 8000 }), run = f.start()
  await flush()
  expect(f.sockets).toHaveLength(1)
  f.sockets[0].open(); f.sockets[0].message('{"type":"ready"}')
  f.worklets[0].processor.feed(new Float32Array(10240).fill(0.5))
  const frames = f.sockets[0].frames.filter(frame => frame instanceof ArrayBuffer)
  expect(frames).toHaveLength(40)
  expect(frames.every(frame => frame.byteLength === 1024)).toBe(true)
  run.control.abort(); await run.outcome
})

it.each([48000, 8000])('actual entry and %iHz worklet exchange two duplex PCM turns over real loopback HTTP/WebSocket', async rate => {
  vi.useRealTimers()
  const require = createRequire(import.meta.url)
  const wire = require('ws') as {
    WebSocket: new (url: string | URL, protocols: string[], options: { origin: string }) => WebSocket
    WebSocketServer: new (options: {
      server: Server; handleProtocols: (protocols: Set<string>) => string | false
    }) => { on: (event: 'connection', listener: (socket: WebSocket, request: IncomingMessage) => void) => void
      clients: Set<WebSocket>; close: (callback: () => void) => void }
  }
  const requests: { url?: string; authorization?: string; method?: string }[] = []
  const received: (Record<string, unknown> | Int16Array)[] = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization, method: request.method })
    response.writeHead(201, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ticket }))
  })
  const sockets = new wire.WebSocketServer({ server,
    handleProtocols: protocols => protocols.has('pdao.voice.v1') ? 'pdao.voice.v1' : false })
  let inputTurns = 0
  const stopped = deferred<void>()
  sockets.on('connection', socket => {
    socket.addEventListener('message', event => {
      if (typeof event.data === 'string') {
        const control = JSON.parse(event.data)
        received.push(control)
        if (control.type === 'start') socket.send('{"type":"ready"}')
        if (control.type === 'stop') stopped.resolve()
      } else {
        const bytes = Buffer.from(event.data as ArrayBuffer)
        received.push(new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)))
        inputTurns++
        if (inputTurns === 1) {
          socket.send(new Int16Array(72000).fill(8192))
          socket.send(new Int16Array(72000).fill(-8192))
        } else {
          socket.send('{"type":"interrupted"}')
          socket.send(new Int16Array([0, 16384, -16384]))
        }
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback test address')
  const local = `http://127.0.0.1:${address.port}`
  const f = fixture({ rate })
  class BrowserWire extends wire.WebSocket {
    constructor(url: URL | string, protocols: string[]) {
      if (String(url) !== local.replace('http:', 'ws:') + '/v1/voice') throw new Error('Non-loopback WebSocket denied')
      super(url, protocols, { origin: 'http://localhost:5173' })
    }
  }
  vi.stubGlobal('WebSocket', BrowserWire)
  const localFetch = vi.fn((url: string, init: RequestInit) => {
    if (url !== local + '/v1/voice/tickets') throw new Error('Non-loopback HTTP denied')
    return actualFetch(url, init)
  })
  vi.stubGlobal('fetch', localFetch)
  let run: ReturnType<typeof f.start> | undefined
  try {
    run = f.start({ origin: local })
    await vi.waitFor(() => expect(f.states).toHaveBeenLastCalledWith('listening'), { timeout: 5000 })
    const microphone = f.worklets[0].processor, context = f.contexts[0]
    microphone.feed(new Float32Array(rate / 16000 * 512).fill(0.25))
    await vi.waitFor(() => expect(context.outputs).toHaveLength(3), { timeout: 5000 })
    const scheduled = [...context.outputs]
    expect(context.outputs[0].start).toHaveBeenCalledWith(10)
    expect(context.outputs[1].start.mock.calls[0][0]).toBeCloseTo(10.1)
    microphone.feed(new Float32Array(rate / 16000 * 512).fill(-0.5))
    await vi.waitFor(() => expect(context.outputs).toHaveLength(4), { timeout: 5000 })
    for (const source of scheduled) expect(source.stop).toHaveBeenCalledOnce()
    const next = context.outputs[3]
    expect(next.start).toHaveBeenCalledWith(10)
    expect(Array.from(next.buffer.data)).toEqual([0, 0.5, -0.5])
    next.end()
    expect(f.states).toHaveBeenLastCalledWith('listening')
    expect(inputTurns).toBe(2)
    const audio = received.filter((value): value is Int16Array => value instanceof Int16Array)
    expect(audio).toHaveLength(2)
    expect(audio[0]).toEqual(new Int16Array(512).fill(8192))
    expect(audio[1]).toEqual(new Int16Array(512).fill(-16384))
    expect(received[0]).toEqual({ type: 'start', role: 'ask', language: 'en-US', captions: false })
    expect(requests).toEqual([{ url: '/v1/voice/tickets', method: 'POST', authorization: 'Bearer ' + token }])
    run.control.abort()
    expect((await run.outcome).ok).toBe(true)
    await stopped.promise
    assertReleased(f)
  } finally {
    run?.control.abort()
    for (const socket of sockets.clients) socket.close()
    await new Promise<void>(resolve => sockets.close(resolve))
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
  }
})
