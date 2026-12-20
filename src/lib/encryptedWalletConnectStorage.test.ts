import { afterEach, describe, expect, it, vi } from 'vitest'
import { Wallet } from 'ethers'
import type { IKeyValueStorage } from '@walletconnect/keyvaluestorage'
import { createEncryptedWalletConnectStorage } from './encryptedWalletConnectStorage'
import {
  decryptWalletSessionValue,
  encryptWalletSessionValue,
  isWalletSessionUnlocked,
  lockWalletSession,
  unlockWallet,
  type EncryptedWalletSessionValue,
  type WalletRecord,
} from './walletVault'

class MemoryStorage implements IKeyValueStorage {
  readonly values = new Map<string, unknown>()
  async getKeys() { return [...this.values.keys()] }
  async getEntries<T = unknown>() { return [...this.values.entries()] as [string, T][] }
  async getItem<T = unknown>(key: string) { return this.values.get(key) as T | undefined }
  async setItem<T = unknown>(key: string, value: T) { this.values.set(key, value) }
  async removeItem(key: string) { this.values.delete(key) }
}

function toBase64(bytes: Uint8Array) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}

async function unlockedWallet(id: string): Promise<WalletRecord> {
  const passphrase = 'test-only-wallet-passphrase'
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const privateKey = `0x${'11'.repeat(32)}`
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const payload = new TextEncoder().encode(JSON.stringify({ kind: 'evm-private-key', privateKey }))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, payload)
  const record: WalletRecord = {
    id, createdAt: Date.now(), solanaAddress: '', evmAddress: new Wallet(privateKey).address, keyKind: 'evm-private-key',
    salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)), format: 1,
  }
  await unlockWallet(record, passphrase)
  return record
}

afterEach(() => {
  lockWalletSession()
  vi.restoreAllMocks()
})

describe('encrypted WalletConnect storage', () => {
  it('persists only authenticated ciphertext and restores values after a fresh adapter is created', async () => {
    const wallet = await unlockedWallet('wallet-a')
    const backend = new MemoryStorage()
    const storage = await createEncryptedWalletConnectStorage(wallet.id, backend)
    const secretValue = { topic: 'private-topic-marker', symKey: 'private-symmetric-key-marker', nested: [1, true] }

    await storage.setItem('session', secretValue)
    await storage.setItem('relay-seed', 'walletconnect-relay-seed')
    expect(JSON.stringify([...backend.values])).not.toContain('private-topic-marker')
    expect(JSON.stringify([...backend.values])).not.toContain('private-symmetric-key-marker')

    const restored = await createEncryptedWalletConnectStorage(wallet.id, backend)
    await expect(restored.getItem('session')).resolves.toEqual(secretValue)
    await expect(restored.getItem('relay-seed')).resolves.toBe('walletconnect-relay-seed')
    await expect(restored.getKeys()).resolves.toEqual(['session', 'relay-seed'])
    await expect(restored.getEntries()).resolves.toEqual([['session', secretValue], ['relay-seed', 'walletconnect-relay-seed']])
  })

  it('does not treat SDK persistence traffic as user activity for the vault idle lock', async () => {
    const wallet = await unlockedWallet('wallet-idle')
    const backend = new MemoryStorage()
    const storage = await createEncryptedWalletConnectStorage(wallet.id, backend)
    const lastUserActivity = Date.now()
    const now = vi.spyOn(Date, 'now')

    try {
      now.mockReturnValue(lastUserActivity + 4 * 60_000)
      await storage.setItem('relay-seed', 'persistent-value')
      now.mockReturnValue(lastUserActivity + 4 * 60_000 + 30_000)
      await storage.getItem('relay-seed')
      now.mockReturnValue(lastUserActivity + 5 * 60_000)
      expect(isWalletSessionUnlocked(wallet.id)).toBe(false)
    } finally { now.mockRestore() }
  })

  it('scopes session keys to one wallet and refuses to decrypt after the vault locks', async () => {
    const first = await unlockedWallet('wallet-a')
    const second = await unlockedWallet('wallet-b')
    const backend = new MemoryStorage()
    const firstStorage = await createEncryptedWalletConnectStorage(first.id, backend)
    const secondStorage = await createEncryptedWalletConnectStorage(second.id, backend)

    await firstStorage.setItem('session', { owner: first.id })
    await secondStorage.setItem('session', { owner: second.id })
    await expect(firstStorage.getEntries()).resolves.toEqual([['session', { owner: first.id }]])
    await expect(secondStorage.getEntries()).resolves.toEqual([['session', { owner: second.id }]])

    lockWalletSession(first.id)
    await expect(firstStorage.getItem('session')).rejects.toThrow('Unlock this wallet')
    await expect(firstStorage.getEntries()).rejects.toThrow('Unlock this wallet')
    expect(backend.values.size).toBe(2)
    await expect(secondStorage.getItem('session')).resolves.toEqual({ owner: second.id })
  })

  it.each(['lock', 'unlock-again'] as const)('handles %s while connection decryption is in flight', async action => {
    const wallet = await unlockedWallet('wallet-lock-during-restore')
    const storageKey = 'pdao.walletkit.test.session'
    const encrypted = await encryptWalletSessionValue(wallet.id, storageKey, { topic: 'must-not-restore-after-lock' })

    let releaseDecrypt!: () => void
    let decryptStarted!: () => void
    const decryptGate = new Promise<void>(resolve => { releaseDecrypt = resolve })
    const started = new Promise<void>(resolve => { decryptStarted = resolve })
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (algorithm, key, data) => {
      const plaintext = await originalDecrypt(algorithm, key, data)
      decryptStarted()
      await decryptGate
      return plaintext
    })

    const pending = decryptWalletSessionValue(wallet.id, storageKey, encrypted)
    await started
    if (action === 'lock') lockWalletSession(wallet.id)
    else await unlockWallet(wallet, 'test-only-wallet-passphrase')
    releaseDecrypt()

    if (action === 'lock') await expect(pending).rejects.toThrow(/locked/i)
    else await expect(pending).resolves.toEqual({ topic: 'must-not-restore-after-lock' })
  })

  it('removes an unreadable session record without blocking healthy connections', async () => {
    const wallet = await unlockedWallet('wallet-corrupt')
    const backend = new MemoryStorage()
    const storage = await createEncryptedWalletConnectStorage(wallet.id, backend)
    await storage.setItem('healthy', { topic: 'healthy-topic' })
    await storage.setItem('corrupt', { topic: 'corrupt-topic' })
    const corruptKey = (await backend.getKeys()).find(key => key.endsWith('.corrupt'))!
    const corruptValue = await backend.getItem<EncryptedWalletSessionValue>(corruptKey)
    await backend.setItem(corruptKey, { ...corruptValue!, ciphertext: 'not-base64-ciphertext' })

    await expect(storage.getEntries()).resolves.toEqual([['healthy', { topic: 'healthy-topic' }]])
    await expect(storage.getItem('corrupt')).resolves.toBeUndefined()
    expect(await backend.getItem(corruptKey)).toBeUndefined()
  })

  it('binds ciphertext to its storage key and preserves authentication failures', async () => {
    const wallet = await unlockedWallet('wallet-c')
    const backend = new MemoryStorage()
    const storage = await createEncryptedWalletConnectStorage(wallet.id, backend)
    await storage.setItem('session-a', { value: 'a' })
    const key = (await backend.getKeys())[0]
    const envelope = await backend.getItem(key)
    const swappedKey = `${key.slice(0, key.lastIndexOf('.') + 1)}session-b`
    await backend.setItem(swappedKey, envelope)

    await expect(storage.getItem('session-b')).rejects.toThrow()
    await expect(backend.getItem(swappedKey)).resolves.toEqual(envelope)
  })
})
