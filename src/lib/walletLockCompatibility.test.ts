import { describe, expect, it } from 'vitest'
import { createFallbackWalletLockManager, installWalletLockCompatibility, type WalletLockStore } from './walletLockCompatibility'

class MemoryLockStore implements WalletLockStore {
  private readonly records = new Map<string, { owner: string; expiresAt: number }>()

  async acquire(name: string, owner: string, expiresAt: number, now: number) {
    const current = this.records.get(name)
    if (current && current.expiresAt > now) return false
    this.records.set(name, { owner, expiresAt })
    return true
  }

  async renew(name: string, owner: string, expiresAt: number) {
    const current = this.records.get(name)
    if (current?.owner !== owner) return false
    this.records.set(name, { owner, expiresAt })
    return true
  }

  async release(name: string, owner: string) {
    if (this.records.get(name)?.owner === owner) this.records.delete(name)
  }
}

describe('embedded-browser wallet lock fallback', () => {
  it('installs only when the browser does not provide Web Locks', () => {
    const unsupported = {} as Navigator
    expect(installWalletLockCompatibility(unsupported)).toBe(true)
    expect(typeof (unsupported as Navigator & { locks?: { request?: unknown } }).locks?.request).toBe('function')

    const nativeLocks = { request: () => Promise.resolve('native') }
    const supported = { locks: nativeLocks } as unknown as Navigator
    expect(installWalletLockCompatibility(supported)).toBe(false)
    expect((supported as Navigator & { locks?: { request?: unknown } }).locks).toBe(nativeLocks)
  })

  it('returns a null lock for an occupied ifAvailable request', async () => {
    const store = new MemoryLockStore()
    const manager = createFallbackWalletLockManager(store)
    let finish!: () => void
    const held = manager.request('wallet-send', () => new Promise<void>(resolve => { finish = resolve }))
    while (!finish) await new Promise(resolve => setTimeout(resolve, 0))

    await expect(manager.request('wallet-send', { ifAvailable: true }, lock => lock)).resolves.toBeNull()
    finish()
    await held
  })

  it('serializes requests across manager instances sharing lock storage', async () => {
    const store = new MemoryLockStore()
    const firstManager = createFallbackWalletLockManager(store)
    const secondManager = createFallbackWalletLockManager(store)
    const order: string[] = []
    let releaseFirst!: () => void
    const first = firstManager.request('wallet-send', async () => {
      order.push('first-start')
      await new Promise<void>(resolve => { releaseFirst = resolve })
      order.push('first-end')
    })
    while (!releaseFirst) await new Promise(resolve => setTimeout(resolve, 0))
    const second = secondManager.request('wallet-send', async () => { order.push('second') })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(order).toEqual(['first-start'])

    releaseFirst()
    await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second'])
  })

  it('releases the lock when the action throws so the next wallet action can continue', async () => {
    const manager = createFallbackWalletLockManager(new MemoryLockStore())
    await expect(manager.request('wallet-send', () => { throw new Error('cancelled') })).rejects.toThrow('cancelled')
    await expect(manager.request('wallet-send', lock => lock?.name)).resolves.toBe('wallet-send')
  })
})
