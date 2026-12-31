/** Published account reads only. The simulation harness is never a browser dependency. */
import { WALLET_API_ORIGIN } from './walletApiOrigin'

export const BILLING_API_AUDIENCE = 'https://wallet.privatedao.org/api'
export const BILLING_API_ORIGIN = WALLET_API_ORIGIN

export type PublishedBillingStatus = {
  schemaVersion: 1
  mode: 'unconfigured'
  commercialStatus: 'not_configured'
  paidAccess: false
  offers: []
  access: []
  asOf: string
}

export class BillingReadError extends Error {
  readonly code: 'authorize' | 'unavailable' | 'invalid_status'
  constructor(code: 'authorize' | 'unavailable' | 'invalid_status') {
    super(code)
    this.name = 'BillingReadError'
    this.code = code
  }
}

export function parsePublishedBillingStatus(value: unknown): PublishedBillingStatus {
  const record = value as Partial<PublishedBillingStatus> | null
  // Future paid modes require an explicitly reviewed contract. Never interpret
  // a simulated grant as paid or display caller-provided checkout links.
  if (!record || record.schemaVersion !== 1 || record.mode !== 'unconfigured' ||
      record.commercialStatus !== 'not_configured' || record.paidAccess !== false ||
      !Array.isArray(record.offers) || record.offers.length ||
      !Array.isArray(record.access) || record.access.length ||
      typeof record.asOf !== 'string' || !Number.isFinite(Date.parse(record.asOf))) {
    throw new BillingReadError('invalid_status')
  }
  return { schemaVersion: 1, mode: 'unconfigured', commercialStatus: 'not_configured',
    paidAccess: false, offers: [], access: [], asOf: record.asOf }
}

export type BillingTokenOptions = { authorizationParams: { audience: string } }
type BillingReaderOptions = {
  origin: unknown
  getToken: (options: BillingTokenOptions) => Promise<string | undefined>
  signal: AbortSignal
  fetchImpl?: typeof fetch
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Account read cancelled', 'AbortError'))
    if (signal.aborted) { void promise.catch(() => {}); abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}

export async function readPublishedBillingStatus({
  origin, getToken, signal, fetchImpl = fetch,
}: BillingReaderOptions): Promise<PublishedBillingStatus> {
  if (origin !== BILLING_API_ORIGIN) throw new BillingReadError('unavailable')
  signal.throwIfAborted()
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 12_000)
  const requestSignal = AbortSignal.any([signal, timeout.signal])
  try {
    let token: string | undefined
    try {
      token = await abortable(getToken({
        authorizationParams: { audience: BILLING_API_AUDIENCE },
      }), requestSignal)
    } catch (error) {
      if (requestSignal.aborted) throw error
      const code = error && typeof error === 'object' && 'error' in error ? error.error : undefined
      throw new BillingReadError(['login_required', 'consent_required', 'interaction_required'].includes(String(code))
        ? 'authorize' : 'unavailable')
    }
    requestSignal.throwIfAborted()
    if (!token) throw new BillingReadError('authorize')
    const response = await abortable(fetchImpl(`${BILLING_API_ORIGIN}/v1/billing/status`, {
      method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store', redirect: 'error', credentials: 'omit', signal: requestSignal,
    }), requestSignal)
    requestSignal.throwIfAborted()
    if (response.status === 401 || response.status === 403) throw new BillingReadError('authorize')
    if (!response.ok) throw new BillingReadError('unavailable')
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json') ||
        Number(response.headers.get('content-length') || 0) > 16_384 || !response.body) {
      throw new BillingReadError('invalid_status')
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await abortable(reader.read(), requestSignal)
        requestSignal.throwIfAborted()
        if (done) break
        size += value.byteLength
        if (size > 16_384) throw new BillingReadError('invalid_status')
        chunks.push(value)
      }
    } finally {
      void reader.cancel().catch(() => {})
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    return parsePublishedBillingStatus(JSON.parse(new TextDecoder().decode(bytes)))
  } catch (error) {
    if (signal.aborted) throw new DOMException('Account read cancelled', 'AbortError')
    if (error instanceof BillingReadError) throw error
    throw new BillingReadError('unavailable')
  } finally {
    clearTimeout(timer)
  }
}

export type BillingReadState = {
  owner: string | null
  phase: 'idle' | 'loading' | 'ready' | 'authorize' | 'error'
  status?: PublishedBillingStatus
}

/** One explicit read at a time; no mount, retry, consent or owner-change effects. */
export function createBillingStatusSession(
  read: (signal: AbortSignal) => Promise<PublishedBillingStatus>,
) {
  let snapshot: BillingReadState = { owner: null, phase: 'idle' }
  let current: AbortController | undefined
  let generation = 0
  const listeners = new Set<() => void>()
  const publish = (next: BillingReadState) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const cancel = () => {
    generation++
    current?.abort()
    current = undefined
    publish({ owner: snapshot.owner, phase: 'idle' })
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    setOwner(owner: string | null) {
      if (owner === snapshot.owner) return
      cancel()
      publish({ owner, phase: 'idle' })
    },
    cancel,
    async check() {
      const owner = snapshot.owner
      if (!owner || current) return
      const controller = new AbortController()
      current = controller
      const attempt = ++generation
      publish({ owner, phase: 'loading' })
      try {
        const status = parsePublishedBillingStatus(await read(controller.signal))
        if (generation === attempt) publish({ owner, phase: 'ready', status })
      } catch (error) {
        if (generation === attempt) publish({ owner,
          phase: error instanceof BillingReadError && error.code === 'authorize' ? 'authorize' : 'error' })
      } finally {
        if (generation === attempt) current = undefined
      }
    },
  }
}
