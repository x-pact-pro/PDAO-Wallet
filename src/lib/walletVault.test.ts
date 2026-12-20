import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import { verifyAsync } from '@noble/ed25519'
import * as ed25519 from '@noble/ed25519'
import bs58 from 'bs58'
import { Transaction as EvmTransaction, verifyMessage, verifyTypedData, Wallet } from 'ethers'
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedTransaction, type Blockhash } from '@solana/web3.js'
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
  signNativeEvmTransaction,
  signNativeEvmTypedData,
  signPrivatePayBalanceChallenge,
  signPreparedSolanaTransaction,
  type WalletRecord,
} from './walletVault'
import { PRIVATEPAY_ORIGIN, type PrivatePayOrigin } from './exchangeOrigin'
import { privatePayJobResultMessage, privatePayStatusMessage } from './privatepayClient'
import { WALLET_SESSION_STATE_EVENT } from './walletSessionState'
import { privatePayBalanceMessage } from './privatePayBalance'

vi.mock('@noble/ed25519', async importOriginal => {
  const actual = await importOriginal<typeof ed25519>()
  return { ...actual, signAsync: vi.fn(actual.signAsync) }
})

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

const walletSessionListeners = new Map<string, Set<EventListener>>()
const walletSessionTestWindow = {
  addEventListener: (type: string, listener: EventListener) => {
    const group = walletSessionListeners.get(type) ?? new Set<EventListener>()
    group.add(listener)
    walletSessionListeners.set(type, group)
  },
  removeEventListener: (type: string, listener: EventListener) => walletSessionListeners.get(type)?.delete(listener),
  dispatchEvent: (event: Event) => {
    for (const listener of walletSessionListeners.get(event.type) ?? []) listener(event)
    return true
  },
  setInterval: () => 0,
}

const vaultPassphrase = 'test-only vault passphrase'
let memoryIndexedDB: MemoryIndexedDB

beforeEach(() => {
  lockWalletSession()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: walletSessionTestWindow })
  memoryIndexedDB = new MemoryIndexedDB()
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: memoryIndexedDB })
})

afterEach(() => {
  lockWalletSession()
  vi.restoreAllMocks()
  vi.mocked(ed25519.signAsync).mockReset()
  Reflect.deleteProperty(globalThis, 'indexedDB')
})

describe('local wallet import and export helpers', () => {
  it.each(['solana', 'evm'] as const)('keeps pending %s signing authorized when the same wallet is unlocked again without locking', async chain => {
    const privateKey = chain === 'solana' ? bs58.encode((await Keypair.generate()).secretKey) : Wallet.createRandom().privateKey
    const record = await saveWalletPrivateKey(chain, privateKey, vaultPassphrase)
    await unlockWallet(record, vaultPassphrase)
    let releaseDecrypt!: () => void
    let decryptStarted!: () => void
    const gate = new Promise<void>(resolve => { releaseDecrypt = resolve })
    const started = new Promise<void>(resolve => { decryptStarted = resolve })
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (algorithm, key, data) => {
      const plaintext = await originalDecrypt(algorithm, key, data)
      decryptStarted()
      await gate
      return plaintext
    })
    const message = Uint8Array.from([1, 2, 3])
    const pending = chain === 'solana'
      ? signSolanaMessage(record, undefined, message, record.solanaAddress)
      : signNativeEvmMessage(record, undefined, message)
    await started
    await unlockWallet(record, vaultPassphrase)
    releaseDecrypt()
    const signature = await pending
    if (chain === 'solana') expect(await verifyAsync(signature as Uint8Array, message, bs58.decode(record.solanaAddress))).toBe(true)
    else expect(verifyMessage(message, signature as string)).toBe(record.evmAddress)
  })

  it.each(['solana', 'evm'] as const)('snapshots %s Buffer messages before asynchronous vault access', async chain => {
    const privateKey = chain === 'solana' ? bs58.encode((await Keypair.generate()).secretKey) : Wallet.createRandom().privateKey
    const record = await saveWalletPrivateKey(chain, privateKey, vaultPassphrase)
    const message = Buffer.from('Approve only the reviewed message')
    const original = Uint8Array.from(message)
    const pending = chain === 'solana'
      ? signSolanaMessage(record, vaultPassphrase, message, record.solanaAddress)
      : signNativeEvmMessage(record, vaultPassphrase, message)
    message.fill(0x41)
    const signature = await pending
    if (chain === 'solana') {
      expect(await verifyAsync(signature as Uint8Array, original, bs58.decode(record.solanaAddress))).toBe(true)
      expect(await verifyAsync(signature as Uint8Array, message, bs58.decode(record.solanaAddress))).toBe(false)
    } else {
      expect(verifyMessage(original, signature as string)).toBe(record.evmAddress)
      expect(verifyMessage(message, signature as string)).not.toBe(record.evmAddress)
    }
  })

  it('snapshots EVM amounts, chain, recipient, data and access-list storage keys before unlock', async () => {
    const fixture = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixture.privateKey, vaultPassphrase)
    const to = Wallet.createRandom().address
    const request = {
      type: 2, chainId: 8453n, nonce: 4, to, value: 1_000_000_000_000_001n, gasLimit: 50_000n,
      maxFeePerGas: 20n, maxPriorityFeePerGas: 1n, data: '0x010203',
      accessList: [{ address: to, storageKeys: [`0x${'11'.repeat(32)}`] }],
    }
    const original = structuredClone(request)
    const pending = signNativeEvmTransaction(record, vaultPassphrase, request)
    request.to = Wallet.createRandom().address
    request.value = 10n ** 20n
    request.chainId = 1n
    request.nonce = 88
    request.data = '0xffffff'
    request.accessList[0].storageKeys[0] = `0x${'22'.repeat(32)}`
    const signed = EvmTransaction.from(await pending)
    expect(signed.from).toBe(record.evmAddress)
    expect(signed.to).toBe(original.to)
    expect(signed.chainId).toBe(original.chainId)
    expect(signed.value).toBe(original.value)
    expect(signed.nonce).toBe(original.nonce)
    expect(signed.data).toBe('0x010203')
    expect(signed.accessList).toEqual(original.accessList)
  })

  it('copies nested EIP-7702 authorizations before asynchronous unlock', async () => {
    const fixture = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixture.privateKey, vaultPassphrase)
    const authorization = await fixture.authorize({ address: Wallet.createRandom().address, chainId: 1n, nonce: 1 })
    const request = {
      type: 4, chainId: 1n, nonce: 0, to: fixture.address, gasLimit: 70_000n,
      maxFeePerGas: 20n, maxPriorityFeePerGas: 1n, authorizationList: [authorization],
    }
    const original = { address: authorization.address, nonce: authorization.nonce, chainId: authorization.chainId, signature: authorization.signature.serialized }
    const pending = signNativeEvmTransaction(record, vaultPassphrase, request)
    authorization.address = Wallet.createRandom().address
    authorization.nonce = 200n
    authorization.chainId = 8453n
    authorization.signature.r = `0x${'11'.repeat(32)}`
    const [signed] = EvmTransaction.from(await pending).authorizationList!
    expect(signed.address).toBe(original.address)
    expect(signed.nonce).toBe(original.nonce)
    expect(signed.chainId).toBe(original.chainId)
    expect(signed.signature.serialized).toBe(original.signature)
  })

  it('snapshots nested EIP-712 data, types and domain before unlocking', async () => {
    const fixture = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixture.privateKey, vaultPassphrase)
    const domain = { name: 'Reviewed payment', version: '1', chainId: 8453n, verifyingContract: Wallet.createRandom().address }
    const types = {
      Payment: [{ name: 'recipient', type: 'address' }, { name: 'amounts', type: 'uint256[]' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }],
    }
    const value = { recipient: Wallet.createRandom().address, amounts: [1234567n], nonce: 7n, expiry: 1800000000n }
    const original = structuredClone({ domain, types, value })
    const pending = signNativeEvmTypedData(record, vaultPassphrase, domain, types, value)
    domain.chainId = 1n
    domain.verifyingContract = Wallet.createRandom().address
    value.recipient = Wallet.createRandom().address
    value.amounts[0] = 10n ** 20n
    value.nonce = 8n
    types.Payment[1].type = 'uint128[]'
    expect(verifyTypedData(original.domain, original.types, original.value, await pending)).toBe(record.evmAddress)
  })

  it.each(['legacy', 'v0'] as const)('signs the original %s transaction bytes even if the prepared object changes during unlock', async version => {
    const fixture = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(fixture.secretKey), vaultPassphrase)
    const coSigner = await Keypair.generate()
    const instructions = [SystemProgram.transfer({ fromPubkey: coSigner.publicKey, toPubkey: PublicKey.default, lamports: 1234 })]
    const blockhash = 'SysvarRent111111111111111111111111111111111' as Blockhash
    const transaction = version === 'legacy'
      ? new Transaction({ feePayer: fixture.publicKey, recentBlockhash: blockhash }).add(...instructions)
      : new VersionedTransaction(new TransactionMessage({ payerKey: fixture.publicKey, recentBlockhash: blockhash, instructions }).compileToV0Message())
    const message = transaction instanceof Transaction ? transaction.serializeMessage() : transaction.message.serialize()
    if (transaction instanceof Transaction) await transaction.partialSign(coSigner)
    else await transaction.sign([coSigner])
    const originalCoSignature = transaction instanceof Transaction
      ? Uint8Array.from(transaction.signatures[1].signature!) : Uint8Array.from(transaction.signatures[1])
    const wire = transaction instanceof Transaction
      ? await transaction.serialize({ requireAllSignatures: false, verifySignatures: false }) : transaction.serialize()
    const prepared = { transactionBase64: Buffer.from(wire).toString('base64'), version, requiredSigners: [record.solanaAddress] }
    const pending = signPreparedSolanaTransaction(record, vaultPassphrase, prepared, record.solanaAddress)
    prepared.transactionBase64 = 'mutated'
    prepared.version = version === 'legacy' ? 'v0' : 'legacy'
    prepared.requiredSigners.length = 0
    const signedWire = Buffer.from(await pending, 'base64')
    if (version === 'legacy') {
      const signed = Transaction.from(signedWire)
      expect(Uint8Array.from(signed.serializeMessage())).toEqual(Uint8Array.from(message))
      expect(await signed.verifySignatures()).toBe(true)
      expect(Uint8Array.from(signed.signatures[1].signature!)).toEqual(originalCoSignature)
    } else {
      const signed = VersionedTransaction.deserialize(signedWire)
      expect(signed.message.serialize()).toEqual(message)
      expect(await verifyAsync(signed.signatures[0], message, fixture.publicKey.toBytes())).toBe(true)
      expect(signed.signatures[1]).toEqual(originalCoSignature)
      expect(await verifyAsync(signed.signatures[1], message, coSigner.publicKey.toBytes())).toBe(true)
    }
  })

  it('keeps the original PrivatePAY balance challenge while unlocking', async () => {
    const fixture = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(fixture.secretKey), vaultPassphrase)
    const issued = Math.floor(Date.now() / 1000)
    const proof = { wallet: record.solanaAddress, cluster: 'mainnet-private' as const, message: `Login to Query Filtering Service\nTimestamp: ${issued}\nUser: ${record.solanaAddress}`, expiresAt: Date.now() + 60_000 }
    const original = privatePayBalanceMessage(proof, record.solanaAddress)
    const pending = signPrivatePayBalanceChallenge(record, vaultPassphrase, proof, new AbortController().signal)
    proof.message = `Login to Query Filtering Service\nTimestamp: ${issued + 1}\nUser: ${record.solanaAddress}`
    expect(await verifyAsync(await pending, original, fixture.publicKey.toBytes())).toBe(true)
  })

  it.each([false, true])('does not revive a pending unlock after a global lock (mutate record: %s)', async mutateRecord => {
    const fixture = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixture.privateKey, vaultPassphrase)
    const originalId = record.id
    const pending = unlockWallet(record, vaultPassphrase)
    if (mutateRecord) record.id = 'another-wallet-id'
    lockWalletSession()
    await expect(pending).rejects.toThrow(/locked/i)
    expect(isWalletSessionUnlocked(originalId)).toBe(false)
    expect(isWalletSessionUnlocked(record.id)).toBe(false)
  })

  it.each(['success', 'failure', 'lock-and-unlock', 'idle-and-unlock'] as const)('clears the owned Solana seed after signing %s', async outcome => {
    const fixture = await Keypair.generate()
    const record = await saveWalletPrivateKey('solana', bs58.encode(fixture.secretKey), vaultPassphrase)
    await unlockWallet(record, vaultPassphrase)
    let ownedSeed: Uint8Array | undefined
    const originalSign = (await vi.importActual<typeof ed25519>('@noble/ed25519')).signAsync
    vi.mocked(ed25519.signAsync).mockImplementation(async (message, seed) => {
      ownedSeed = seed
      if (outcome === 'failure') throw new Error('simulated signing failure')
      if (outcome === 'lock-and-unlock') {
        lockWalletSession(record.id)
        await unlockWallet(record, vaultPassphrase)
      }
      if (outcome === 'idle-and-unlock') {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000)
        // No timer/event runs before the explicit unlock in a background tab.
        await unlockWallet(record, vaultPassphrase)
      }
      return originalSign(message, seed)
    })
    const pending = signSolanaMessage(record, undefined, Uint8Array.from([1, 2]), record.solanaAddress)
    if (outcome === 'success') await expect(pending).resolves.toHaveLength(64)
    else await expect(pending).rejects.toThrow(outcome === 'failure' ? /signing failure/ : /locked/i)
    expect(ownedSeed).toHaveLength(32)
    expect(ownedSeed?.every(byte => byte === 0)).toBe(true)
  })

  it('rejects a 64-byte Solana import with a mismatched public-key suffix', async () => {
    const fixture = await Keypair.generate()
    const malformed = fixture.secretKey
    malformed[63] ^= 1
    await expect(saveWalletPrivateKey('solana', bs58.encode(malformed), vaultPassphrase)).rejects.toThrow('invalid')
  })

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

  it('discards an EVM signature if the user locks the vault while signing is in flight', async () => {
    const fixtureWallet = Wallet.createRandom()
    const record = await saveWalletPrivateKey('evm', fixtureWallet.privateKey, vaultPassphrase)
    await unlockWallet(record, vaultPassphrase)

    let finishSigning!: () => void
    let signingStarted!: () => void
    const signingGate = new Promise<void>(resolve => { finishSigning = resolve })
    const started = new Promise<void>(resolve => { signingStarted = resolve })
    vi.spyOn(Wallet.prototype, 'signTransaction').mockImplementation(async () => {
      signingStarted()
      await signingGate
      return 'in-flight-signature'
    })

    const pending = signNativeEvmTransaction(record, undefined, { to: fixtureWallet.address, value: 1n })
    await started
    lockWalletSession(record.id)
    finishSigning()

    await expect(pending).rejects.toThrow(/locked|unlock/i)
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
  }, 60_000)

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
