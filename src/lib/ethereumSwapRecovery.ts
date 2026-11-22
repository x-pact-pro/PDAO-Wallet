import { type EthAttempt, swapHash, swapTransaction } from './ethereumSwap'

// All browser windows share an atomic compare-and-set per identity and Ethereum payer.
// Store only reviewed public transaction fields and the original hash, never signed bytes.
export async function ethereumSwapRecovery(scope: string, owner: string) {
  const key = JSON.stringify([scope, owner.toLowerCase()])
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('pdao-ethereum-swaps', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('attempts')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(Error('Ethereum swap recovery storage is unavailable.'))
  })
  const transact = (expected?: EthAttempt | null, next?: EthAttempt | null) =>
    new Promise<EthAttempt | null>((resolve, reject) => {
      const mutating = expected !== undefined
      const tx = db.transaction(
          'attempts',
          mutating ? 'readwrite' : 'readonly',
          mutating ? { durability: 'strict' } : undefined,
        ),
        store = tx.objectStore('attempts')
      const req = store.get(key)
      let snapshot: EthAttempt | null = null,
        failure: unknown
      req.onsuccess = () => {
        try {
          snapshot = req.result ?? null
          if (snapshot) {
            swapTransaction(snapshot.review)
            if (snapshot.review.quote.owner.toLowerCase() !== owner.toLowerCase())
              throw Error('Stored Ethereum swap belongs to another account.')
            if (snapshot.hash) swapHash(snapshot.hash)
          }
          if (!mutating) return
          if (JSON.stringify(expected) !== JSON.stringify(snapshot))
            throw Error('This Ethereum action changed in another window. Reopen to check the original.')
          if (next) store.put(next, key)
          else store.delete(key)
          snapshot = next ?? null
        } catch (error) {
          failure = error
          tx.abort()
        }
      }
      tx.onabort = () => reject(failure ?? Error('Could not save original Ethereum transaction details.'))
      tx.oncomplete = () => resolve(snapshot)
    })
  return {
    read: () => transact(),
    change: (expected: EthAttempt | null, next: EthAttempt | null) => transact(expected, next),
    close: () => db.close(),
  }
}
