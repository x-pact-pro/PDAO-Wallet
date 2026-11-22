import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { BedrockRuntimeClient, InvokeModelWithBidirectionalStreamCommand } from '@aws-sdk/client-bedrock-runtime'
import { NodeHttp2Handler } from '@smithy/node-http-handler'

export const MODEL_ID = 'amazon.nova-2-sonic-v1:0'
const pcm = { mediaType: 'audio/lpcm', audioType: 'SPEECH', sampleSizeBits: 16, channelCount: 1, encoding: 'base64' }
const text = { mediaType: 'text/plain' }
const projectContext = readFileSync(new URL('./trusted-project-context.txt', import.meta.url), 'utf8').trim()

export function systemPrompt({ role, language, policy }) {
  return [
    `You are PrivateDAO's ${role === 'bot' ? 'read-only Bot guidance assistant' : 'Ask PDAO assistant'}. Speak concisely in ${language}.`,
    'Explain concepts only. You have no live tools, wallet access, account data, trading, payment or signing authority. Never request or repeat a recovery phrase, private key, password or access token. Never claim to have checked current balances, prices, receipts or executed an action.',
    projectContext,
    ...(policy ? [`User-supplied planning limits in USD, for discussion only: ${JSON.stringify(policy)}.`] : []),
  ].join('\n')
}

export function createNovaClient(region) {
  return new BedrockRuntimeClient({
    region,
    maxAttempts: 1,
    requestHandler: new NodeHttp2Handler({ disableConcurrentStreams: false, maxConcurrentStreams: 8 }),
  })
}

export function openNovaConversation(client, options, { signal, ready, audio, interrupted, caption }) {
  const promptName = randomUUID()
  const contentName = randomUUID()
  const system = randomUUID()
  const queue = []
  let ended = false
  let wake
  let bytesQueued = 0
  const send = (kind, data, bytes = 0) => {
    queue.push({ value: { chunk: { bytes: Buffer.from(JSON.stringify({ event: { [kind]: data } })) } }, bytes })
    wake?.()
  }
  send('sessionStart', {
    inferenceConfiguration: { maxTokens: 512, topP: 0.9, temperature: 0.4 },
    turnDetectionConfiguration: { endpointingSensitivity: 'MEDIUM' },
  })
  send('promptStart', { promptName, textOutputConfiguration: text,
    audioOutputConfiguration: { ...pcm, sampleRateHertz: 24000, voiceId: 'matthew' } })
  send('contentStart', { promptName, contentName: system, type: 'TEXT', role: 'SYSTEM', interactive: true, textInputConfiguration: text })
  send('textInput', { promptName, contentName: system, content: systemPrompt(options) })
  send('contentEnd', { promptName, contentName: system })
  send('contentStart', { promptName, contentName, type: 'AUDIO', role: 'USER', interactive: true,
    audioInputConfiguration: { ...pcm, sampleRateHertz: 16000 } })

  const body = (async function* () {
    const notify = () => wake?.()
    signal.addEventListener('abort', notify, { once: true })
    try {
      while (!signal.aborted) {
        if (!queue.length) {
          if (ended) return
          await new Promise(resolve => { wake = resolve })
          wake = undefined
          continue
        }
        const { value, bytes } = queue.shift()
        bytesQueued -= bytes
        yield value
      }
    } finally {
      queue.length = 0
      signal.removeEventListener('abort', notify)
    }
  })()

  const done = (async () => {
    const response = await client.send(new InvokeModelWithBidirectionalStreamCommand({ modelId: MODEL_ID, body }), { abortSignal: signal })
    if (!response.body) throw new Error('Missing Nova output stream')
    if (signal.aborted) return
    ready()
    await forwardOutput(response.body, { audio, interrupted, caption })
  })()

  return {
    done,
    sendAudio(data) {
      if (ended || signal.aborted || bytesQueued + data.length > 64_000) return false
      bytesQueued += data.length
      send('audioInput', { promptName, contentName, content: data.toString('base64') }, data.length)
      return true
    },
    stop() {
      if (ended) return
      ended = true
      // Discard pending mic frames so teardown is not queued behind a backlog.
      if (bytesQueued) {
        for (let index = queue.length - 1; index >= 0; index--) if (queue[index].bytes) queue.splice(index, 1)
        bytesQueued = 0
      }
      send('contentEnd', { promptName, contentName })
      send('promptEnd', { promptName })
      send('sessionEnd', {})
    },
  }
}

export async function forwardOutput(body, { audio, interrupted, caption }) {
  const captions = new Map()
  let currentCompletion
  let interruptedCompletion
  let audioContent
  let discardedAudio
  let awaitingAudio = false
  for await (const message of body) {
    if (!message.chunk?.bytes) {
      const code = Object.keys(message).find(key => key.endsWith('Exception'))
      throw Object.assign(new Error('Nova stream failed'), { name: code ?? 'StreamError' })
    }
    const event = JSON.parse(Buffer.from(message.chunk.bytes).toString('utf8')).event
    if (!event) throw new Error('Malformed Nova event')
    if (event.toolUse) throw new Error('Unexpected tool request')
    if (event.completionStart) currentCompletion = event.completionStart.completionId
    const completion = (event.contentEnd ?? event.completionEnd ?? event.textOutput)?.completionId ?? currentCompletion
    const control = event.textOutput?.content?.trim()
    // AWS emits an INTERRUPTED content stop reason. Recognize the legacy JSON signal as well.
    const bargeIn = event.contentEnd?.stopReason === 'INTERRUPTED' || event.completionEnd?.stopReason === 'INTERRUPTED' ||
      (control?.startsWith('{') && control.length < 100 && /^\{\s*"interrupted"\s*:\s*true\s*\}$/.test(control))
    if (bargeIn && (!awaitingAudio || interruptedCompletion !== completion)) {
      interruptedCompletion = completion
      discardedAudio = audioContent
      awaitingAudio = true
      captions.clear()
      interrupted()
    }
    if (bargeIn) continue
    const start = event.contentStart
    // Nova may start a new AUDIO block inside the same completion after barge-in.
    if (start?.type === 'AUDIO' && start.role === 'ASSISTANT' && start.contentId && start.contentId !== discardedAudio) {
      audioContent = start.contentId
      awaitingAudio = false
    }
    const chunk = event.audioOutput
    if (chunk && !awaitingAudio && (!discardedAudio || chunk.contentId !== discardedAudio)) {
      if (typeof chunk.content !== 'string' || chunk.content.length > 262_144) throw new Error('Malformed Nova audio')
      const output = Buffer.from(chunk.content, 'base64')
      if (!output.length || output.length % 2 !== 0 || output.toString('base64') !== chunk.content) throw new Error('Malformed Nova audio')
      audioContent = chunk.contentId ?? audioContent
      audio(output)
    }
    if (!caption) continue
    if (start?.type === 'TEXT' && ['USER', 'ASSISTANT'].includes(start.role) && captions.size < 12) {
      const stage = typeof start.additionalModelFields === 'string' ? JSON.parse(start.additionalModelFields)?.generationStage : undefined
      if (stage === 'FINAL') captions.set(start.contentId, { role: start.role.toLowerCase(), text: '' })
    }
    const output = event.textOutput
    if (output && captions.has(output.contentId) && typeof output.content === 'string') {
      const entry = captions.get(output.contentId)
      entry.text = (entry.text + output.content).slice(0, 1200)
    }
    if (event.contentEnd && captions.has(event.contentEnd.contentId)) {
      const entry = captions.get(event.contentEnd.contentId)
      captions.delete(event.contentEnd.contentId)
      if (entry.text.trim()) caption(entry.role, entry.text.trim())
    }
  }
}
