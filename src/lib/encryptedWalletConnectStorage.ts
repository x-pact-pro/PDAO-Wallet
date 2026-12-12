import KeyValueStorage, { type IKeyValueStorage } from '@walletconnect/keyvaluestorage'
import {
  decryptWalletSessionValue,
  encryptWalletSessionValue,
  type EncryptedWalletSessionValue,
} from './walletVault'

type EncryptedValue = EncryptedWalletSessionValue

/** WalletConnect storage scoped to one local vault and encrypted at rest with its unlocked key. */
export class EncryptedWalletConnectStorage implements IKeyValueStorage {
  private readonly walletId: string
  private readonly prefix: string
  private readonly backend: IKeyValueStorage

  constructor(walletId: string, prefix: string, backend: IKeyValueStorage = new KeyValueStorage()) {
    this.walletId = walletId
    this.prefix = prefix
    this.backend = backend
  }

  async getKeys(): Promise<string[]> {
    return (await this.backend.getKeys())
      .filter(key => key.startsWith(this.prefix))
      .map(key => key.slice(this.prefix.length))
  }

  async getEntries<T = unknown>(): Promise<[string, T][]> {
    const entries = await this.backend.getEntries<EncryptedValue>()
    const scoped = entries.filter(([key]) => key.startsWith(this.prefix))
    return Promise.all(scoped.map(async ([key, value]) => [
      key.slice(this.prefix.length),
      await decryptWalletSessionValue<T>(this.walletId, key, value),
    ]))
  }

  async getItem<T = unknown>(key: string): Promise<T | undefined> {
    const storageKey = `${this.prefix}${key}`
    const value = await this.backend.getItem<EncryptedValue>(storageKey)
    if (value === undefined) return undefined
    return decryptWalletSessionValue<T>(this.walletId, storageKey, value)
  }

  async setItem<T = unknown>(key: string, value: T): Promise<void> {
    const storageKey = `${this.prefix}${key}`
    const encrypted = await encryptWalletSessionValue(this.walletId, storageKey, value)
    await this.backend.setItem(storageKey, encrypted)
  }

  async removeItem(key: string): Promise<void> {
    await this.backend.removeItem(`${this.prefix}${key}`)
  }
}

export async function createEncryptedWalletConnectStorage(
  walletId: string,
  backend?: IKeyValueStorage,
): Promise<EncryptedWalletConnectStorage> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(walletId))
  const prefix = `pdao.walletkit.${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}.`
  return new EncryptedWalletConnectStorage(walletId, prefix, backend)
}
