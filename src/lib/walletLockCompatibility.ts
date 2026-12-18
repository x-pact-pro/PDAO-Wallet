type LockOptions = Readonly<{
  mode?: 'exclusive' | 'shared'
  ifAvailable?: boolean
  signal?: AbortSignal
}>

export type WalletLock = Readonly<{ name: string; mode: 'exclusive' | 'shared' }>
export type LockCallback<T> = (lock: WalletLock | null) => T | Promise<T>

export interface WalletLockStore {
  acquire(name: string, owner: string, expiresAt: number, now: number): Promise<boolean>
  renew(name: string, owner: string, expiresAt: number): Promise<boolean>
  release(name: string, owner: string): Promise<void>
}

const databaseName = 'pdao-wallet-cross-browser-locks-v1'
const objectStoreName = 'locks'
const leaseMs = 15 * 60_000
const renewEveryMs = 30_000

function lockOwnerId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

function openLockDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest
    try { request = indexedDB.open(databaseName, 1) }
    catch (error) { reject(error); return }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(objectStoreName)) {
        request.result.createObjectStore(objectStoreName, { keyPath: 'name' })
      }
    }
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error ?? new Error('Could not open wallet transaction coordination storage.'))
    request.onblocked = () => reject(new Error('Wallet transaction coordination storage is busy in another wallet window.'))
  })
}

function indexedDbTransaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore, setResult: (value: T) => void) => void): Promise<T | undefined> {
  return openLockDatabase().then(database => new Promise<T | undefined>((resolve, reject) => {
    let result: T | undefined
    let transaction: IDBTransaction
    try {
      transaction = database.transaction(objectStoreName, mode)
      operation(transaction.objectStore(objectStoreName), value => { result = value })
    } catch (error) {
      database.close()
      reject(error)
      return
    }
    transaction.oncomplete = () => { database.close(); resolve(result) }
    transaction.onerror = () => { database.close(); reject(transaction.error ?? new Error('Wallet transaction coordination failed.')) }
    transaction.onabort = () => { database.close(); reject(transaction.error ?? new Error('Wallet transaction coordination was interrupted.')) }
  }))
}

const indexedDbLockStore: WalletLockStore = {
  async acquire(name, owner, expiresAt, now) {
    return Boolean(await indexedDbTransaction<boolean>('readwrite', (store, setResult) => {
      const request = store.get(name)
      request.onsuccess = () => {
        const current = request.result as { owner?: unknown; expiresAt?: unknown } | undefined
        const available = !current || typeof current.expiresAt !== 'number' || current.expiresAt <= now
        setResult(available)
        if (available) store.put({ name, owner, expiresAt })
      }
    }))
  },
  async renew(name, owner, expiresAt) {
    let renewed = false
    await indexedDbTransaction<boolean>('readwrite', (store, setResult) => {
      const request = store.get(name)
      request.onsuccess = () => {
        renewed = (request.result as { owner?: unknown } | undefined)?.owner === owner
        setResult(renewed)
        if (renewed) {
          store.put({ name, owner, expiresAt })
        }
      }
    })
    return renewed
  },
  async release(name, owner) {
    await indexedDbTransaction<undefined>('readwrite', (store, setResult) => {
      const request = store.get(name)
      request.onsuccess = () => {
        if ((request.result as { owner?: unknown } | undefined)?.owner === owner) store.delete(name)
        setResult(undefined)
      }
    })
  },
}

function pause(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(new DOMException('The lock request was aborted.', 'AbortError'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(new DOMException('The lock request was aborted.', 'AbortError'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Web Locks-compatible fallback for embedded browsers that lack navigator.locks. */
export function createFallbackWalletLockManager(store: WalletLockStore = indexedDbLockStore) {
  return {
    async request<T>(name: string, optionsOrCallback: LockOptions | LockCallback<T>, maybeCallback?: LockCallback<T>): Promise<T | undefined> {
      const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
      if (typeof callback !== 'function' || !name || name.length > 256) throw new TypeError('A valid wallet transaction lock name and callback are required.')
      const mode = options.mode ?? 'exclusive'
      const owner = lockOwnerId()
      let acquired = false
      do {
        if (options.signal?.aborted) throw new DOMException('The lock request was aborted.', 'AbortError')
        const now = Date.now()
        try { acquired = await store.acquire(name, owner, now + leaseMs, now) }
        catch (error) { throw new Error('This browser cannot coordinate wallet actions safely. Enable IndexedDB storage and try again.', { cause: error }) }
        if (acquired || options.ifAvailable) break
        await pause(200, options.signal)
      } while (!acquired)

      if (!acquired) return callback(null)
      const lock: WalletLock = Object.freeze({ name, mode })
      const heartbeat = setInterval(() => {
        void store.renew(name, owner, Date.now() + leaseMs).catch(() => {})
      }, renewEveryMs)
      try { return await callback(lock) }
      finally {
        clearInterval(heartbeat)
        await store.release(name, owner).catch(() => {})
      }
    },
  }
}

/** Install the fallback before rendering any Wallet flow that uses Web Locks. */
export function installWalletLockCompatibility(target: Navigator = navigator) {
  const current = (target as Navigator & { locks?: { request?: unknown } }).locks
  if (typeof current?.request === 'function') return false
  try {
    Object.defineProperty(target, 'locks', {
      configurable: true,
      enumerable: true,
      value: createFallbackWalletLockManager(),
    })
    return true
  } catch {
    return false
  }
}
