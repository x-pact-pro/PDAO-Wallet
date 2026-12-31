import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { mnemonicToSeed } from '@scure/bip39'
import { authorizationify, copyRequest, HDNodeWallet, hexlify, resolveAddress, Wallet, type TransactionRequest, type TypedDataDomain, type TypedDataField } from 'ethers'
import { derivePath } from 'ed25519-hd-key'
import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js'
import { safeJsonParse, safeJsonStringify } from '@walletconnect/safe-json'
import { checkRecoveryPhrase, toEthersMnemonic } from './mnemonic.ts'
import { privatePayJobResultMessage, privatePayStatusMessage, type PrivatePayJobResultProof, type PrivatePayStatusProof } from './privatepayClient.ts'
import { privatePayBalanceMessage, type BalanceChallenge } from './privatePayBalance.ts'
import { WALLET_SESSION_STATE_EVENT } from './walletSessionState.ts'

const databaseName = 'pdao-wallet-vault-v1'
const storeName = 'wallets'
const botSecretStoreName = 'bot-vault'
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const WALLET_UNLOCK_IDLE_MS = 5 * 60_000
const unlockedWalletKeys = new Map<string, { key: CryptoKey; lastUsedAt: number }>()
const knownWalletSessionIds = new Set<string>()
// Re-entering a password derives a fresh CryptoKey without revoking the
// session. Track actual locks/expiry rather than CryptoKey object identity.
const walletSessionEpochs = new Map<string, number>()
let walletSessionListenersInstalled = false
function walletSessionEpoch(id: string) {
  knownWalletSessionIds.add(id)
  return walletSessionEpochs.get(id) ?? 0
}
function beginWalletSessionOperation(id: string) {
  // Background tabs can delay the idle timer. Expire the old session before
  // an explicit unlock can replace it and accidentally revive pending work.
  walletSessionKey(id, false)
  return walletSessionEpoch(id)
}
function invalidateWalletSession(id: string) {
  knownWalletSessionIds.add(id)
  walletSessionEpochs.set(id, walletSessionEpoch(id) + 1)
  unlockedWalletKeys.delete(id)
  announceWalletSessionState(id, false)
}
function assertWalletSessionEpoch(id: string, expectedEpoch: number) {
  if (walletSessionEpoch(id) !== expectedEpoch || !walletSessionKey(id, false)) {
    throw new Error('The wallet locked before signing finished. Unlock it and review the request again.')
  }
}
function announceWalletSessionState(walletId: string, unlocked: boolean) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(WALLET_SESSION_STATE_EVENT, { detail: { walletId, unlocked } }))
  }
}

export type WalletRecord = {
  id: string
  createdAt: number
  solanaAddress: string
  evmAddress: string
  keyKind?: 'mnemonic' | 'solana-private-key' | 'evm-private-key'
  salt: string
  iv: string
  ciphertext: string
  format: 1
}

type WalletPayload =
  | { phrase: string; mnemonicPassphrase?: string }
  | { kind: 'solana-private-key'; privateKey: string }
  | { kind: 'evm-private-key'; privateKey: string }

export type BotSecretRecord = {
  id: string
  label: string
  createdAt: number
  salt: string
  iv: string
  ciphertext: string
  format: 1
}

export type EncryptedWalletSessionValue = Readonly<{
  version: 1
  iv: string
  ciphertext: string
}>

export class InvalidEncryptedWalletSessionValueError extends Error {
  constructor() {
    super('Saved app connection data is invalid. Remove the saved connection and pair again.')
    this.name = 'InvalidEncryptedWalletSessionValueError'
  }
}

export type PreparedSolanaTransaction = {
  transactionBase64: string
  version: 'legacy' | 'v0'
  requiredSigners: string[]
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 2)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName)) request.result.createObjectStore(storeName, { keyPath: 'id' })
      if (!request.result.objectStoreNames.contains(botSecretStoreName)) request.result.createObjectStore(botSecretStoreName, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Could not open local wallet storage.'))
  })
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  bytes.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0))
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

async function deriveEncryptionKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase.normalize('NFKD')), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new Uint8Array(salt).buffer, iterations: 310_000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

function installWalletSessionListeners() {
  if (walletSessionListenersInstalled || typeof window === 'undefined') return
  walletSessionListenersInstalled = true
  const touch = () => {
    const now = Date.now()
    for (const [id, session] of unlockedWalletKeys) {
      if (now - session.lastUsedAt >= WALLET_UNLOCK_IDLE_MS) {
        invalidateWalletSession(id)
      }
      else session.lastUsedAt = now
    }
  }
  window.addEventListener('pointerdown', touch, { passive: true })
  window.addEventListener('keydown', touch)
  window.addEventListener('touchstart', touch, { passive: true })
  window.addEventListener('pagehide', () => lockWalletSession())
  window.setInterval(() => {
    const now = Date.now()
    for (const [id, session] of unlockedWalletKeys) {
      if (now - session.lastUsedAt >= WALLET_UNLOCK_IDLE_MS) {
        invalidateWalletSession(id)
      }
    }
  }, 30_000)
}

function walletSessionKey(id: string, refreshIdleTimer = true) {
  const session = unlockedWalletKeys.get(id)
  if (!session || Date.now() - session.lastUsedAt >= WALLET_UNLOCK_IDLE_MS) {
    if (session) invalidateWalletSession(id)
    return
  }
  if (refreshIdleTimer) session.lastUsedAt = Date.now()
  return session.key
}

function walletConnectStorageAad(walletId: string, storageKey: string) {
  return encoder.encode(`pdao-walletconnect-storage:v1:${walletId}:${storageKey}`)
}

/** Keep WalletConnect relay/session material encrypted under the unlocked local vault key. */
export async function encryptWalletSessionValue(
  walletId: string, storageKey: string, value: unknown,
): Promise<EncryptedWalletSessionValue> {
  // SDK persistence traffic is not user activity and must not keep the vault unlocked.
  const key = walletSessionKey(walletId, false)
  if (!key) throw new Error('Unlock this wallet before restoring its app connections.')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plaintext = encoder.encode(safeJsonStringify(value))
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: copyToArrayBuffer(iv), additionalData: copyToArrayBuffer(walletConnectStorageAad(walletId, storageKey)) }, key, plaintext)
    return { version: 1, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) }
  } finally { plaintext.fill(0) }
}

export async function decryptWalletSessionValue<T = unknown>(
  walletId: string, storageKey: string, value: EncryptedWalletSessionValue,
): Promise<T> {
  // Restoring relay state is not user activity and must not keep the vault unlocked.
  const epoch = walletSessionEpoch(walletId)
  const key = walletSessionKey(walletId, false)
  if (!key) throw new Error('Unlock this wallet before restoring its app connections.')
  if (value?.version !== 1 || typeof value.iv !== 'string' || typeof value.ciphertext !== 'string') {
    throw new InvalidEncryptedWalletSessionValueError()
  }
  let iv: Uint8Array
  let ciphertext: Uint8Array
  try {
    iv = base64ToBytes(value.iv)
    ciphertext = base64ToBytes(value.ciphertext)
  } catch {
    throw new InvalidEncryptedWalletSessionValueError()
  }
  if (iv.byteLength !== 12 || ciphertext.byteLength < 16) throw new InvalidEncryptedWalletSessionValueError()
  // Keep AES-GCM authentication failures visible: silently deleting a record with
  // a mismatched storage key or modified ciphertext could hide tampering/data loss.
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: copyToArrayBuffer(iv),
    additionalData: copyToArrayBuffer(walletConnectStorageAad(walletId, storageKey)),
  }, key, copyToArrayBuffer(ciphertext)))
  try {
    if (walletSessionEpoch(walletId) !== epoch || !walletSessionKey(walletId, false)) {
      throw new Error('The wallet locked before its saved app connections were restored.')
    }
    let parsed: T
    try {
      parsed = safeJsonParse<T>(decoder.decode(plaintext)) as T
    } catch {
      throw new InvalidEncryptedWalletSessionValueError()
    }
    return parsed
  } finally { plaintext.fill(0) }
}

export function isWalletSessionUnlocked(id: string) {
  const session = unlockedWalletKeys.get(id)
  if (!session) return false
  if (Date.now() - session.lastUsedAt >= WALLET_UNLOCK_IDLE_MS) {
    invalidateWalletSession(id)
    return false
  }
  return true
}

export function lockWalletSession(id?: string) {
  if (id) {
    invalidateWalletSession(id)
  } else {
    for (const walletId of knownWalletSessionIds) walletSessionEpochs.set(walletId, walletSessionEpoch(walletId) + 1)
    for (const walletId of unlockedWalletKeys.keys()) announceWalletSessionState(walletId, false)
    unlockedWalletKeys.clear()
  }
}

async function parseSolanaPrivateKey(input: string): Promise<Uint8Array> {
  let secret: Uint8Array
  const trimmed = input.trim()
  if (trimmed.startsWith('[')) {
    let values: unknown
    try { values = JSON.parse(trimmed) } catch { throw new Error('Enter a valid Solana private key.') }
    if (!Array.isArray(values) || !values.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
      throw new Error('Enter a valid Solana private key.')
    }
    secret = Uint8Array.from(values as number[])
  } else {
    try { secret = bs58.decode(trimmed) } catch { throw new Error('Enter a valid Solana private key in Base58 or JSON byte-array format.') }
  }
  try {
    if (secret.length !== 32 && secret.length !== 64) throw new Error('A Solana private key must contain 32 seed bytes or 64 secret-key bytes.')
    const publicKey = await solanaPublicKey(secret)
    const expanded = new Uint8Array(64)
    expanded.set(secret.subarray(0, 32))
    expanded.set(publicKey, 32)
    return expanded
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('A Solana private key')) throw error
    throw new Error('That Solana private key is invalid.')
  } finally {
    secret.fill(0)
  }
}

/** Validate the standard seed/public-key layout without retaining an SDK Keypair. */
async function solanaPublicKey(secret: Uint8Array): Promise<Uint8Array> {
  if (secret.length !== 32 && secret.length !== 64) throw new Error('Invalid Solana private key length.')
  const publicKey = await getPublicKeyAsync(secret.subarray(0, 32))
  if (secret.length === 64 && !publicKey.every((byte, index) => byte === secret[index + 32])) {
    throw new Error('Solana private key does not match its public key.')
  }
  return publicKey
}

function normalizeEvmPrivateKey(input: string): { privateKey: string; address: string } {
  const value = input.trim()
  const privateKey = value.startsWith('0x') ? value : `0x${value}`
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('Enter a valid 32-byte EVM private key.')
  try {
    const wallet = new Wallet(privateKey)
    return { privateKey: wallet.privateKey, address: wallet.address }
  } catch {
    throw new Error('That EVM private key is invalid.')
  }
}

const MAX_EVM_KEYSTORE_JSON_LENGTH = 128 * 1024

async function parseEvmPrivateKey(input: string, keystorePassword = ''): Promise<{ privateKey: string; address: string }> {
  const value = input.trim()
  if (!value.startsWith('{')) return normalizeEvmPrivateKey(value)
  if (value.length > MAX_EVM_KEYSTORE_JSON_LENGTH) throw new Error('The EVM keystore file is too large.')
  if (!keystorePassword) throw new Error('Enter the password for this EVM keystore file.')
  try {
    const decrypted = await Wallet.fromEncryptedJson(value, keystorePassword)
    const normalized = normalizeEvmPrivateKey(decrypted.privateKey)
    if (decrypted.address.toLowerCase() !== normalized.address.toLowerCase()) {
      throw new Error('Keystore address mismatch.')
    }
    return normalized
  } catch {
    throw new Error('Could not decrypt this EVM keystore. Check the JSON file and its password.')
  }
}

export type WalletPrivateKeyExportFormat = 'native' | 'json'

async function decryptWalletPayloadWithKey(record: WalletRecord, key: CryptoKey): Promise<WalletPayload> {
  let plaintext: Uint8Array | undefined
  let ciphertext: Uint8Array | undefined
  try {
    const iv = base64ToBytes(record.iv)
    ciphertext = base64ToBytes(record.ciphertext)
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: copyToArrayBuffer(iv) }, key, copyToArrayBuffer(ciphertext)))
  } catch {
    throw new Error('The passphrase did not unlock this wallet.')
  }
  try {
    const payload = JSON.parse(decoder.decode(plaintext)) as Record<string, unknown>
    if ('phrase' in payload && typeof payload.phrase === 'string' &&
      (payload.mnemonicPassphrase === undefined || typeof payload.mnemonicPassphrase === 'string') &&
      checkRecoveryPhrase(payload.phrase)) {
      if (record.keyKind && record.keyKind !== 'mnemonic') throw new Error('Wallet type mismatch.')
      const addresses = await deriveAddresses(payload.phrase, payload.mnemonicPassphrase)
      if ((record.solanaAddress && addresses.solanaAddress !== record.solanaAddress) ||
        (record.evmAddress && addresses.evmAddress.toLowerCase() !== record.evmAddress.toLowerCase())) {
        throw new Error('Wallet address mismatch.')
      }
      return { phrase: payload.phrase, ...(payload.mnemonicPassphrase ? { mnemonicPassphrase: payload.mnemonicPassphrase } : {}) }
    }
    if (payload.kind === 'solana-private-key' && typeof payload.privateKey === 'string' &&
      record.keyKind === 'solana-private-key' && record.solanaAddress) {
      const secret = base64ToBytes(payload.privateKey)
      try {
        if (secret.length !== 64 || bs58.encode(await solanaPublicKey(secret)) !== record.solanaAddress || record.evmAddress) throw new Error('Wallet address mismatch.')
        return { kind: 'solana-private-key', privateKey: payload.privateKey }
      } finally { secret.fill(0) }
    }
    if (payload.kind === 'evm-private-key' && typeof payload.privateKey === 'string' &&
      record.keyKind === 'evm-private-key' && record.evmAddress) {
      const normalized = normalizeEvmPrivateKey(payload.privateKey)
      if (normalized.address.toLowerCase() !== record.evmAddress.toLowerCase() || record.solanaAddress) {
        throw new Error('Wallet address mismatch.')
      }
      return { kind: 'evm-private-key', privateKey: normalized.privateKey }
    }
    throw new Error('Invalid wallet payload.')
  } finally {
    plaintext?.fill(0)
    ciphertext?.fill(0)
  }
}

async function deriveAddresses(phrase: string, mnemonicPassphrase = '') {
  const seed = await mnemonicToSeed(phrase, mnemonicPassphrase)
  let solanaSeed: Uint8Array | undefined
  try {
    const seedHex = Array.from(seed, byte => byte.toString(16).padStart(2, '0')).join('')
    solanaSeed = derivePath("m/44'/501'/0'/0'", seedHex).key
    const solanaAddress = bs58.encode(await getPublicKeyAsync(solanaSeed))
    const evmAddress = HDNodeWallet.fromMnemonic(toEthersMnemonic(phrase, mnemonicPassphrase), "m/44'/60'/0'/0/0").address
    return { solanaAddress, evmAddress }
  } finally {
    seed.fill(0)
    solanaSeed?.fill(0)
  }
}

export async function saveWallet(phraseInput: string, passphrase: string, mnemonicPassphrase = ''): Promise<WalletRecord> {
  const phrase = phraseInput.trim().split(/\s+/).join(' ').normalize('NFKD')
  if (!checkRecoveryPhrase(phrase)) throw new Error('That recovery phrase is not valid. Check the words and their order.')
  if (passphrase.length < 12) throw new Error('Choose an unlock passphrase with at least 12 characters.')
  const normalizedMnemonicPassphrase = mnemonicPassphrase.normalize('NFKD')
  const [addresses, salt, iv] = await Promise.all([
    deriveAddresses(phrase, normalizedMnemonicPassphrase),
    crypto.getRandomValues(new Uint8Array(16)),
    crypto.getRandomValues(new Uint8Array(12)),
  ])
  const key = await deriveEncryptionKey(passphrase, salt)
  const plaintext = encoder.encode(JSON.stringify({ phrase, ...(normalizedMnemonicPassphrase ? { mnemonicPassphrase: normalizedMnemonicPassphrase } : {}) }))
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
    const record: WalletRecord = {
      id: crypto.randomUUID(), createdAt: Date.now(), ...addresses,
      keyKind: 'mnemonic', salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)), format: 1,
    }
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite')
      transaction.objectStore(storeName).put(record)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save the encrypted wallet.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Wallet storage was interrupted.'))
    }).finally(() => database.close())
    return record
  } finally {
    plaintext.fill(0)
  }
}

export async function saveWalletPrivateKey(
  chain: 'solana' | 'evm', privateKeyInput: string, passphrase: string, keystorePassword = '',
): Promise<WalletRecord> {
  if (passphrase.length < 12) throw new Error('Choose an unlock passphrase with at least 12 characters.')
  let payload: WalletPayload
  let addresses: Pick<WalletRecord, 'solanaAddress' | 'evmAddress'>
  if (chain === 'solana') {
    const secret = await parseSolanaPrivateKey(privateKeyInput)
    try {
      addresses = { solanaAddress: bs58.encode(secret.subarray(32)), evmAddress: '' }
      payload = { kind: 'solana-private-key', privateKey: bytesToBase64(secret) }
    } finally { secret.fill(0) }
  } else {
    const normalized = await parseEvmPrivateKey(privateKeyInput, keystorePassword)
    addresses = { solanaAddress: '', evmAddress: normalized.address }
    payload = { kind: 'evm-private-key', privateKey: normalized.privateKey }
  }
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveEncryptionKey(passphrase, salt)
  const plaintext = encoder.encode(JSON.stringify(payload))
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
    const record: WalletRecord = {
      id: crypto.randomUUID(), createdAt: Date.now(), ...addresses,
      keyKind: chain === 'solana' ? 'solana-private-key' : 'evm-private-key',
      salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)), format: 1,
    }
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite')
      transaction.objectStore(storeName).put(record)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save the encrypted wallet.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Wallet storage was interrupted.'))
    }).finally(() => database.close())
    return record
  } finally {
    plaintext.fill(0)
  }
}

async function decryptWalletPayload(record: WalletRecord, passphrase: string): Promise<WalletPayload> {
  record = { ...record }
  const epoch = beginWalletSessionOperation(record.id)
  const salt = base64ToBytes(record.salt)
  const key = await deriveEncryptionKey(passphrase, salt)
  const payload = await decryptWalletPayloadWithKey(record, key)
  if (beginWalletSessionOperation(record.id) !== epoch) throw new Error('The wallet was locked while it was being unlocked.')
  installWalletSessionListeners()
  unlockedWalletKeys.set(record.id, { key, lastUsedAt: Date.now() })
  announceWalletSessionState(record.id, true)
  return payload
}

export async function unlockWallet(record: WalletRecord, passphrase: string): Promise<void> {
  await decryptWalletPayload(record, passphrase)
}

async function deriveSolanaSigningSeed(record: WalletRecord, passphrase?: string, expectedEpoch = beginWalletSessionOperation(record.id)): Promise<Uint8Array> {
  const key = passphrase ? await deriveEncryptionKey(passphrase, base64ToBytes(record.salt)) : walletSessionKey(record.id)
  if (!key) throw new Error('Unlock this wallet once in PDAO Wallet before approving its next transaction.')
  const payload = await decryptWalletPayloadWithKey(record, key)
  if (beginWalletSessionOperation(record.id) !== expectedEpoch || (!passphrase && !walletSessionKey(record.id, false))) {
    throw new Error('The wallet was locked before signing. Unlock it and review the request again.')
  }
  if (passphrase) {
    installWalletSessionListeners()
    unlockedWalletKeys.set(record.id, { key, lastUsedAt: Date.now() })
    announceWalletSessionState(record.id, true)
  }
  if ('phrase' in payload) {
    const seed = await mnemonicToSeed(payload.phrase, payload.mnemonicPassphrase ?? '')
    let derived: Uint8Array | undefined
    try {
      const seedHex = Array.from(seed, byte => byte.toString(16).padStart(2, '0')).join('')
      derived = derivePath("m/44'/501'/0'/0'", seedHex).key
      if (bs58.encode(await getPublicKeyAsync(derived)) !== record.solanaAddress) throw new Error('Wallet address mismatch.')
      assertWalletSessionEpoch(record.id, expectedEpoch)
      return derived
    } catch (error) {
      derived?.fill(0)
      throw error
    } finally { seed.fill(0) }
  }
  if (payload.kind !== 'solana-private-key') throw new Error('This wallet does not have a Solana private key.')
  const secret = base64ToBytes(payload.privateKey)
  try {
    // The decrypted payload's key/address pair was validated above.
    assertWalletSessionEpoch(record.id, expectedEpoch)
    return secret.slice(0, 32)
  } finally { secret.fill(0) }
}

async function walletPayloadForSigning(record: WalletRecord, passphrase: string | undefined, expectedEpoch: number): Promise<WalletPayload> {
  if (walletSessionEpoch(record.id) !== expectedEpoch) throw new Error('The wallet was locked before signing. Unlock it and review the request again.')
  if (passphrase) {
    const payload = await decryptWalletPayload(record, passphrase)
    if (walletSessionEpoch(record.id) !== expectedEpoch || !walletSessionKey(record.id, false)) {
      throw new Error('The wallet was locked before signing. Unlock it and review the request again.')
    }
    return payload
  }
  const key = walletSessionKey(record.id)
  if (!key) throw new Error('Unlock this wallet once in PDAO Wallet before approving its next transaction.')
  const payload = await decryptWalletPayloadWithKey(record, key)
  if (walletSessionEpoch(record.id) !== expectedEpoch || !walletSessionKey(record.id, false)) {
    throw new Error('The wallet was locked before signing. Unlock it and review the request again.')
  }
  return payload
}

function evmSigner(record: WalletRecord, payload: WalletPayload) {
  const signer = 'phrase' in payload
    ? HDNodeWallet.fromMnemonic(toEthersMnemonic(payload.phrase, payload.mnemonicPassphrase ?? ''), "m/44'/60'/0'/0/0")
    : payload.kind === 'evm-private-key'
      ? new Wallet(payload.privateKey)
      : undefined
  if (!signer) throw new Error('This wallet does not have an EVM private key.')
  if (signer.address.toLowerCase() !== record.evmAddress.toLowerCase()) throw new Error('The unlocked wallet does not match the selected EVM address.')
  return signer
}

export async function exportWalletPrivateKey(
  record: WalletRecord,
  passphrase: string,
  chain: 'solana' | 'evm',
  format: WalletPrivateKeyExportFormat = 'native',
  keystorePassword = '',
): Promise<string> {
  record = { ...record }
  const epoch = beginWalletSessionOperation(record.id)
  const payload = await decryptWalletPayload(record, passphrase)
  assertWalletSessionEpoch(record.id, epoch)
  if (chain === 'solana') {
    const seed = await deriveSolanaSigningSeed(record, undefined, epoch)
    let exportedSecret: Uint8Array | undefined
    try {
      const publicKey = await getPublicKeyAsync(seed)
      assertWalletSessionEpoch(record.id, epoch)
      exportedSecret = new Uint8Array(64)
      exportedSecret.set(seed)
      exportedSecret.set(publicKey, 32)
      return format === 'json' ? JSON.stringify(Array.from(exportedSecret)) : bs58.encode(exportedSecret)
    } finally {
      seed.fill(0)
      exportedSecret?.fill(0)
    }
  }
  const privateKey = evmSigner(record, payload).privateKey
  if (format === 'native') return privateKey
  if (keystorePassword.length < 12) throw new Error('Choose an export password with at least 12 characters for the encrypted keystore.')
  const keystore = await new Wallet(privateKey).encrypt(keystorePassword)
  assertWalletSessionEpoch(record.id, epoch)
  return keystore
}

export async function exportWalletRecoveryPhrase(record: WalletRecord, passphrase: string): Promise<{ phrase: string; mnemonicPassphrase: string }> {
  record = { ...record }
  const epoch = beginWalletSessionOperation(record.id)
  const payload = await decryptWalletPayload(record, passphrase)
  assertWalletSessionEpoch(record.id, epoch)
  if (!('phrase' in payload) || (record.keyKind && record.keyKind !== 'mnemonic')) {
    throw new Error('This wallet was imported with a private key and has no recovery phrase to export.')
  }
  return { phrase: payload.phrase, mnemonicPassphrase: payload.mnemonicPassphrase ?? '' }
}

/** Used inside the private read worker. Keep the account seed inside its synchronous derivation. */
export async function deriveLocalReadAuthority<T>(
  record: WalletRecord, passphrase: string, signal: AbortSignal, derive: (seed: Uint8Array) => T,
): Promise<T> {
  record = { ...record }
  if (!record.solanaAddress) throw new Error('This wallet does not have a Solana private key.')
  signal.throwIfAborted()
  const epoch = beginWalletSessionOperation(record.id)
  const seed = await deriveSolanaSigningSeed(record, passphrase, epoch)
  try {
    if (bs58.encode(await getPublicKeyAsync(seed)) !== record.solanaAddress) throw new Error('Wallet address mismatch.')
    assertWalletSessionEpoch(record.id, epoch)
    signal.throwIfAborted()
    return derive(seed)
  } finally { seed.fill(0) }
}

export async function signSolanaMessage(
  record: WalletRecord,
  passphrase: string | undefined,
  message: Uint8Array,
  expectedAddress: string,
): Promise<Uint8Array> {
  record = { ...record }
  if (!record.solanaAddress) throw new Error('This wallet does not have a Solana private key.')
  if (!(message instanceof Uint8Array) || message.byteLength > 16_384) throw new Error('The requested message is too large to sign.')
  if (expectedAddress !== record.solanaAddress) throw new Error('Select the connected Solana account to sign this message.')
  const reviewedMessage = Uint8Array.from(message)
  const epoch = beginWalletSessionOperation(record.id)
  const seed = await deriveSolanaSigningSeed(record, passphrase, epoch)
  try {
    if (bs58.encode(await getPublicKeyAsync(seed)) !== expectedAddress) throw new Error('The unlocked wallet does not match the connected account.')
    assertWalletSessionEpoch(record.id, epoch)
    const signature = await signAsync(reviewedMessage, seed)
    assertWalletSessionEpoch(record.id, epoch)
    return signature
  } finally { seed.fill(0) }
}

export async function signPrivatePayStatus(record: WalletRecord, passphrase: string | undefined, proof: PrivatePayStatusProof, signal: AbortSignal): Promise<Uint8Array> {
  return signPayerReadMessage(record, passphrase, proof.payer, privatePayStatusMessage(proof), signal)
}

export function signPrivatePayJobResult(record: WalletRecord, passphrase: string | undefined, proof: PrivatePayJobResultProof, signal: AbortSignal) {
  return signPayerReadMessage(record, passphrase, proof.payer, privatePayJobResultMessage(proof), signal)
}

async function signPayerReadMessage(record: WalletRecord, passphrase: string | undefined, payer: string, message: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  record = { ...record }
  if (!record.solanaAddress) throw new Error('This wallet does not have a Solana private key.')
  if (record.solanaAddress !== payer) throw new Error('Select the original payer to read this purchase.')
  signal.throwIfAborted()
  const epoch = beginWalletSessionOperation(record.id)
  const seed = await deriveSolanaSigningSeed(record, passphrase, epoch)
  try {
    if (bs58.encode(await getPublicKeyAsync(seed)) !== payer) throw new Error('The unlocked wallet does not match the original payer.')
    signal.throwIfAborted()
    assertWalletSessionEpoch(record.id, epoch)
    const signature = await signAsync(message, seed)
    signal.throwIfAborted()
    assertWalletSessionEpoch(record.id, epoch)
    return signature
  } finally { seed.fill(0) }
}

export async function signPrivatePayBalanceChallenge(record: WalletRecord, passphrase: string | undefined, proof: BalanceChallenge, signal: AbortSignal) {
  record = { ...record }
  proof = { ...proof }
  if (!record.solanaAddress) throw new Error('This wallet does not have a Solana private key.')
  signal.throwIfAborted()
  const reviewedMessage = privatePayBalanceMessage(proof, record.solanaAddress)
  const epoch = beginWalletSessionOperation(record.id)
  const seed = await deriveSolanaSigningSeed(record, passphrase, epoch)
  try {
    if (bs58.encode(await getPublicKeyAsync(seed)) !== proof.wallet) throw new Error('The unlocked wallet does not match the protected balance owner.')
    signal.throwIfAborted()
    assertWalletSessionEpoch(record.id, epoch)
    // Recheck the same challenge's expiry after unlocking, without accepting a replacement.
    privatePayBalanceMessage(proof, record.solanaAddress)
    const signature = await signAsync(reviewedMessage, seed)
    signal.throwIfAborted()
    assertWalletSessionEpoch(record.id, epoch)
    return signature
  } finally { seed.fill(0) }
}

export async function signPreparedSolanaTransaction(
  record: WalletRecord,
  passphrase: string | undefined,
  prepared: PreparedSolanaTransaction,
  expectedPayer: string,
): Promise<string> {
  record = { ...record }
  if (!record.solanaAddress) throw new Error('This wallet does not have a Solana private key.')
  if (!prepared.transactionBase64 || !['legacy', 'v0'].includes(prepared.version)) {
    throw new Error('The provider returned an unsupported transaction format.')
  }
  if (!Array.isArray(prepared.requiredSigners) || !prepared.requiredSigners.includes(expectedPayer)) {
    throw new Error('The quoted wallet is not an authorized signer for this transaction.')
  }
  prepared = { ...prepared, requiredSigners: [...prepared.requiredSigners] }

  const epoch = beginWalletSessionOperation(record.id)
  const derivedSeed = await deriveSolanaSigningSeed(record, passphrase, epoch)

  try {
    const publicKey = new PublicKey(await getPublicKeyAsync(derivedSeed))
    const address = publicKey.toBase58()
    if (address !== record.solanaAddress || address !== expectedPayer) {
      throw new Error('The unlocked wallet does not match the selected payer address.')
    }

    const encoded = prepared.transactionBase64.trim()
    const wire = base64ToBytes(encoded)
    if (bytesToBase64(wire) !== encoded) throw new Error('The provider transaction is not canonical Base64.')

    if (prepared.version === 'legacy') {
      const transaction = Transaction.from(wire)
      const message = transaction.compileMessage()
      const required: string[] = message.accountKeys.slice(0, message.header.numRequiredSignatures).map(key => String(key.toBase58()))
      if (!required.includes(address) || !prepared.requiredSigners.every(key => required.includes(key))) {
        throw new Error('The transaction signer set does not match the provider review.')
      }
      assertWalletSessionEpoch(record.id, epoch)
      const signature = await signAsync(message.serialize(), derivedSeed)
      derivedSeed.fill(0)
      assertWalletSessionEpoch(record.id, epoch)
      transaction.addSignature(publicKey, signature)
      const signed = bytesToBase64(await transaction.serialize({ requireAllSignatures: false, verifySignatures: true }))
      assertWalletSessionEpoch(record.id, epoch)
      return signed
    }

    const transaction = VersionedTransaction.deserialize(wire)
    if (transaction.version !== 0) throw new Error('Only legacy and version 0 transactions are supported for this payment.')
    const required = transaction.message.staticAccountKeys
      .slice(0, transaction.message.header.numRequiredSignatures)
      .map(key => String(key.toBase58()))
    if (!required.includes(address) || !prepared.requiredSigners.every(key => required.includes(key))) {
      throw new Error('The transaction signer set does not match the provider review.')
    }
    assertWalletSessionEpoch(record.id, epoch)
    const signature = await signAsync(transaction.message.serialize(), derivedSeed)
    derivedSeed.fill(0)
    assertWalletSessionEpoch(record.id, epoch)
    transaction.addSignature(publicKey, signature)
    const signed = bytesToBase64(transaction.serialize())
    assertWalletSessionEpoch(record.id, epoch)
    return signed
  } finally {
    derivedSeed.fill(0)
  }
}

async function snapshotEvmTransaction(transaction: TransactionRequest): Promise<TransactionRequest> {
  // copyRequest owns data/access-list bytes and integer fields. Its nested
  // authorizations and blob byte arrays need their own SDK-normalized copies.
  const reviewed: TransactionRequest = copyRequest(transaction)
  if (reviewed.authorizationList) reviewed.authorizationList = reviewed.authorizationList.map(authorizationify)
  if (reviewed.blobs) reviewed.blobs = reviewed.blobs.map(blob => typeof blob === 'string'
    ? blob
    : blob instanceof Uint8Array ? hexlify(blob)
      : { data: hexlify(blob.data), commitment: hexlify(blob.commitment), proof: hexlify(blob.proof) })
  const [to, from] = await Promise.all([
    reviewed.to == null ? reviewed.to : resolveAddress(reviewed.to),
    reviewed.from == null ? reviewed.from : resolveAddress(reviewed.from),
  ])
  reviewed.to = to
  reviewed.from = from
  return reviewed
}

export async function signNativeEvmTransaction(record: WalletRecord, passphrase: string | undefined, transaction: TransactionRequest): Promise<string> {
  record = { ...record }
  if (!record.evmAddress) throw new Error('This wallet does not have an EVM private key.')
  const epoch = beginWalletSessionOperation(record.id)
  const reviewed = await snapshotEvmTransaction(transaction)
  const signer = evmSigner(record, await walletPayloadForSigning(record, passphrase, epoch))
  assertWalletSessionEpoch(record.id, epoch)
  const signed = await signer.signTransaction(reviewed)
  assertWalletSessionEpoch(record.id, epoch)
  return signed
}

export function signNativeEvmMessage(record: WalletRecord, message: string | Uint8Array): Promise<string>
export function signNativeEvmMessage(record: WalletRecord, passphrase: string | undefined, message: Uint8Array): Promise<string>
export async function signNativeEvmMessage(
  record: WalletRecord,
  passphraseOrMessage: string | Uint8Array | undefined,
  message?: Uint8Array,
): Promise<string> {
  record = { ...record }
  if (!record.evmAddress) throw new Error('This wallet does not have an EVM private key.')
  const passphrase = message ? passphraseOrMessage as string | undefined : undefined
  const personalMessage = message ?? passphraseOrMessage as string | Uint8Array
  const reviewedMessage = typeof personalMessage === 'string' ? personalMessage : Uint8Array.from(personalMessage)
  const epoch = beginWalletSessionOperation(record.id)
  const signer = evmSigner(record, await walletPayloadForSigning(record, passphrase, epoch))
  assertWalletSessionEpoch(record.id, epoch)
  const signature = await signer.signMessage(reviewedMessage)
  assertWalletSessionEpoch(record.id, epoch)
  return signature
}

export async function signNativeEvmTypedData(
  record: WalletRecord,
  passphrase: string | undefined,
  domain: TypedDataDomain,
  types: Record<string, Array<TypedDataField>>,
  value: Record<string, any>,
): Promise<string> {
  record = { ...record }
  if (!record.evmAddress) throw new Error('This wallet does not have an EVM private key.')
  const reviewed = structuredClone({ domain, types, value })
  const epoch = beginWalletSessionOperation(record.id)
  const signer = evmSigner(record, await walletPayloadForSigning(record, passphrase, epoch))
  assertWalletSessionEpoch(record.id, epoch)
  const signature = await signer.signTypedData(reviewed.domain, reviewed.types, reviewed.value)
  assertWalletSessionEpoch(record.id, epoch)
  return signature
}

export async function listWallets(): Promise<WalletRecord[]> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = database.transaction(storeName, 'readonly').objectStore(storeName).getAll()
    request.onsuccess = () => {
      const wallets = (request.result as WalletRecord[]).sort((a, b) => a.createdAt - b.createdAt)
      database.close()
      resolve(wallets)
    }
    request.onerror = () => { database.close(); reject(request.error ?? new Error('Could not read local wallet storage.')) }
  })
}

export async function removeWallet(id: string): Promise<void> {
  lockWalletSession(id)
  const database = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite')
    transaction.objectStore(storeName).delete(id)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Could not remove wallet.'))
  }).finally(() => database.close())
}

export async function saveBotSecret(labelInput: string, secretInput: string, passphrase: string): Promise<BotSecretRecord> {
  const label = labelInput.trim()
  if (!label || !secretInput.trim()) throw new Error('Enter a name and a secret value.')
  if (passphrase.length < 12) throw new Error('Use a vault passphrase with at least 12 characters.')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveEncryptionKey(passphrase, salt)
  const plaintext = encoder.encode(secretInput)
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
    const record: BotSecretRecord = {
      id: crypto.randomUUID(), label, createdAt: Date.now(),
      salt: bytesToBase64(salt), iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)), format: 1,
    }
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(botSecretStoreName, 'readwrite')
      transaction.objectStore(botSecretStoreName).put(record)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save the encrypted bot secret.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Bot vault storage was interrupted.'))
    }).finally(() => database.close())
    return record
  } finally {
    plaintext.fill(0)
  }
}

export async function listBotSecrets(): Promise<BotSecretRecord[]> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = database.transaction(botSecretStoreName, 'readonly').objectStore(botSecretStoreName).getAll()
    request.onsuccess = () => {
      const records = (request.result as BotSecretRecord[]).sort((a, b) => a.createdAt - b.createdAt)
      database.close()
      resolve(records)
    }
    request.onerror = () => { database.close(); reject(request.error ?? new Error('Could not read the encrypted bot vault.')) }
  })
}

export async function unlockBotSecret(record: BotSecretRecord, passphrase: string): Promise<string> {
  let plaintext: Uint8Array | undefined
  try {
    const salt = base64ToBytes(record.salt)
    const iv = base64ToBytes(record.iv)
    const key = await deriveEncryptionKey(passphrase, salt)
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv).buffer }, key, new Uint8Array(base64ToBytes(record.ciphertext)).buffer)
    plaintext = new Uint8Array(decrypted)
    return decoder.decode(plaintext)
  } catch {
    throw new Error('The passphrase did not unlock this bot secret.')
  } finally {
    plaintext?.fill(0)
  }
}

export async function removeBotSecret(id: string): Promise<void> {
  const database = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(botSecretStoreName, 'readwrite')
    transaction.objectStore(botSecretStoreName).delete(id)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Could not remove the bot secret.'))
  }).finally(() => database.close())
}
