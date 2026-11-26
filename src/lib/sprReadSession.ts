import type { WalletRecord } from './walletVault'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { privateReadMessages, PrivateReadError, type PrivateSnapshot, type PrivateReadFailure } from './sprReadGateway'

function untilLocked<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}

export async function startPrivateRead(
  record: WalletRecord, passphrase: string, origin: unknown,
  getToken: (options: { authorizationParams: { audience: string } }) => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<PrivateSnapshot> {
  signal.throwIfAborted()
  if (origin !== BILLING_API_ORIGIN) throw new PrivateReadError('unavailable')
  let token: string | undefined
  try { token = await untilLocked(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), signal) }
  catch (error) {
    signal.throwIfAborted()
    const code = error && typeof error === 'object' && 'error' in error ? String(error.error) : ''
    throw new PrivateReadError(['consent_required', 'login_required', 'interaction_required'].includes(code) ? 'authorize' : 'unavailable')
  }
  signal.throwIfAborted()
  if (!token) throw new PrivateReadError('authorize')
  const worker = new Worker(new URL('./sprPrivateRead.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await untilLocked(new Promise<PrivateSnapshot>((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.snapshot) resolve(data.snapshot)
        else reject(new PrivateReadError(Object.hasOwn(privateReadMessages, data.failure) ? data.failure as PrivateReadFailure : 'invalid'))
      }
      worker.onerror = () => reject(new PrivateReadError('runtime'))
      worker.postMessage({ record, passphrase, token })
    }), signal)
  } finally { worker.terminate() }
}
