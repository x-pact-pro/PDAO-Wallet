import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import { verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { verifyMessage, Wallet } from 'ethers'
import { Keypair, PublicKey, SystemProgram, Transaction, type Blockhash } from '@solana/web3.js'
import {
  exportWalletPrivateKey,
  exportWalletRecoveryPhrase,
  isWalletSessionUnlocked,
  lockWalletSession,
  signPrivatePayJobResult,
  signPrivatePayStatus,
  signNativeEvmMessage,
  unlockWallet,
  saveWallet,
  saveWalletPrivateKey,
  signSolanaMessage,
  signPreparedSolanaTransaction,
  type WalletRecord,
} from './walletVault'
import { PRIVATEPAY_ORIGIN, type PrivatePayOrigin } from './exchangeOrigin'
import { privatePayJobResultMessage, privatePayStatusMessage } from './privatepayClient'
import { WALLET_SESSION_STATE_EVENT } from './walletSessionState'

type StoredDatabase = { stores: Map<string, Map<string, WalletRecord>> }

class MemoryDatabase {
  private readonly database: StoredDatabase

  constructor(database: StoredDatabase) {
    this.database = database
  }

  objectStoreNames = {
    contains: (name: string) => this.database.stores.has(name),
  }

  createObjectStore(name: string, options: { keyPath: string }) {
    if (options.keyPath !== 'id') throw new Error('Unexpected object store key path.')
    this.database.stores.set(name, new Map())
    return {}
  }

  transaction(name: string, _mode: 'readonly' | 'readwrite') {
    const records = this.database.stores.get(name)
    if (!records) throw new Error(`Unexpected object store: ${name}`)
    const transaction: {
      oncomplete?: () => void
      onerror?: () => void
      onabort?: () => void
      objectStore: () => {
        put: (record: WalletRecord) => void
        getAll: () => { result?: WalletRecord[]; onsuccess?: () => void; onerror?: () => void }
        delete: (id: string) => void
      }
    } = {
      objectStore: () => ({
        put: (record: WalletRecord) => { records.set(record.id, record); queueMicrotask(() => transaction.oncomplete?.()) },
        getAll: () => {
          const request: { result?: WalletRecord[]; onsuccess?: () => void; onerror?: () => void } = {}
          queueMicrotask(() => { request.result = [...records.values()]; request.onsuccess?.() })
          return request
        },
        delete: (id: string) => { records.delete(id); queueMicrotask(() => transaction.oncomplete?.()) },
      }),
    }
    return transaction
  }

  close() {}
}

class MemoryIndexedDB {
  private readonly databases = new Map<string, StoredDatabase>()

  open(name: string) {
    const database = this.databases.get(name) ?? { stores: new Map<string, Map<string, WalletRecord>>() }
    this.databases.set(name, database)
    const request: {
      result: MemoryDatabase
      onupgradeneeded?: () => void
      onsuccess?: () => void
      onerror?: () => void
    } = { result: new MemoryDatabase(database) }
    queueMicrotask(() => {
      request.onupgradeneeded?.()
      request.onsuccess?.()
    })
    return request
  }
}

const vaultPassphrase = 'test-only vault passphrase'
let memoryIndexedDB: MemoryIndexedDB

beforeEach(() => {
  lockWalletSession()
  memoryIndexedDB = new MemoryIndexedDB()
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: memoryIndexedDB })
})

afterEach(() => {
  lockWalletSession()
  vi.restoreAllMocks()
  Reflect.deleteProperty(globalThis, 'indexedDB')
})

describe('local wallet import and export helpers', () => {
  it('signs an EVM message only with the matching locally unlocked wallet', async () => {
    const fixtureWallet = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixtureWallet.privateKey, vaultPassphrase)
    const message = 'PDAO wallet-connect test message'

    await expect(signNativeEvmMessage(record, message)).rejects.toThrow('Unlock this wallet')
    await unlockWallet(record, vaultPassphrase)
    const signature = await signNativeEvmMessage(record, message)

    expect(verifyMessage(message, signature)).toBe(record.evmAddress)

    const requestBytes = Uint8Array.from([0x50, 0x44, 0x41, 0x4f])
    const requestSignature = await signNativeEvmMessage(record, vaultPassphrase, requestBytes)
    expect(verifyMessage(requestBytes, requestSignature)).toBe(record.evmAddress)
  })

  it('round-trips generated EVM private keys and rejects malformed keys or a short vault passphrase', async () => {
    const fixtureWallet = Wallet.createRandom()
    const inputWithoutPrefix = fixtureWallet.privateKey.slice(2)
    const record = await saveWalletPrivateKey('evm', inputWithoutPrefix, vaultPassphrase)

    expect(record.evmAddress.toLowerCase()).toBe(fixtureWallet.address.toLowerCase())
    expect(record.solanaAddress).toBe('')
    expect(JSON.stringify(record)).not.toContain(fixtureWallet.privateKey)
    expect(await exportWalletPrivateKey(record, vaultPassphrase, 'evm')).toBe(fixtureWallet.privateKey)
    await expect(exportWalletPrivateKey(record, 'wrong test-only vault passphrase', 'evm'))
      .rejects.toThrow('passphrase did not unlock')
    await expect(exportWalletRecoveryPhrase(record, vaultPassphrase))
      .rejects.toThrow('no recovery phrase')
    await expect(saveWalletPrivateKey('evm', '0x1234', vaultPassphrase))
      .rejects.toThrow('valid 32-byte EVM private key')
    await expect(saveWalletPrivateKey('evm', fixtureWallet.privateKey, 'short'))
      .rejects.toThrow('at least 12 characters')
  })

  it('imports encrypted EVM keystore JSON and exports an independently encrypted keystore', async () => {
    const fixtureWallet = Wallet.createRandom()
    const importPassword = 'test-only imported keystore password'
    const exportPassword = 'test-only exported keystore password'
    const encryptedInput = await fixtureWallet.encrypt(importPassword)
    const record = await saveWalletPrivateKey('evm', encryptedInput, vaultPassphrase, importPassword)

    expect(record.evmAddress.toLowerCase()).toBe(fixtureWallet.address.toLowerCase())
    expect(record.solanaAddress).toBe('')
    expect(JSON.stringify(record)).not.toContain(fixtureWallet.privateKey)
    expect(JSON.stringify(record)).not.toContain(encryptedInput)
    await expect(saveWalletPrivateKey('evm', encryptedInput, vaultPassphrase))
      .rejects.toThrow('password for this EVM keystore')
    await expect(saveWalletPrivateKey('evm', encryptedInput, vaultPassphrase, 'incorrect test-only password'))
      .rejects.toThrow('Could not decrypt this EVM keystore')

    const encryptedExport = await exportWalletPrivateKey(record, vaultPassphrase, 'evm', 'json', exportPassword)
    const restored = await Wallet.fromEncryptedJson(encryptedExport, exportPassword)
    expect(restored.privateKey).toBe(fixtureWallet.privateKey)
    await expect(exportWalletPrivateKey(record, vaultPassphrase, 'evm', 'json', 'short'))
      .rejects.toThrow('at least 12 characters')
  })

  it('round-trips a Solana Base58 secret key and a JSON seed-byte-array import', async () => {
    const base58Fixture = await Keypair.generate()
    const base58Record = await saveWalletPrivateKey('solana', bs58.encode(base58Fixture.secretKey), vaultPassphrase)
    expect(base58Record.solanaAddress).toBe(base58Fixture.publicKey.toBase58())
    expect(base58Record.evmAddress).toBe('')
    expect(JSON.stringify(base58Record)).not.toContain(bs58.encode(base58Fixture.secretKey))
    expect(await exportWalletPrivateKey(base58Record, vaultPassphrase, 'solana'))
      .toBe(bs58.encode(base58Fixture.secretKey))

    const seedFixture = new Uint8Array(32)
    crypto.getRandomValues(seedFixture)
    const seedKeypair = await Keypair.fromSeed(seedFixture)
    const seedRecord = await saveWalletPrivateKey('solana', JSON.stringify([...seedFixture]), vaultPassphrase)
    expect(seedRecord.solanaAddress).toBe(seedKeypair.publicKey.toBase58())
    expect(await exportWalletPrivateKey(seedRecord, vaultPassphrase, 'solana'))
      .toBe(bs58.encode(seedKeypair.secretKey))
    const exportedJson = await exportWalletPrivateKey(seedRecord, vaultPassphrase, 'solana', 'json')
    expect(JSON.parse(exportedJson)).toEqual([...seedKeypair.secretKey])
    const restoredJsonRecord = await saveWalletPrivateKey('solana', exportedJson, vaultPassphrase)
    expect(restoredJsonRecord.solanaAddress).toBe(seedKeypair.publicKey.toBase58())
    await expect(saveWalletPrivateKey('solana', 'not-a-valid-key', vaultPassphrase))
      .rejects.toThrow('valid Solana private key')
    await expect(exportWalletPrivateKey(seedRecord, vaultPassphrase, 'evm'))
      .rejects.toThrow('does not have an EVM private key')
  })

  it('uses the unlocked vault session after private-key export for the next reviewed Solana signature', async () => {
    const keypair = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(keypair.secretKey), vaultPassphrase)
    expect(await exportWalletPrivateKey(record, vaultPassphrase, 'solana')).toBe(bs58.encode(keypair.secretKey))
    expect(isWalletSessionUnlocked(record.id)).toBe(true)

    const transaction = new Transaction({ feePayer: keypair.publicKey, recentBlockhash: 'SysvarRent111111111111111111111111111111111' as Blockhash })
      .add(SystemProgram.transfer({ fromPubkey: keypair.publicKey, toPubkey: new PublicKey('11111111111111111111111111111111'), lamports: 1_000 }))
    const encoded = Buffer.from(await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
    const signed = await signPreparedSolanaTransaction(record, undefined, {
      transactionBase64: encoded, version: 'legacy', requiredSigners: [record.solanaAddress],
    }, record.solanaAddress)
    expect(await Transaction.from(Buffer.from(signed, 'base64')).verifySignatures()).toBe(true)

    const proof = {
      origin: PRIVATEPAY_ORIGIN as PrivatePayOrigin,
      payer: record.solanaAddress,
      requestId: `pp_${'1'.repeat(32)}`,
      paymentId: '2'.repeat(64),
      issuedAt: Math.floor(Date.now() / 1000),
    }
    const statusSignature = await signPrivatePayStatus(record, undefined, proof, new AbortController().signal)
    expect(await verifyAsync(statusSignature, privatePayStatusMessage(proof), keypair.publicKey.toBytes(), { zip215: false })).toBe(true)
    const resultProof = { ...proof, jobId: 'job_session-test', receiptId: `rvr_${'3'.repeat(32)}` }
    const resultSignature = await signPrivatePayJobResult(record, undefined, resultProof, new AbortController().signal)
    expect(await verifyAsync(resultSignature, privatePayJobResultMessage(resultProof), keypair.publicKey.toBytes(), { zip215: false })).toBe(true)

    lockWalletSession(record.id)
    await expect(signPreparedSolanaTransaction(record, undefined, {
      transactionBase64: encoded, version: 'legacy', requiredSigners: [record.solanaAddress],
    }, record.solanaAddress)).rejects.toThrow('Unlock this wallet once')
    await expect(signPrivatePayStatus(record, undefined, proof, new AbortController().signal))
      .rejects.toThrow('Unlock this wallet once')

    await signPreparedSolanaTransaction(record, vaultPassphrase, {
      transactionBase64: encoded, version: 'legacy', requiredSigners: [record.solanaAddress],
    }, record.solanaAddress)
    expect(isWalletSessionUnlocked(record.id)).toBe(true)
  })

  it('announces when an expired or page-hidden wallet session is cleared', async () => {
    const keypair = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(keypair.secretKey), vaultPassphrase)
    const states: boolean[] = []
    const listeners = new Map<string, Set<EventListener>>()
    const testWindow = {
      addEventListener: (type: string, listener: EventListener) => {
        const group = listeners.get(type) ?? new Set<EventListener>()
        group.add(listener)
        listeners.set(type, group)
      },
      removeEventListener: (type: string, listener: EventListener) => listeners.get(type)?.delete(listener),
      dispatchEvent: (event: Event) => {
        for (const listener of listeners.get(event.type) ?? []) listener(event)
        return true
      },
      setInterval: () => 0,
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, value: testWindow })
    const onSessionState = (event: Event) => {
      const detail = (event as CustomEvent<{ walletId?: string; unlocked?: boolean }>).detail
      if (detail?.walletId === record.id && typeof detail.unlocked === 'boolean') states.push(detail.unlocked)
    }
    window.addEventListener(WALLET_SESSION_STATE_EVENT, onSessionState)
    try {
      await unlockWallet(record, vaultPassphrase)
      const originalNow = Date.now()
      vi.spyOn(Date, 'now').mockReturnValue(originalNow + 5 * 60_000)
      window.dispatchEvent(new Event('pointerdown'))
      expect(states).toEqual([true, false])
      expect(isWalletSessionUnlocked(record.id)).toBe(false)

      vi.restoreAllMocks()
      states.length = 0
      await unlockWallet(record, vaultPassphrase)
      window.dispatchEvent(new Event('pagehide'))
      expect(states).toEqual([true, false])
      expect(isWalletSessionUnlocked(record.id)).toBe(false)
    } finally {
      window.removeEventListener(WALLET_SESSION_STATE_EVENT, onSessionState)
      Reflect.deleteProperty(globalThis, 'window')
    }
  })

  it('round-trips a BIP39 recovery phrase and optional BIP39 passphrase without persisting plaintext', async () => {
    const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    const mnemonicPassphrase = 'test-only optional BIP39 phrase'
    const record = await saveWallet(phrase, vaultPassphrase, mnemonicPassphrase)

    expect(record.keyKind).toBe('mnemonic')
    expect(JSON.stringify(record)).not.toContain(phrase)
    expect(JSON.stringify(record)).not.toContain(mnemonicPassphrase)
    await expect(exportWalletRecoveryPhrase(record, vaultPassphrase))
      .resolves.toEqual({ phrase, mnemonicPassphrase })
    await expect(exportWalletRecoveryPhrase(record, 'wrong test-only vault passphrase'))
      .rejects.toThrow('passphrase did not unlock')
    await expect(saveWallet('not a valid recovery phrase', vaultPassphrase))
      .rejects.toThrow('recovery phrase is not valid')
  })

  it('signs only the connected Solana wallet message and returns a verifiable Ed25519 signature', async () => {
    const fixture = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(fixture.secretKey), vaultPassphrase)
    const message = new TextEncoder().encode('Sign in to the reviewed dApp origin.')
    const signature = await signSolanaMessage(record, vaultPassphrase, message, fixture.publicKey.toBase58())

    expect(await verifyAsync(signature, message, fixture.publicKey.toBytes())).toBe(true)
    const otherWallet = await Keypair.generate()
    await expect(signSolanaMessage(record, vaultPassphrase, message, otherWallet.publicKey.toBase58()))
      .rejects.toThrow('connected Solana account')
    await expect(signSolanaMessage(record, vaultPassphrase, new Uint8Array(16_385), fixture.publicKey.toBase58()))
      .rejects.toThrow('too large')
    lockWalletSession()
  })
})
