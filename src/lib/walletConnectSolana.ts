import bs58 from 'bs58'
import { Message, MessageV0, MessageV1, Transaction, VersionedTransaction, type Connection } from '@solana/web3.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

const MAX_MESSAGE_BYTES = 16_384
const MAX_TRANSACTION_BYTES = 1232
const RETIRED_PENDING_TTL_MS = 30 * 60 * 1000
const SOLANA_JOURNAL_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function decodeBase64Transaction(value: string): Uint8Array {
  if (!value || value.length > Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4 + 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('The app supplied an invalid Solana transaction.')
  }
  let binary: string
  try { binary = atob(value) } catch { throw new Error('The app supplied an invalid Solana transaction.') }
  if (!binary.length || binary.length > MAX_TRANSACTION_BYTES || btoa(binary) !== value) {
    throw new Error('The app supplied an invalid Solana transaction.')
  }
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

function decodePublicKey(value: unknown): string {
  if (typeof value !== 'string' || value.length > 44) throw new Error('The app supplied an invalid Solana account.')
  try {
    const decoded = bs58.decode(value)
    if (decoded.length !== 32 || bs58.encode(decoded) !== value) throw new Error('invalid')
    return value
  } catch { throw new Error('The app supplied an invalid Solana account.') }
}

export function parseWalletConnectSolanaMessage(params: unknown, expectedAddress: string) {
  const value = asRecord(params)
  if (!value || Object.keys(value).some(key => !['message', 'pubkey'].includes(key)) || typeof value.message !== 'string' || value.message.length > Math.ceil(MAX_MESSAGE_BYTES * 1.38) + 2) {
    throw new Error('The app supplied an invalid Solana message.')
  }
  const pubkey = decodePublicKey(value.pubkey)
  if (pubkey !== expectedAddress) throw new Error('The message request names a different PDAO account.')
  let message: Uint8Array
  try {
    message = bs58.decode(value.message)
    if (bs58.encode(message) !== value.message) throw new Error('invalid')
  } catch { throw new Error('The app supplied an invalid Solana message.') }
  if (message.byteLength > MAX_MESSAGE_BYTES) throw new Error('The requested message is too large to review safely.')
  if (isTransactionMessageForAccount(message, pubkey)) {
    throw new Error('This is a Solana transaction message. Ask the app to send it as a transaction so PDAO can review it before signing.')
  }
  return { message, pubkey, encodedMessage: value.message }
}

function isTransactionMessageForAccount(messageBytes: Uint8Array, address: string): boolean {
  const parsers = [
    () => Message.from(messageBytes),
    () => MessageV0.deserialize(messageBytes),
    () => MessageV1.deserialize(messageBytes),
  ]
  for (const parse of parsers) {
    try {
      const message = parse()
      const accountKeys = message.version === 'legacy' ? message.accountKeys : message.staticAccountKeys
      const requiredSigners = accountKeys.slice(0, message.header.numRequiredSignatures)
      const serialized = message.serialize()
      if (requiredSigners.some(key => key.toBase58() === address) &&
          serialized.length === messageBytes.length && serialized.every((byte, index) => byte === messageBytes[index])) return true
    } catch { /* The input may be an ordinary message rather than a compiled transaction. */ }
  }
  return false
}

export function previewWalletConnectSolanaMessage(message: Uint8Array): { text: string; readable: boolean } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(message)
    if (/^[\p{L}\p{M}\p{N}\p{P}\p{Z}\p{S}\r\n\t]*$/u.test(text)) return { text, readable: true }
  } catch { /* Keep opaque bytes visible in their original encoding. */ }
  return { text: `Binary message · ${message.byteLength} bytes`, readable: false }
}

export function parseWalletConnectSolanaTransaction(params: unknown, expectedAddress: string): string {
  const value = asRecord(params)
  if (!value || Object.keys(value).some(key => !['transaction', 'pubkey'].includes(key)) || typeof value.transaction !== 'string') {
    throw new Error('The app supplied an invalid Solana transaction.')
  }
  if (value.pubkey !== undefined && decodePublicKey(value.pubkey) !== expectedAddress) {
    throw new Error('The transaction request names a different PDAO account.')
  }
  decodeBase64Transaction(value.transaction)
  return value.transaction
}

export type WalletConnectSolanaSendOptions = Readonly<{
  skipPreflight: false
  preflightCommitment: 'processed' | 'confirmed' | 'finalized'
  maxRetries: number
  minContextSlot?: number
}>

export function parseWalletConnectSolanaSendRequest(params: unknown, expectedAddress: string) {
  const value = asRecord(params)
  if (!value || Object.keys(value).some(key => !['transaction', 'pubkey', 'sendOptions'].includes(key))) {
    throw new Error('The app supplied invalid transaction details.')
  }
  const transaction = parseWalletConnectSolanaTransaction({
    transaction: value.transaction,
    ...(value.pubkey !== undefined ? { pubkey: value.pubkey } : {}),
  }, expectedAddress)
  const sendOptions = parseWalletConnectSolanaSendOptions(value.sendOptions)
  return { transaction, sendOptions }
}

export function parseWalletConnectSolanaSendOptions(value: unknown): WalletConnectSolanaSendOptions {
  if (value === undefined) return { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2 }
  const options = asRecord(value)
  if (!options || Object.keys(options).some(key => !['skipPreflight', 'preflightCommitment', 'maxRetries', 'minContextSlot'].includes(key))) {
    throw new Error('The app supplied unsupported transaction send options.')
  }
  if (options.skipPreflight === true) {
    throw new Error('This app requested a send mode that PDAO cannot safely approve. Ask it to keep transaction checks enabled.')
  }
  if (options.skipPreflight !== undefined && options.skipPreflight !== false) {
    throw new Error('The app supplied invalid transaction send options.')
  }
  const commitment = options.preflightCommitment === undefined ? 'confirmed' : options.preflightCommitment
  const commitmentAliases: Record<string, 'processed' | 'confirmed' | 'finalized'> = {
    processed: 'processed', confirmed: 'confirmed', finalized: 'finalized',
    recent: 'processed', single: 'confirmed', singleGossip: 'confirmed', root: 'finalized', max: 'finalized',
  }
  if (typeof commitment !== 'string' || !commitmentAliases[commitment]) {
    throw new Error('The app supplied an unsupported transaction confirmation level.')
  }
  const maxRetries = options.maxRetries === undefined ? 2 : options.maxRetries
  if (typeof maxRetries !== 'number' || !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
    throw new Error('The app supplied an invalid transaction retry limit.')
  }
  const minContextSlot = options.minContextSlot
  if (minContextSlot !== undefined && (typeof minContextSlot !== 'number' || !Number.isSafeInteger(minContextSlot) || minContextSlot < 0)) {
    throw new Error('The app supplied an invalid transaction network context.')
  }
  return {
    skipPreflight: false,
    preflightCommitment: commitmentAliases[commitment],
    maxRetries,
    ...(minContextSlot !== undefined ? { minContextSlot } : {}),
  }
}

function messageParts(transactionBase64: string) {
  const wire = decodeBase64Transaction(transactionBase64)
  let parsed: VersionedTransaction
  try { parsed = VersionedTransaction.deserialize(wire) }
  catch { throw new Error('PDAO could not decode the Solana transaction.') }
  if (parsed.version === 'legacy') {
    const legacy = Transaction.from(wire)
    const message = legacy.compileMessage()
    return {
      version: 'legacy' as const,
      message: legacy.serializeMessage(),
      signers: message.accountKeys.slice(0, message.header.numRequiredSignatures).map(key => key.toBase58()),
      signatures: legacy.signatures.map(entry => entry.signature),
    }
  }
  if (parsed.version !== 0) throw new Error('PDAO currently supports Solana legacy and v0 transactions only.')
  const requiredSignatures = parsed.message.header.numRequiredSignatures
  return {
    version: 0 as const,
    message: parsed.message.serialize(),
    signers: parsed.message.staticAccountKeys.slice(0, requiredSignatures).map(key => key.toBase58()),
    signatures: parsed.signatures,
  }
}

/** Confirm local signing did not alter any reviewed transaction message bytes. */
export function verifyWalletConnectSolanaSignedTransaction(
  unsignedBase64: string,
  signedBase64: string,
  expectedAddress: string,
  requireAllSignatures = false,
): string {
  const unsigned = messageParts(unsignedBase64)
  const signed = messageParts(signedBase64)
  if (unsigned.version !== signed.version || unsigned.signers.join(':') !== signed.signers.join(':') ||
      unsigned.message.length !== signed.message.length || unsigned.message.some((byte, index) => byte !== signed.message[index]) ||
      !signed.signers.some(signer => signer === expectedAddress) || signed.signatures.length !== unsigned.signers.length) {
    throw new Error('The signed transaction differs from the review. Return to the app and review a fresh request.')
  }
  if (requireAllSignatures && signed.signatures.some(signature => !signature || signature.every(byte => byte === 0))) {
    throw new Error('The transaction needs another signer before PDAO can submit it.')
  }
  return walletConnectSolanaTransactionSignature(signedBase64, expectedAddress)
}

/** Return the selected wallet's detached signature from an already signed wire transaction. */
export function walletConnectSolanaTransactionSignature(transactionBase64: string, expectedAddress: string): string {
  const wire = decodeBase64Transaction(transactionBase64)
  try {
    const transaction = VersionedTransaction.deserialize(wire)
    if (transaction.version === 'legacy') {
      const legacy = Transaction.from(wire)
      const signature = legacy.signatures.find(entry => entry.publicKey.toBase58() === expectedAddress)?.signature
      if (!signature || signature.length !== 64 || signature.every(byte => byte === 0)) throw new Error('missing signature')
      return bs58.encode(signature)
    }
    if (transaction.version !== 0) throw new Error('unsupported version')
    const signerIndex = transaction.message.staticAccountKeys
      .slice(0, transaction.message.header.numRequiredSignatures)
      .findIndex(key => key.toBase58() === expectedAddress)
    const signature = signerIndex < 0 ? undefined : transaction.signatures[signerIndex]
    if (!signature || signature.length !== 64 || signature.every(byte => byte === 0)) throw new Error('missing signature')
    return bs58.encode(signature)
  } catch { throw new Error('PDAO could not verify the selected account signature in the signed transaction.') }
}

export type WalletConnectSolanaJournalRecord = Readonly<{
  topic: string
  requestId: string
  requestDigest: string
  signature: string
  createdAt: number
  retiredAt?: number
  status: 'pending' | 'accepted' | 'failed' | 'unknown'
}>

type WalletConnectSolanaJournalStorage = Pick<Storage, 'getItem' | 'setItem'>
const solanaJournalPrefix = 'pdao-walletconnect-solana-transaction-journal-v1:'
const maxSolanaJournalRows = 500
const maxSolanaJournalBytes = 500_000

function solanaJournalKey(walletScope: string) {
  if (typeof walletScope !== 'string' || walletScope.length < 1 || walletScope.length > 256) {
    throw new Error('The app transaction wallet reference is invalid.')
  }
  return `${solanaJournalPrefix}${encodeURIComponent(walletScope)}`
}

function readSolanaJournal(storage: WalletConnectSolanaJournalStorage, key: string): WalletConnectSolanaJournalRecord[] {
  const raw = storage.getItem(key)
  if (raw === null) return []
  if (raw.length > maxSolanaJournalBytes) throw new Error('The saved app transaction history is too large to read safely.')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('The saved app transaction history could not be read safely.') }
  const envelope = asRecord(parsed)
  if (envelope?.version !== 1 || !Array.isArray(envelope.records) || envelope.records.length > maxSolanaJournalRows) {
    throw new Error('The saved app transaction history has an unsupported format.')
  }
  return envelope.records.map((row): WalletConnectSolanaJournalRecord => {
    const value = asRecord(row)
    if (!value || typeof value.topic !== 'string' || !value.topic || value.topic.length > 128 ||
        typeof value.requestId !== 'string' || !value.requestId || value.requestId.length > 128 ||
        typeof value.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.requestDigest) ||
        typeof value.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(value.signature) ||
        typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) ||
        (value.retiredAt !== undefined && (typeof value.retiredAt !== 'number' || !Number.isSafeInteger(value.retiredAt))) ||
        !['pending', 'accepted', 'failed', 'unknown'].includes(String(value.status))) {
      throw new Error('The saved app transaction history contains an invalid entry.')
    }
    try { if (bs58.decode(value.signature).length !== 64 || bs58.encode(bs58.decode(value.signature)) !== value.signature) throw new Error('invalid') }
    catch { throw new Error('The saved app transaction history contains an invalid signature.') }
    return value as unknown as WalletConnectSolanaJournalRecord
  })
}

export function walletConnectSolanaRequestDigest(input: {
  chain: string
  account: string
  transaction: string
  sendOptions: WalletConnectSolanaSendOptions
}): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify({
    chain: input.chain, account: input.account, transaction: input.transaction, sendOptions: input.sendOptions,
  }))))
}

/** Stable, opaque binding for a pending approval; changing any request field invalidates it. */
export function walletConnectSolanaReviewKey(input: {
  topic: string
  requestId: string | number
  chain: string
  method: string
  account: string
  params: unknown
}): string {
  if (!input.topic || input.topic.length > 128 || !input.chain || input.chain.length > 128 ||
      !input.method || input.method.length > 80 || !input.account || input.account.length > 64) {
    throw new Error('The app transaction reference is invalid.')
  }
  let serialized: string
  try {
    serialized = JSON.stringify({ topic: input.topic, requestId: String(input.requestId), chain: input.chain,
      method: input.method, account: input.account, params: input.params })
  } catch { throw new Error('The app transaction reference is invalid.') }
  if (serialized.length > 50_000) throw new Error('The app transaction request is too large to review safely.')
  return bytesToHex(sha256(new TextEncoder().encode(serialized)))
}

/** Validate the current WalletKit stores against the approval shown to the user. */
export function assertWalletConnectSolanaRequestActive(expectedReviewKey: string, account: string, state: {
  session?: { expiry: number; namespaces: Record<string, { accounts: string[]; methods: string[] }> }
  request?: { topic: string; id: string | number; params: { chainId: string; request: { method: string; params: unknown; expiryTimestamp?: number } } }
}, nowSeconds = Date.now() / 1000): void {
  const { session, request } = state
  if (!session || !Number.isFinite(session.expiry) || session.expiry <= nowSeconds || !request) {
    throw new Error('This app request or connection has ended. Request it again before approving.')
  }
  const { chainId: chain, request: call } = request.params
  if (call.expiryTimestamp !== undefined && (!Number.isFinite(call.expiryTimestamp) || call.expiryTimestamp <= nowSeconds)) {
    throw new Error('This Solana app request has expired.')
  }
  const namespace = session.namespaces[chain] ?? session.namespaces.solana
  if (!chain.startsWith('solana:') || !namespace?.accounts.includes(`${chain}:${account}`) || !namespace.methods.includes(call.method)) {
    throw new Error('This app is no longer approved for this Solana account and method.')
  }
  const current = walletConnectSolanaReviewKey({ topic: request.topic, requestId: request.id, chain, method: call.method, account, params: call.params })
  if (current !== expectedReviewKey) {
    throw new Error('The Solana app request changed. Review its current details before approving.')
  }
}

/** A per-wallet cross-tab lock name that does not expose the local wallet identifier. */
export function walletConnectSolanaLockName(walletScope: string): string {
  if (typeof walletScope !== 'string' || walletScope.length < 1 || walletScope.length > 256) {
    throw new Error('The app transaction wallet reference is invalid.')
  }
  return `pdao-walletconnect-solana:${bytesToHex(sha256(new TextEncoder().encode(walletScope)))}`
}

export function findWalletConnectSolanaJournal(
  storage: WalletConnectSolanaJournalStorage,
  walletScope: string,
  topic: string,
  requestId: string | number,
  digest: string,
): WalletConnectSolanaJournalRecord | undefined {
  const key = solanaJournalKey(walletScope)
  const existing = readSolanaJournal(storage, key).find(row => row.topic === topic && row.requestId === String(requestId))
  if (existing && existing.requestDigest !== digest) {
    throw new Error('This app reused a request ID for a different transaction. No second transaction was sent.')
  }
  return existing
}

export function retireWalletConnectSolanaSession(storage: WalletConnectSolanaJournalStorage, walletScope: string, topic: string): number {
  const key = solanaJournalKey(walletScope)
  const rows = readSolanaJournal(storage, key)
  const retiredAt = Date.now()
  // Preserve only broadcasts that are currently in flight; their completion will remove the retired row.
  const retained = rows.flatMap(row => row.topic !== topic
    ? [row]
    : row.status === 'pending' ? [{ ...row, retiredAt }] : [])
  if (retained.length !== rows.length) storage.setItem(key, JSON.stringify({ version: 1, records: retained }))
  else if (rows.some(row => row.topic === topic && row.status === 'pending')) {
    storage.setItem(key, JSON.stringify({ version: 1, records: retained }))
  }
  return rows.length - retained.length
}

function beginSolanaJournal(
  storage: WalletConnectSolanaJournalStorage,
  walletScope: string,
  topic: string,
  requestId: string | number,
  requestDigest: string,
  signature: string,
) {
  const key = solanaJournalKey(walletScope)
  const existingRows = readSolanaJournal(storage, key)
  const now = Date.now()
  const rows = existingRows.filter(row => {
    if (row.retiredAt !== undefined) return now - row.retiredAt <= RETIRED_PENDING_TTL_MS
    if (row.status === 'pending') return true
    return now - row.createdAt <= SOLANA_JOURNAL_HISTORY_TTL_MS
  })
  if (rows.length !== existingRows.length) storage.setItem(key, JSON.stringify({ version: 1, records: rows }))
  const id = String(requestId)
  if (!topic || topic.length > 128 || !id || id.length > 128 || !/^[0-9a-f]{64}$/.test(requestDigest)) {
    throw new Error('The app transaction reference is invalid.')
  }
  const existing = findWalletConnectSolanaJournal(storage, walletScope, topic, id, requestDigest)
  if (existing) return { record: existing, reused: true }
  if (rows.length >= maxSolanaJournalRows) throw new Error('Too many recent app requests. Disconnect and reconnect this app before sending another transaction.')
  const record: WalletConnectSolanaJournalRecord = { topic, requestId: id, requestDigest, signature, createdAt: Date.now(), status: 'pending' }
  const next = JSON.stringify({ version: 1, records: [...rows, record] })
  if (next.length > maxSolanaJournalBytes) throw new Error('The saved app transaction history is full. Disconnect and reconnect this app before sending another transaction.')
  storage.setItem(key, next)
  return { record, reused: false }
}

function updateSolanaJournal(
  storage: WalletConnectSolanaJournalStorage,
  walletScope: string,
  topic: string,
  requestId: string | number,
  status: WalletConnectSolanaJournalRecord['status'],
) {
  const key = solanaJournalKey(walletScope)
  const rows = readSolanaJournal(storage, key)
  const index = rows.findIndex(row => row.topic === topic && row.requestId === String(requestId))
  if (index < 0) return
  if (rows[index].status === 'accepted' || rows[index].status === 'failed') return
  if (rows[index].retiredAt !== undefined && status !== 'pending') {
    storage.setItem(key, JSON.stringify({ version: 1, records: rows.filter((_, rowIndex) => rowIndex !== index) }))
    return
  }
  const next = [...rows]
  next[index] = { ...next[index], status }
  storage.setItem(key, JSON.stringify({ version: 1, records: next }))
}

export async function submitWalletConnectSolanaTransaction(options: {
  connection: Pick<Connection, 'sendRawTransaction' | 'getSignatureStatuses'>
  storage: WalletConnectSolanaJournalStorage
  walletScope: string
  topic: string
  requestId: string | number
  chain: string
  account: string
  transaction: string
  sendOptions: WalletConnectSolanaSendOptions
  /** RPC metadata freshness, separate from the app's stable request identity. */
  reviewedContextSlot?: number
  prepareAndSign: () => Promise<string>
  beforeBroadcast?: (signedTransaction: string) => Promise<void>
  isRetired: () => boolean
}): Promise<{ signature: string; status: 'accepted' | 'failed' | 'unknown'; reused: boolean }> {
  if (options.isRetired()) throw new Error('This app connection has ended. Reconnect it before approving another request.')
  const requestDigest = walletConnectSolanaRequestDigest(options)
  const existing = findWalletConnectSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, requestDigest)
  if (existing) {
    if (existing.status === 'accepted' || existing.status === 'failed') {
      return { signature: existing.signature, status: existing.status, reused: true }
    }
    let status: 'accepted' | 'failed' | 'unknown' = 'unknown'
    try {
      const observed = await options.connection.getSignatureStatuses([existing.signature], { searchTransactionHistory: true })
      if (observed.value[0]) status = observed.value[0].err ? 'failed' : 'accepted'
    } catch { /* Keep the signature marked unknown; never send it a second time. */ }
    if (status !== 'unknown') updateSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, status)
    return { signature: existing.signature, status, reused: true }
  }

  const minimumContextSlot = Math.max(options.sendOptions.minContextSlot ?? 0, options.reviewedContextSlot ?? 0)
  if (!Number.isSafeInteger(minimumContextSlot) || minimumContextSlot < 0) throw new Error('The reviewed Solana context slot is invalid.')

  const signedTransaction = await options.prepareAndSign()
  const signature = verifyWalletConnectSolanaSignedTransaction(options.transaction, signedTransaction, options.account, true)
  await options.beforeBroadcast?.(signedTransaction)
  const journal = beginSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, requestDigest, signature)
  if (journal.reused) return {
    signature: journal.record.signature,
    status: journal.record.status === 'accepted' || journal.record.status === 'failed' ? journal.record.status : 'unknown',
    reused: true,
  }

  try {
    if (options.isRetired()) {
      updateSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, 'unknown')
      retireWalletConnectSolanaSession(options.storage, options.walletScope, options.topic)
      throw new Error('The app connection ended after approval. PDAO did not send the transaction; reconnect and ask the app to prepare it again.')
    }
    const signedWire = decodeBase64Transaction(signedTransaction)
    let status: 'accepted' | 'failed' | 'unknown' = 'unknown'
    const rpcSendOptions: Parameters<Connection['sendRawTransaction']>[1] = {
      skipPreflight: false,
      preflightCommitment: options.sendOptions.preflightCommitment,
      maxRetries: BigInt(options.sendOptions.maxRetries),
      ...(minimumContextSlot ? { minContextSlot: BigInt(minimumContextSlot) } : {}),
    }
    const readStatus = async () => {
      try {
        const observed = await options.connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
        if (observed.value[0]) return observed.value[0].err ? 'failed' as const : 'accepted' as const
      } catch { /* A missing status is not proof that an ambiguous send missed the cluster. */ }
      return 'unknown' as const
    }
    try {
      const acceptedSignature = await options.connection.sendRawTransaction(signedWire, rpcSendOptions)
      if (acceptedSignature === signature) status = 'accepted'
    } catch {
      status = await readStatus()
      if (status === 'unknown' && !options.isRetired()) {
        // Re-broadcast only identical signed bytes; the signature still identifies one transaction.
        try {
          const retrySignature = await options.connection.sendRawTransaction(signedWire, rpcSendOptions)
          if (retrySignature === signature) status = 'accepted'
        } catch { status = await readStatus() }
      }
    }
    updateSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, status)
    return { signature, status, reused: false }
  } catch (reason) {
    if (reason instanceof Error && /connection ended after approval/.test(reason.message)) throw reason
    updateSolanaJournal(options.storage, options.walletScope, options.topic, options.requestId, 'unknown')
    return { signature, status: 'unknown', reused: false }
  }
}
