import { proverRequestBody, type ProverInputs } from '@heliuslabs/spr/client'
import { Capacitor } from '@capacitor/core'
import assets from '../../scripts/spr-prover/assets.lock.json'

type Asset = typeof assets.wasm
const maxWitnessBytes = 256 * 1024
const initializationMs = 5 * 60_000
const proofMs = 5 * 60_000

function assetUrl(file: string) {
  const base = new URL(import.meta.env.BASE_URL, location.href)
  const url = new URL(`spr-prover/${file}`, base)
  if (url.origin !== location.origin) throw new Error('Local prover assets must come from this wallet.')
  return url
}

async function checkedBytes(stream: ReadableStream<Uint8Array>, size: number, digest: string, signal: AbortSignal) {
  const bytes = new Uint8Array(size)
  const reader = stream.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let offset = 0
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > size - offset) throw new Error('Local prover asset exceeds its pinned size.')
      bytes.set(value, offset)
      offset += value.byteLength
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    signal.throwIfAborted()
    if (offset !== size || Array.from(hash, n => n.toString(16).padStart(2, '0')).join('') !== digest) {
      throw new Error('Local prover asset integrity check failed.')
    }
    return bytes.buffer
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

async function loadAsset(asset: Asset, signal: AbortSignal) {
  const response = await fetch(assetUrl(asset.file), { signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body) throw new Error('A packaged local prover asset is unavailable.')
  const bytes = await checkedBytes(response.body, asset.downloadSize, asset.downloadSha256, signal)
  if (!asset.compressed) return bytes
  const inflated = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return checkedBytes(inflated, asset.size, asset.sha256, signal)
}

function receive(port: MessagePort, signal: AbortSignal): Promise<{ type?: string; proof?: unknown }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const clear = () => {
      port.onmessage = null
      port.onmessageerror = null
      signal.removeEventListener('abort', stop)
    }
    const stop = () => { clear(); reject(new Error('The local prover stopped.')) }
    signal.addEventListener('abort', stop, { once: true })
    port.onmessageerror = stop
    port.onmessage = event => { clear(); resolve(event.data) }
  })
}

/** Starts one offline proving session. The caller owns cancellation and verifies the returned proof. */
export async function openLocalSolProver(action: 'transfer' | 'self-withdrawal', signal: AbortSignal) {
  signal.throwIfAborted()
  if (action !== 'transfer' && action !== 'self-withdrawal') throw new Error('Unsupported local prover action.')
  const lifetime = new AbortController()
  const channel = new MessageChannel()
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.referrerPolicy = 'no-referrer'
  const close = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    signal.removeEventListener('abort', close)
    channel.port1.postMessage({ op: 'stop' })
    channel.port1.close()
    channel.port2.close()
    frame.remove()
  }
  signal.addEventListener('abort', close, { once: true })
  const init = AbortSignal.any([lifetime.signal, AbortSignal.timeout(initializationMs)])
  try {
    const extension = location.protocol === 'chrome-extension:' || location.protocol === 'moz-extension:'
    // A static .bin URL avoids hosted HTML redirects. Both names must pass the same byte pins.
    const sandbox = extension || Capacitor.isNativePlatform() || import.meta.env.DEV
      ? assets.sandbox : { ...assets.sandbox, file: 'sandbox.bin' }
    const [source, wasm, key, html] = await Promise.all([
      loadAsset(assets.worker, init), loadAsset(assets.wasm, init), loadAsset(assets.key, init), loadAsset(sandbox, init),
    ])
    init.throwIfAborted()
    frame.addEventListener('load', () => {
      // The recipient is opaque. Only public artifacts cross this window channel.
      frame.contentWindow?.postMessage({ action, source, wasm, key }, '*', [channel.port2, source, wasm, key])
    }, { once: true, signal: init })
    const ready = receive(channel.port1, init)
    if (extension) frame.src = assetUrl(assets.sandbox.file).href
    else frame.srcdoc = new TextDecoder().decode(html)
    document.body.append(frame)
    if ((await ready)?.type !== 'ready') throw new Error('The local SOL prover could not initialize.')
  } catch (error) { close(); throw error }

  let used = false
  return { close, async prove(inputs: ProverInputs, requestSignal: AbortSignal): Promise<unknown> {
    if (used) throw new Error('This local prover session has already been used.')
    used = true
    const work = AbortSignal.any([lifetime.signal, requestSignal, AbortSignal.timeout(proofMs)])
    let bytes: Uint8Array<ArrayBuffer> | undefined
    try {
      work.throwIfAborted()
      bytes = new TextEncoder().encode(JSON.stringify(proverRequestBody(inputs)))
      if (!bytes.byteLength || bytes.byteLength > maxWitnessBytes) throw new Error('Unsupported local prover inputs.')
      channel.port1.postMessage({ op: 'prove', body: bytes.buffer }, [bytes.buffer])
      const result = await receive(channel.port1, work)
      if (result?.type !== 'proof') throw new Error('The local prover rejected this spend.')
      return result.proof
    } finally {
      if (bytes?.byteLength) bytes.fill(0)
      close()
    }
  } }
}
