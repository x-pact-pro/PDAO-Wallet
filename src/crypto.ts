import { HDNodeWallet } from 'ethers'
import { Keypair } from '@solana/web3.js'
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import slip10 from 'micro-key-producer/slip10.js'
import type { VaultPayload, WalletMode, WalletRecord } from './types'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const ITERATIONS = 600_000

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)))
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

async function deriveEncryptionKey(secret: string, salt: Uint8Array) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function deriveAddresses(mnemonic: string) {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error('Invalid BIP-39 recovery phrase')
  const evm = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0")
  const seed = mnemonicToSeedSync(mnemonic)
  const solSeed = slip10.fromMasterSeed(seed).derive("m/44'/501'/0'/0'").privateKey
  const solana = Keypair.fromSeed(solSeed)
  return { ethereumAddress: evm.address, solanaAddress: solana.publicKey.toBase58() }
}

export async function createEncryptedWallet(params: {
  label: string
  mode: WalletMode
  secret: string
  ownerSub?: string
  mnemonic?: string
}): Promise<{ record: WalletRecord; mnemonic: string }> {
  if (params.secret.length < 12) throw new Error('Recovery secret must be at least 12 characters')
  const mnemonic = params.mnemonic?.trim().toLowerCase() || generateMnemonic(wordlist, 256)
  const addresses = deriveAddresses(mnemonic)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveEncryptionKey(params.secret, salt)
  const payload: VaultPayload = { mnemonic, createdAt: new Date().toISOString() }
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)))
  const record: WalletRecord = {
    id: crypto.randomUUID(),
    label: params.label || 'PDAO Wallet',
    mode: params.mode,
    ownerSub: params.ownerSub,
    ...addresses,
    encrypted: bytesToBase64(new Uint8Array(cipher)),
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    createdAt: new Date().toISOString(),
    version: 1,
  }
  return { record, mnemonic }
}

export async function unlockWallet(record: WalletRecord, secret: string): Promise<VaultPayload> {
  try {
    const key = await deriveEncryptionKey(secret, base64ToBytes(record.salt))
    const clear = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(record.iv) as BufferSource },
      key,
      base64ToBytes(record.encrypted) as BufferSource,
    )
    const payload = JSON.parse(decoder.decode(clear)) as VaultPayload
    const addresses = deriveAddresses(payload.mnemonic)
    if (addresses.ethereumAddress !== record.ethereumAddress || addresses.solanaAddress !== record.solanaAddress) {
      throw new Error('Address integrity check failed')
    }
    return payload
  } catch {
    throw new Error('Unable to unlock wallet. Check the recovery secret and backup file.')
  }
}

export function getSigningKeys(mnemonic: string) {
  const evm = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0")
  const seed = mnemonicToSeedSync(mnemonic)
  const solSeed = slip10.fromMasterSeed(seed).derive("m/44'/501'/0'/0'").privateKey
  return { evm, solana: Keypair.fromSeed(solSeed) }
}

export function exportBundle(record: WalletRecord) {
  return JSON.stringify({ format: 'pdao-encrypted-wallet', exportedAt: new Date().toISOString(), wallet: record }, null, 2)
}

export function parseBundle(input: string): WalletRecord {
  const parsed = JSON.parse(input)
  if (parsed?.format !== 'pdao-encrypted-wallet' || parsed?.wallet?.version !== 1) throw new Error('Unsupported backup format')
  return parsed.wallet as WalletRecord
}
