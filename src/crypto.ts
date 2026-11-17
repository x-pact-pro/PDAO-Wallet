import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { HDNodeWallet } from 'ethers'
import { Keypair } from '@solana/web3.js'
import slip10 from 'micro-key-producer/slip10.js'
import type { DerivedAccount, VaultPayload, WalletMode, WalletRecord } from './types'
import { getAccessToken } from './auth'
import { pinnedWalletApi } from './trustedEndpoints'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const ITERATIONS = 310_000
const KEY_DB = 'pdao-wallet-device-keys'
const KEY_STORE = 'keys'
const PRF_LABEL = encoder.encode('PDAO Wallet passkey vault v1')

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  return btoa(binary)
}
function base64ToBytes(value: string) {
  const binary = atob(value)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}
function toBase64Url(bytes: Uint8Array) { return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
function fromBase64Url(value: string) { return base64ToBytes(value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4)) }

async function prfSalt() { return new Uint8Array(await crypto.subtle.digest('SHA-256', PRF_LABEL)) }
async function aesFromPrf(value: ArrayBuffer) {
  return crypto.subtle.importKey('raw', value, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}
async function legacyKey(secret: string, salt: Uint8Array) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  )
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(KEY_DB, 1)
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(KEY_STORE)) request.result.createObjectStore(KEY_STORE) }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
async function putDeviceKey(id: string, key: CryptoKey) {
  const db = await openKeyDb()
  return new Promise<void>((resolve, reject) => {
    const request = db.transaction(KEY_STORE, 'readwrite').objectStore(KEY_STORE).put(key, id)
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error)
  })
}
async function getDeviceKey(id: string): Promise<CryptoKey> {
  const db = await openKeyDb()
  return new Promise((resolve, reject) => {
    const request = db.transaction(KEY_STORE, 'readonly').objectStore(KEY_STORE).get(id)
    request.onsuccess = () => request.result ? resolve(request.result) : reject(new Error('This device no longer has the local unlock key. Recover with your 12 words.'))
    request.onerror = () => reject(request.error)
  })
}

function extensionPrf(credential: PublicKeyCredential) {
  const result = credential.getClientExtensionResults() as unknown as { prf?: { results?: { first?: ArrayBuffer } } }
  return result.prf?.results?.first
}
async function passkeyAssertion(credentialId?: string) {
  if (!window.PublicKeyCredential) throw new Error('Passkeys are not supported by this browser.')
  const salt = await prfSalt()
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    userVerification: 'required',
    timeout: 90_000,
    allowCredentials: credentialId ? [{ type: 'public-key', id: fromBase64Url(credentialId) }] : undefined,
    extensions: { prf: { eval: { first: salt.buffer } } } as AuthenticationExtensionsClientInputs,
  }
  const credential = await navigator.credentials.get({ publicKey }) as PublicKeyCredential | null
  if (!credential) throw new Error('Passkey verification was cancelled.')
  const value = extensionPrf(credential)
  if (!value) throw new Error('This passkey provider does not support encrypted wallet backup (WebAuthn PRF). Choose 12-word recovery instead.')
  return { credential, key: await aesFromPrf(value) }
}

export function deriveAddresses(mnemonic: string) {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error('Invalid BIP-39 recovery phrase')
  const evm = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0")
  const seed = mnemonicToSeedSync(mnemonic)
  const solSeed = slip10.fromMasterSeed(seed).derive("m/44'/501'/0'/0'").privateKey
  const solana = Keypair.fromSeed(solSeed)
  return { ethereumAddress: evm.address, solanaAddress: solana.publicKey.toBase58() }
}

export function deriveAccountSet(mnemonic: string, count = 5): DerivedAccount[] {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error('Invalid BIP-39 recovery phrase')
  const seed = mnemonicToSeedSync(mnemonic)
  return Array.from({ length: count }, (_, index) => {
    const evm = HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/0/${index}`)
    const solSeed = slip10.fromMasterSeed(seed).derive(`m/44'/501'/${index}'/0'`).privateKey
    return { index, ethereumAddress: evm.address, solanaAddress: Keypair.fromSeed(solSeed).publicKey.toBase58() }
  })
}

async function encryptPayload(key: CryptoKey, mnemonic: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload: VaultPayload = { mnemonic, createdAt: new Date().toISOString() }
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)))
  return { encrypted: bytesToBase64(new Uint8Array(encrypted)), iv: bytesToBase64(iv) }
}
async function decryptPayload(record: WalletRecord, key: CryptoKey) {
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(record.iv) as BufferSource }, key, base64ToBytes(record.encrypted) as BufferSource)
  const payload = JSON.parse(decoder.decode(clear)) as VaultPayload
  const addresses = deriveAddresses(payload.mnemonic)
  if (addresses.ethereumAddress !== record.ethereumAddress || addresses.solanaAddress !== record.solanaAddress) throw new Error('Wallet integrity check failed.')
  return payload
}

export async function createWallet(params: { label: string; mode: WalletMode; protection: 'device' | 'passkey'; ownerSub?: string; mnemonic?: string }) {
  const mnemonic = params.mnemonic?.trim().toLowerCase() || generateMnemonic(wordlist, 128)
  const addresses = deriveAddresses(mnemonic)
  const id = crypto.randomUUID()
  let key: CryptoKey
  let credentialId: string | undefined
  let vaultId: string | undefined
  if (params.protection === 'device') {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await putDeviceKey(id, key)
  } else {
    if (!window.PublicKeyCredential) throw new Error('Passkeys are not supported by this browser.')
    const userId = crypto.getRandomValues(new Uint8Array(32))
    const salt = await prfSalt()
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'PDAO Wallet' },
      user: { id: userId, name: `wallet-${id.slice(0, 8)}`, displayName: params.label || 'PDAO Wallet' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none', timeout: 90_000,
      extensions: { prf: { eval: { first: salt.buffer } } } as AuthenticationExtensionsClientInputs,
    } }) as PublicKeyCredential | null
    if (!credential) throw new Error('Passkey creation was cancelled.')
    credentialId = toBase64Url(new Uint8Array(credential.rawId)); vaultId = toBase64Url(userId)
    const value = extensionPrf(credential)
    key = value ? await aesFromPrf(value) : (await passkeyAssertion(credentialId)).key
  }
  const cipher = await encryptPayload(key, mnemonic)
  const record: WalletRecord = {
    id, label: params.label || 'PDAO Wallet', mode: params.mode, ownerSub: params.ownerSub,
    ...addresses, ...cipher, salt: '', createdAt: new Date().toISOString(), version: 2,
    protection: params.protection, credentialId, vaultId,
  }
  return { record, mnemonic }
}

export async function createEncryptedWallet(params: { label: string; mode: WalletMode; secret: string; ownerSub?: string; mnemonic?: string }) {
  if (params.secret.length < 12) throw new Error('Recovery secret must be at least 12 characters')
  const mnemonic = params.mnemonic?.trim().toLowerCase() || generateMnemonic(wordlist, 256)
  const addresses = deriveAddresses(mnemonic)
  const salt = crypto.getRandomValues(new Uint8Array(16)); const key = await legacyKey(params.secret, salt)
  const cipher = await encryptPayload(key, mnemonic)
  const record: WalletRecord = {
    id: crypto.randomUUID(), label: params.label || 'PDAO Wallet', mode: params.mode, ownerSub: params.ownerSub,
    ...addresses, ...cipher, salt: bytesToBase64(salt), createdAt: new Date().toISOString(), version: 1, protection: 'legacy-secret',
  }
  return { record, mnemonic }
}

export async function unlockWallet(record: WalletRecord, secret = ''): Promise<VaultPayload> {
  try {
    if (record.version === 1) {
      if (record.protection !== 'legacy-secret' || secret.length < 12)
        throw new Error('Legacy encrypted backups require their original recovery secret (minimum 12 characters).')
      return await decryptPayload(record, await legacyKey(secret, base64ToBytes(record.salt)))
    }
    if (record.protection === 'passkey') return await decryptPayload(record, (await passkeyAssertion(record.credentialId)).key)
    return await decryptPayload(record, await getDeviceKey(record.id))
  } catch (error) {
    if (error instanceof Error && /Passkey|device|provider|cancelled|12 words|original recovery secret/.test(error.message)) throw error
    throw new Error('Unable to unlock this wallet.')
  }
}

export async function backupPasskeyWallet(apiUrl: string, record: WalletRecord) {
  if (record.protection !== 'passkey' || !record.vaultId) throw new Error('This wallet is not passkey protected.')
  const token = await getAccessToken()
  if (!token) throw new Error('Secure passkey backup requires an authenticated PDAO account. Use 12-word recovery until sign-in is configured.')
  const response = await fetch(`${pinnedWalletApi(apiUrl)}/v1/vaults`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ vaultId: record.vaultId, wallet: record }) })
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || 'Encrypted backup failed.')
}

export async function recoverPasskeyWallet(apiUrl: string) {
  const token = await getAccessToken()
  if (!token) throw new Error('Sign in to the same PDAO account before recovering a cloud passkey backup.')
  const { credential, key } = await passkeyAssertion()
  const responseData = credential.response as AuthenticatorAssertionResponse
  if (!responseData.userHandle) throw new Error('This passkey does not contain a wallet recovery identifier.')
  const vaultId = toBase64Url(new Uint8Array(responseData.userHandle))
  const response = await fetch(`${pinnedWalletApi(apiUrl)}/v1/vaults/${vaultId}`, { headers: { authorization: 'Bearer ' + token } })
  if (!response.ok) throw new Error('No encrypted wallet backup was found for this passkey.')
  const data = await response.json() as { wallet: WalletRecord }
  await decryptPayload(data.wallet, key)
  return data.wallet
}

export function getSigningKeys(mnemonic: string) {
  const evm = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0")
  const seed = mnemonicToSeedSync(mnemonic)
  const solSeed = slip10.fromMasterSeed(seed).derive("m/44'/501'/0'/0'").privateKey
  return { evm, solana: Keypair.fromSeed(solSeed) }
}

export function base58Encode(bytes: Uint8Array) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  let value = 0n
  for (const byte of bytes) value = value * 256n + BigInt(byte)
  let encoded = ''
  while (value > 0n) { encoded = alphabet[Number(value % 58n)] + encoded; value /= 58n }
  for (const byte of bytes) { if (byte === 0) encoded = '1' + encoded; else break }
  return encoded || '1'
}
export function exportSecrets(mnemonic: string) {
  const keys = getSigningKeys(mnemonic)
  return { phrase: mnemonic, ethereumPrivateKey: keys.evm.privateKey, solanaPrivateKeyBase58: base58Encode(keys.solana.secretKey), accounts: deriveAccountSet(mnemonic) }
}
export function exportBundle(record: WalletRecord) { return JSON.stringify({ format: 'pdao-encrypted-wallet', exportedAt: new Date().toISOString(), wallet: record }, null, 2) }
const RECORD_KEYS = new Set(['id','label','mode','ownerSub','ethereumAddress','solanaAddress',
  'encrypted','salt','iv','createdAt','version','protection','credentialId','vaultId'])
function validImportedRecord(value: unknown): value is WalletRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !RECORD_KEYS.has(key))) return false
  if (record.version !== 1 && record.version !== 2) return false
  if (record.version === 1 && record.protection !== 'legacy-secret') return false
  if (record.version === 2 && record.protection !== 'passkey') return false
  if (typeof record.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(record.id)) return false
  if (typeof record.label !== 'string' || record.label.length > 100) return false
  if (record.mode !== 'account' && record.mode !== 'independent') return false
  if (typeof record.encrypted !== 'string' || !/^[A-Za-z0-9+/=]{32,150000}$/.test(record.encrypted)) return false
  if (typeof record.iv !== 'string' || !/^[A-Za-z0-9+/=]{12,64}$/.test(record.iv)) return false
  if (typeof record.ethereumAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(record.ethereumAddress)) return false
  if (typeof record.solanaAddress !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(record.solanaAddress)) return false
  if (record.version === 1 && (typeof record.salt !== 'string' || !/^[A-Za-z0-9+/=]{16,128}$/.test(record.salt))) return false
  if (record.version === 2 && (typeof record.credentialId !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(record.credentialId))) return false
  return JSON.stringify(record).length <= 160000
}
export function parseBundle(input: string): WalletRecord {
  if (input.length > 180000) throw new Error('Encrypted backup exceeds the supported size limit')
  const parsed = JSON.parse(input)
  if (parsed?.format !== 'pdao-encrypted-wallet' || !validImportedRecord(parsed?.wallet)) throw new Error('Unsupported or malformed encrypted backup')
  return parsed.wallet
}
