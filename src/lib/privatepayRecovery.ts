import { canonical, object, type PaymentOwner } from './privatepay.ts'
import { privatePayRecordOrigin } from './exchangeOrigin.ts'

export type RecoveryStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void | Promise<void>
  removeItem(key: string): void | Promise<void>
}
export const recoveryKey = ({ accountScope, payer }: PaymentOwner) => canonical({ accountScope, payer })
export class CheckoutChanged extends Error {
  constructor() { super('This checkout changed in another window. Review the current attempt before continuing.') }
}

/** One durable attempt per signed-in scope and payer. Wallet provider discovery IDs can change on reopen. */
export async function openPrivatePayRecovery(owner: PaymentOwner, legacy: Storage = sessionStorage) {
  const key = recoveryKey(owner)
  const legacyKeys: string[] = []
  const legacyPrefix = 'pdao-privatepay:v1:'
  for (let i = 0; i < legacy.length; i++) {
    const name = legacy.key(i)
    if (!name?.startsWith(legacyPrefix)) continue
    const scope = JSON.parse(decodeURIComponent(name.slice(legacyPrefix.length))) as PaymentOwner
    if (recoveryKey(scope) === key) legacyKeys.push(name)
  }
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pdao-privatepay-recovery', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('checkouts')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('PrivatePAY recovery storage is unavailable.'))
  })
  let snapshot: string | null = null
  const change = (next: string | null, initialize = false) => new Promise<void>((resolve, reject) => {
    const tx = db.transaction('checkouts', 'readwrite', { durability: 'strict' })
    const store = tx.objectStore('checkouts')
    const read = store.get(key)
    let failure: unknown
    let stored: string | null = null
    read.onsuccess = () => {
      try {
        stored = read.result ?? null
        if (initialize) {
          for (const name of legacyKeys) {
            const prior = legacy.getItem(name)
            if (prior === null) continue
            const attempt = object(object(JSON.parse(prior)).attempt)
            if (recoveryKey(object(attempt.owner) as PaymentOwner) !== key) throw new Error('Payment recovery owner mismatch.')
            if (!stored) { stored = prior; store.put(stored, key); continue }
            const existing = object(object(JSON.parse(stored)).attempt)
            if (attempt.nonce !== existing.nonce || privatePayRecordOrigin(attempt.origin) !== privatePayRecordOrigin(existing.origin)
              || canonical(attempt.intent) !== canonical(existing.intent)
              || (attempt.paymentId && existing.paymentId && attempt.paymentId !== existing.paymentId)) {
              throw new Error('Separate checkout records exist for this payer. Reconcile the original purchases before starting another.')
            }
            if ((attempt.submitted && !existing.submitted) || (!existing.paymentId && attempt.paymentId)) {
              stored = prior
              store.put(stored, key)
            }
          }
        } else {
          if (stored !== snapshot) { snapshot = stored; throw new CheckoutChanged() }
          if (next === null) store.delete(key)
          else store.put(next, key)
          stored = next
        }
      } catch (error) { failure = error; tx.abort() }
    }
    tx.oncomplete = () => { snapshot = stored; resolve() }
    tx.onabort = () => reject(failure ?? new Error('PrivatePAY could not save recovery information.'))
  })
  try {
    await change(null, true)
    for (const name of legacyKeys) legacy.removeItem(name)
  } catch (error) { db.close(); throw error }
  return {
    getItem: () => snapshot,
    setItem: (_key: string, value: string) => change(value),
    removeItem: () => change(null),
    close: () => db.close(),
  } satisfies RecoveryStorage & { close(): void }
}
