import captureUrl from './liveVoiceCapture.js?url&no-inline'
import type { BotPolicy } from './botPolicy'
import type { ReviewedVoiceQuote } from './reviewedVoiceQuote'
import type { PrivacyMode } from './localMandate'

export type LiveVoiceRole = 'ask' | 'bot'
const strategies = ['Momentum', 'DCA', 'Mean reversion', 'Launch scout', 'Copy-trade research', 'Custom'] as const
const networks = ['Solana Mainnet', 'Base', 'Ethereum'] as const
const tickers = ['SOL', 'USDC', 'ETH', 'BTC', 'USDT', 'PDAO'] as const
type WatchSymbol = typeof tickers[number]
export type VoiceBotPlanning = Readonly<{
  status: 'saved' | 'draft'
  strategy?: typeof strategies[number]
  network?: typeof networks[number]
  slippageBps?: number
  stopLossPct?: number
  takeProfitPct?: number
  watchSymbols?: readonly WatchSymbol[]
}>
export type VoicePolicy = { maxOrderUsd?: number; dailyBudgetUsd?: number; privacyMode?: PrivacyMode; planning?: VoiceBotPlanning }
export type LiveVoiceState = 'connecting' | 'listening' | 'speaking'
export const LIVE_VOICE_AUDIENCE = 'https://wallet.privatedao.org/api'
export const VOICE_QUOTE_EXPIRED = 'This quote expired. Request a fresh quote, then start Talk again.'

/** Only the reviewed, read-only representation may enter an audio start frame. */
export function copyVoiceQuote(quote: Readonly<ReviewedVoiceQuote>): Readonly<ReviewedVoiceQuote> {
  return Object.freeze({
    reference: quote.reference, expiresAt: quote.expiresAt,
    network: quote.network, provider: quote.provider,
    inputMint: quote.inputMint, outputMint: quote.outputMint,
    inputAmount: quote.inputAmount, estimatedOutput: quote.estimatedOutput, minimumOutput: quote.minimumOutput,
    slippageBps: quote.slippageBps, platformFeeBps: quote.platformFeeBps, feeMint: quote.feeMint,
    networkFeeCeilingSol: quote.networkFeeCeilingSol, rentCeilingSol: quote.rentCeilingSol,
  })
}

export function voiceQuoteIsCurrent(quote: Readonly<ReviewedVoiceQuote>, now = Date.now()): boolean {
  return Number.isSafeInteger(quote.expiresAt) && quote.expiresAt > now && quote.expiresAt - now <= 25_000
}

export function nativeVoiceUsbQaEnabled(mode: string, optIn: unknown, platform: string): boolean {
  return mode === 'voice-usb-qa' && optIn === 'enabled' && platform === 'android'
}

export function trustedVoiceOrigin(value: unknown, pageOrigin: string, dev: boolean, nativeUsbQa = false): string | undefined {
  if (value === 'https://voice.privatedao.org') return value
  if (nativeUsbQa && value === 'https://localhost:9443' && pageOrigin === 'https://localhost') return value
  if (dev && value === 'http://127.0.0.1:8787' && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(pageOrigin)) return value
}

export function voicePolicy(maxOrder: string, dailyBudget: string, privacyMode?: PrivacyMode): VoicePolicy {
  const result: VoicePolicy = {}
  for (const [field, raw] of [['maxOrderUsd', maxOrder], ['dailyBudgetUsd', dailyBudget]] as const) {
    const value = Number(raw)
    if (raw.trim() && Number.isFinite(value) && value >= 0 && value <= 1_000_000) result[field] = value
  }
  if (privacyMode === 'public_only' || privacyMode === 'private_only' || privacyMode === 'mixed') result.privacyMode = privacyMode
  return result
}

function bounded(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum
}

type PlanningInput = Partial<Record<keyof VoiceBotPlanning, unknown>>
type PolicyInput = Omit<VoicePolicy, 'planning'> & { planning?: PlanningInput }

/** Project just the allowed values, including when a JS caller supplies extra properties. */
export function copyBotVoicePolicy(policy: PolicyInput): VoicePolicy {
  const result: VoicePolicy = {}
  if (bounded(policy.maxOrderUsd, 1_000_000)) result.maxOrderUsd = policy.maxOrderUsd
  if (bounded(policy.dailyBudgetUsd, 1_000_000)) result.dailyBudgetUsd = policy.dailyBudgetUsd
  const p = policy.planning
  if ((!p || p.network === 'Solana Mainnet') &&
      (policy.privacyMode === 'public_only' || policy.privacyMode === 'private_only' || policy.privacyMode === 'mixed')) {
    result.privacyMode = policy.privacyMode
  }
  if (p?.status === 'saved' || p?.status === 'draft') {
    const strategy = strategies.find(s => s === p.strategy)
    const network = networks.find(n => n === p.network)
    const symbols = Array.isArray(p.watchSymbols) && p.watchSymbols.length <= tickers.length
      ? [...new Set(p.watchSymbols.filter((s): s is WatchSymbol => tickers.some(ticker => ticker === s)))] : []
    result.planning = {
      status: p.status, ...(strategy && { strategy }), ...(network && { network }),
      ...(bounded(p.slippageBps, 10_000) && { slippageBps: p.slippageBps }),
      ...(bounded(p.stopLossPct, 1_000) && { stopLossPct: p.stopLossPct }),
      ...(bounded(p.takeProfitPct, 1_000) && { takeProfitPct: p.takeProfitPct }),
      ...(symbols.length > 0 && { watchSymbols: symbols }),
    }
  }
  return result
}

type BotVoiceFields = Pick<BotPolicy, 'strategy' | 'network' | 'maxOrder' | 'dailyBudget' | 'slippage' | 'stopLoss' | 'takeProfit' | 'privacyMode'>
export function buildBotVoicePolicy(policy: BotVoiceFields & { tokens?: string }, saved: boolean): VoicePolicy {
  const number = (raw: string) => {
    const value = raw.trim()
    return /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : undefined
  }
  // Match whole symbolic labels. A mint, unsupported symbol or prose never enters a frame.
  const watch = new Set(policy.tokens?.split(/[\s,]+/).map(symbol => symbol.replace(/^\$/, '').toUpperCase()))
  return copyBotVoicePolicy({
    maxOrderUsd: number(policy.maxOrder), dailyBudgetUsd: number(policy.dailyBudget), privacyMode: policy.privacyMode,
    planning: {
      status: saved ? 'saved' : 'draft', strategy: policy.strategy, network: policy.network,
      slippageBps: number(policy.slippage), stopLossPct: number(policy.stopLoss), takeProfitPct: number(policy.takeProfit),
      watchSymbols: tickers.filter(ticker => watch.has(ticker)),
    },
  })
}

type LiveVoiceOptions = {
  origin: string
  role: LiveVoiceRole
  language: string
  policy?: VoicePolicy
  quote?: Readonly<ReviewedVoiceQuote>
  token: () => Promise<string>
  signal: AbortSignal
  onState: (state: LiveVoiceState) => void
  onCaption?: (role: 'user' | 'assistant', text: string) => void
}

const playbackSampleRate = 24_000
const playbackCapacity = 60 * playbackSampleRate
const playbackChunkSamples = playbackSampleRate / 10
const playbackLookahead = 0.25
const playbackSourceLimit = 12

// Resolves on a deliberate stop, rejects on a transport or device failure.
// The signal also owns resources acquired after an in-flight permission prompt.
export async function runLiveVoice(options: LiveVoiceOptions): Promise<void> {
  const { origin, role, language, signal, onState, onCaption } = options
  signal.throwIfAborted()
  const policy = role === 'bot' && options.policy ? copyBotVoicePolicy(options.policy) : undefined
  const quote = options.quote ? copyVoiceQuote(options.quote) : undefined
  if (quote && !voiceQuoteIsCurrent(quote)) throw new Error(VOICE_QUOTE_EXPIRED)
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) throw new Error('This device needs microphone access and Web Audio for live voice.')
  const context = new AudioContext()
  let resolveSession: () => void
  let rejectSession: (error: Error) => void
  const finished = new Promise<void>((resolve, reject) => {
    resolveSession = resolve
    rejectSession = reject
  })
  // A close/error can arrive while the microphone setup is still pending.
  void finished.catch(() => {})
  const outputs = new Set<AudioBufferSourceNode>()
  let stream: MediaStream | undefined, socket: WebSocket | undefined, input: AudioWorkletNode | undefined
  let ready = false, playbackAt = 0, closed = false
  let playback: Int16Array | undefined, readAt = 0, queuedSamples = 0
  let playbackTimer: ReturnType<typeof setTimeout> | undefined
  let quoteDeadline: ReturnType<typeof setTimeout> | undefined
  let speaking = false
  const flush = () => {
    clearTimeout(playbackTimer)
    playbackTimer = undefined
    queuedSamples = 0
    readAt = 0
    speaking = false
    for (const source of outputs) {
      source.onended = null
      source.stop()
      source.disconnect()
    }
    outputs.clear()
    playbackAt = 0
  }
  const close = () => {
    if (closed) return
    closed = true
    ready = false
    clearTimeout(quoteDeadline)
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'stop' }))
    socket?.close()
    stream?.getTracks().forEach(track => track.stop())
    if (input) { input.port.onmessage = null; input.disconnect() }
    flush()
    playback = undefined
    if (context.state !== 'closed') void context.close().catch(() => {})
  }
  const stop = () => { close(); resolveSession() }
  const fail = (message: string) => { if (!closed) { close(); rejectSession(new Error(message)) } }
  const canContinue = () => {
    if (closed) return false
    if (quote && !voiceQuoteIsCurrent(quote)) { fail(VOICE_QUOTE_EXPIRED); return false }
    return true
  }
  const pumpPlayback = () => {
    if (!canContinue() || !speaking) return
    clearTimeout(playbackTimer)
    playbackTimer = undefined
    try {
      if (playback && queuedSamples) {
        playbackAt = Math.max(context.currentTime, playbackAt)
        const horizon = context.currentTime + playbackLookahead
        while (queuedSamples && playbackAt < horizon && outputs.size < playbackSourceLimit) {
          const count = Math.min(queuedSamples, playbackChunkSamples)
          const buffer = context.createBuffer(1, count, playbackSampleRate)
          const samples = buffer.getChannelData(0)
          for (let i = 0; i < count; i++) samples[i] = playback[(readAt + i) % playbackCapacity] / 32768

          const source = context.createBufferSource()
          source.buffer = buffer
          source.connect(context.destination)
          source.onended = () => {
            if (!outputs.delete(source)) return
            source.disconnect()
            pumpPlayback()
          }
          try { source.start(playbackAt) }
          catch (error) { source.disconnect(); throw error }
          outputs.add(source)
          playbackAt += buffer.duration
          readAt = (readAt + count) % playbackCapacity
          queuedSamples -= count
        }
      }
      if (queuedSamples) {
        playbackTimer = setTimeout(pumpPlayback, 25)
      } else if (!outputs.size) {
        speaking = false
        onState('listening')
      }
    } catch {
      fail('Device audio playback could not continue. Start a new voice session.')
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  if (quote) quoteDeadline = setTimeout(() => fail(VOICE_QUOTE_EXPIRED), Math.max(0, quote.expiresAt - Date.now()))
  let deadline: ReturnType<typeof setTimeout> | undefined
  const setup = async () => {
    await context.resume()
    if (!canContinue()) return
    const media = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    }, video: false })
    if (!canContinue()) { media.getTracks().forEach(track => track.stop()); return }
    stream = media
    for (const track of media.getAudioTracks()) track.onended = () => fail('The microphone was disconnected.')
    await context.audioWorklet.addModule(captureUrl)
    if (!canContinue()) return
    input = new AudioWorkletNode(context, 'pdao-live-voice')
    context.createMediaStreamSource(media).connect(input)
    input.connect(context.destination) // Worklet output is silent. Only the remote model plays.
    const bearer = await options.token()
    if (!canContinue()) return
    const response = await fetch(`${origin}/v1/voice/tickets`, {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, credentials: 'omit',
      redirect: 'error', cache: 'no-store', signal,
    })
    if (!canContinue()) return
    if (!response.ok) throw new Error(response.status === 429 ? 'Live voice usage limit reached.' :
      response.status === 401 || response.status === 403 ? 'Sign in to use live voice.' : 'The live voice service is unavailable.')
    const { ticket } = await response.json()
    if (!/^[A-Za-z0-9_-]{20,256}$/.test(typeof ticket === 'string' ? ticket : '')) throw new Error('The voice service returned an invalid session.')
    if (!canContinue()) return
    const url = new URL('/v1/voice', origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const connection = new WebSocket(url, ['pdao.voice.v1', `pdao.ticket.${ticket}`])
    socket = connection
    connection.binaryType = 'arraybuffer'
    deadline = setTimeout(() => fail('The live voice service took too long to connect.'), 20000)
    connection.onopen = () => {
      if (!canContinue()) return
      if (connection.protocol !== 'pdao.voice.v1') { fail('The voice service did not accept the audio protocol.'); return }
      connection.send(JSON.stringify({ type: 'start', role, language, captions: Boolean(onCaption),
        ...(policy ? { policy } : {}),
        ...(quote ? { quote } : {}) }))
    }
    connection.onclose = () => fail('The live voice connection closed.')
    connection.onerror = () => fail('The live voice service could not be reached.')
    input.port.onmessage = event => {
      if (!canContinue() || !ready || connection.readyState !== WebSocket.OPEN) return
      if (connection.bufferedAmount > 128000) { fail('The connection is too slow for live voice.'); return }
      connection.send(event.data)
    }
    connection.onmessage = event => {
      if (!canContinue()) return
      if (typeof event.data === 'string') {
        try {
          const message = JSON.parse(event.data)
          if (message.type === 'ready' && !ready) {
            clearTimeout(deadline); ready = true; onState('listening')
          } else if (message.type === 'interrupted' && ready) {
            flush(); onState('listening')
          } else if (message.type === 'caption' && ready && onCaption &&
            ['assistant', 'user'].includes(message.role) && typeof message.text === 'string' && message.text.length <= 6000) {
            onCaption(message.role, message.text)
          } else if (message.type === 'error') fail(message.code === 'quote_expired'
            ? VOICE_QUOTE_EXPIRED : 'The voice service could not continue this session.')
        } catch { fail('The voice service sent an unreadable message.') }
        return
      }
      if (!ready || !(event.data instanceof ArrayBuffer) || !event.data.byteLength || event.data.byteLength % 2 || event.data.byteLength > 192000) {
        fail('The voice service sent invalid audio.')
        return
      }
      const pcm = new Int16Array(event.data)
      const scheduledSamples = Math.max(0, Math.round((playbackAt - context.currentTime) * playbackSampleRate))
      if (queuedSamples + scheduledSamples + pcm.length > playbackCapacity) {
        fail('Playback fell behind. Start a new voice session.')
        return
      }
      playback ??= new Int16Array(playbackCapacity)
      const writeAt = (readAt + queuedSamples) % playbackCapacity
      const first = Math.min(pcm.length, playbackCapacity - writeAt)
      playback.set(pcm.subarray(0, first), writeAt)
      if (first < pcm.length) playback.set(pcm.subarray(first))
      queuedSamples += pcm.length
      if (!speaking) {
        speaking = true
        onState('speaking')
      }
      pumpPlayback()
    }
  }
  try {
    void setup().catch(reason => fail(reason?.name === 'NotAllowedError' ?
      'Allow microphone access to start live voice.' : reason instanceof TypeError ?
        'The voice service or device audio is unavailable.' : reason?.message || 'Could not start live voice.'))
    await finished
  } finally { clearTimeout(deadline); signal.removeEventListener('abort', stop); close() }
}
