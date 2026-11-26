import { getRegisterInstructionAsync } from '@heliuslabs/spr/instructions'
import { MergeEncryptionScheme, USER_REGISTRY_PROGRAM_ID } from '@heliuslabs/spr/interface'
import { bytes32, bytes33 } from '@heliuslabs/spr/keypair'
import { decodeUserRecordAccount } from '@heliuslabs/spr/wallet'
import { verifyAsync } from '@noble/ed25519'
import { AccountRole, address, blockhash as checkedBlockhash, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit'
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js'
import bs58 from 'bs58'
import { bytesToNativeBase64, solanaBalanceValue, type NativeRpc } from './nativeSend'
import { createSprDepositRpc, deriveSprPublicIdentity, type SprPublicIdentity } from './sprDeposit'
import { listWallets, signPreparedSolanaTransaction, type WalletRecord } from './walletVault'

export const SPR_REGISTRATION_PROGRAM = String(USER_REGISTRY_PROGRAM_ID)
const RECORD_SIZE = 100 // v1 UserRecord, @heliuslabs/spr 0.9.0-alpha
const TTL = 30_000
const finalized = { commitment: 'finalized' } as const
const prefix = 'pdao-spr-registration-v1:'
type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type Keys = Pick<SprPublicIdentity, 'nullifier' | 'viewing'>
type Account = { owner: string; executable: boolean; data: Uint8Array; lamports: bigint }
export type RegistrationReceipt = Readonly<{ owner: string; keyHash: string; signature: string; lastValidBlockHeight: number }>
export type RegistrationStatus = 'registered' | 'matched-without-confirmation' | 'pending' | 'failed' | 'expired-absent' | 'different'
export type RegistrationReview = Readonly<{
  kind: 'review'; owner: string; accountId: string; recordAddress: string; keyHash: string; rent: bigint; fee: bigint
  blockhash: string; lastValidBlockHeight: number; unsigned: string; expiresAt: number
}>

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Incomplete Solana RPC response.')
  return value as Record<string, unknown>
}
function unsignedInteger(value: unknown): bigint {
  const n = typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value
  if (typeof n !== 'bigint' || n < 0n || n > 0xffffffffffffffffn) throw Error('Invalid Solana integer.')
  return n
}
function height(value: unknown): number {
  const n = unsignedInteger(value)
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Invalid Solana height.')
  return Number(n)
}
function contextValue(result: unknown, minSlot = 0): unknown {
  const envelope = object(result)
  if (height(object(envelope.context).slot) < minSlot || !Object.hasOwn(envelope, 'value')) throw Error('Incomplete or stale Solana response.')
  return envelope.value
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])
function key(value: unknown) {
  if (typeof value !== 'string' || new PublicKey(value).toBase58() !== value) throw Error('Invalid Solana address.')
  return new PublicKey(value)
}
function decode(text: string) {
  const data = Uint8Array.from(atob(text), c => c.charCodeAt(0))
  if (bytesToNativeBase64(data) !== text) throw Error('Invalid base64 encoding.')
  return data
}
function parseAccount(raw: unknown): Account {
  const a = object(raw)
  if (a.executable !== false || !Array.isArray(a.data) || a.data.length !== 2 || a.data[1] !== 'base64' || typeof a.data[0] !== 'string'
    || a.data[0].length > Math.ceil(RECORD_SIZE / 3) * 4) throw Error('Unexpected registration account layout.')
  return { owner: key(a.owner).toBase58(), data: decode(a.data[0]), lamports: unsignedInteger(a.lamports), executable: false }
}
function registryPda(owner: string) {
  return getProgramDerivedAddress({ programAddress: USER_REGISTRY_PROGRAM_ID,
    seeds: [new TextEncoder().encode('zolana/registry/v0'), getAddressEncoder().encode(address(owner))] })
}
async function publicKeyHash(keys: Keys) {
  const data = new Uint8Array(65)
  data.set(bytes32(keys.nullifier)); data.set(bytes33(keys.viewing), 32)
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), byte => byte.toString(16).padStart(2, '0')).join('')
}
async function recordHash(owner: string, account: Account, freshlyRegistered = false) {
  const record = decodeUserRecordAccount({ owner: address(account.owner), data: account.data, lamports: account.lamports })
  if (freshlyRegistered && record.mergeEncryption !== MergeEncryptionScheme.Disabled) throw Error('Unexpected merging permission in registration simulation.')
  if (String(record.owner) !== owner || record.bump !== (await registryPda(owner))[1]) throw Error('The registry record has an unexpected owner or PDA bump.')
  return publicKeyHash({ nullifier: record.nullifierPublicKey, viewing: record.viewingPublicKey })
}
async function registryState(rpc: NativeRpc, owner: string, expected: string, minSlot = 0) {
  const raw = await rpc.readSolanaTransfer('getAccountInfo', [(await registryPda(owner))[0], { ...finalized, minContextSlot: minSlot, encoding: 'base64' }], r => contextValue(r, minSlot))
  if (raw === null) return 'absent'
  return await recordHash(owner, parseAccount(raw)) === expected ? 'matching' : 'different'
}
async function makeTransaction(owner: string, keys: Keys, blockhash: string, lastValidBlockHeight: number) {
  const ix = await getRegisterInstructionAsync({ owner: address(owner), nullifierPublicKey: bytes32(keys.nullifier), viewingPublicKey: bytes33(keys.viewing) })
  const expected = [[(await registryPda(owner))[0], AccountRole.WRITABLE], [owner, AccountRole.READONLY_SIGNER],
    [owner, AccountRole.WRITABLE_SIGNER], [SystemProgram.programId.toBase58(), AccountRole.READONLY]] as const
  const data = Uint8Array.of(0, ...keys.nullifier, ...keys.viewing)
  if (String(ix.programAddress) !== SPR_REGISTRATION_PROGRAM || ix.accounts?.length !== expected.length || !ix.data || !same(Uint8Array.from(ix.data), data)
    || ix.accounts.some((meta, i) => meta.address !== expected[i][0] || meta.role !== expected[i][1])) throw Error('Unexpected SPR registration instruction.')
  const tx = new Transaction({ feePayer: key(owner), blockhash: checkedBlockhash(blockhash), lastValidBlockHeight })
  tx.add(new TransactionInstruction({ programId: key(SPR_REGISTRATION_PROGRAM), data,
    keys: ix.accounts.map(meta => ({ pubkey: key(meta.address), isSigner: meta.role === AccountRole.READONLY_SIGNER || meta.role === AccountRole.WRITABLE_SIGNER,
      isWritable: meta.role === AccountRole.WRITABLE || meta.role === AccountRole.WRITABLE_SIGNER })) }))
  return tx
}
async function costs(rpc: NativeRpc, tx: Transaction) {
  const [rent, fee] = await Promise.all([
    rpc.readSolanaTransfer('getMinimumBalanceForRentExemption', [RECORD_SIZE, finalized], unsignedInteger),
    rpc.readSolanaTransfer('getFeeForMessage', [bytesToNativeBase64(tx.compileMessage().serialize()), finalized], solanaBalanceValue),
  ])
  if (rent <= 0n || fee <= 0n) throw Error('Registration costs are unavailable.')
  return { rent, fee }
}
async function simulate(rpc: NativeRpc, q: RegistrationReview) {
  const balance = await rpc.readSolanaTransfer('getBalance', [q.owner, finalized], solanaBalanceValue)
  if (balance < q.rent + q.fee) throw Error('This wallet needs SOL for the registry rent and network fee.')
  const result = await rpc.readSolanaTransfer('simulateTransaction', [q.unsigned, { ...finalized, encoding: 'base64', sigVerify: false,
    replaceRecentBlockhash: false, accounts: { encoding: 'base64', addresses: [q.owner, q.recordAddress] } }], r => object(contextValue(r)))
  if (result.err !== null || !Array.isArray(result.accounts) || result.accounts.length !== 2) throw Error('Registration simulation failed.')
  const payer = result.accounts[0] === null ? null : parseAccount(result.accounts[0])
  const registry = parseAccount(result.accounts[1])
  if ((payer && (payer.owner !== SystemProgram.programId.toBase58() || payer.data.length !== 0))
    || balance - (payer?.lamports ?? 0n) !== q.rent + q.fee || registry.lamports !== q.rent
    || await recordHash(q.owner, registry, true) !== q.keyHash) throw Error('Simulation does not match the reviewed rent, fee and identity.')
}
export async function reviewSprRegistration(record: WalletRecord, passphrase: string, signal: AbortSignal, rpc = createSprDepositRpc()) {
  signal.throwIfAborted()
  const owner = key(record.solanaAddress).toBase58(), keys = await deriveSprPublicIdentity(record, passphrase, signal), keyHash = await publicKeyHash(keys)
  if (!same(keys.signingPublicKey, key(owner).toBytes())) throw Error('The derived identity does not belong to this wallet.')
  const state = await registryState(rpc, owner, keyHash)
  signal.throwIfAborted()
  if (state === 'matching') return { kind: 'already-registered' as const, owner }
  if (state === 'different') throw Error('This owner is registered with different keys. Registration cannot replace them.')
  const latest = await rpc.readSolanaTransfer('getLatestBlockhash', [finalized], result => object(contextValue(result)))
  const blockhash = key(latest.blockhash).toBase58(), tx = await makeTransaction(owner, keys, blockhash, height(latest.lastValidBlockHeight))
  const quote: RegistrationReview = { kind: 'review', accountId: record.id, owner, recordAddress: (await registryPda(owner))[0],
    blockhash, lastValidBlockHeight: height(latest.lastValidBlockHeight), keyHash, ...await costs(rpc, tx),
    unsigned: bytesToNativeBase64(await tx.serialize({ requireAllSignatures: false, verifySignatures: false })), expiresAt: Date.now() + TTL }
  await simulate(rpc, quote); signal.throwIfAborted()
  return quote
}
export const registrationStorageKey = (owner: string) => prefix + key(owner).toBase58()
export function readRegistrationReceipt(owner: string, storage: StoragePort): RegistrationReceipt | null {
  const value = storage.getItem(registrationStorageKey(owner))
  if (value === null) return null
  const p = object(JSON.parse(value))
  if (p.owner !== owner || typeof p.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(p.keyHash) || typeof p.signature !== 'string'
    || bs58.decode(p.signature).length !== 64 || bs58.encode(bs58.decode(p.signature)) !== p.signature) throw Error('The saved registration receipt is invalid.')
  return { owner, keyHash: p.keyHash, signature: p.signature, lastValidBlockHeight: height(p.lastValidBlockHeight) }
}
function assertFresh(q: RegistrationReview, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(q.expiresAt) || q.expiresAt <= Date.now() || q.expiresAt > Date.now() + TTL) throw Error('Review the registration again. Its quote expired.')
}
export async function submitSprRegistration(input: { quote: RegistrationReview; passphrase: string; signal: AbortSignal; storage: StoragePort;
  rpc?: NativeRpc; locks?: Pick<LockManager, 'request'> }) {
  const { quote: q, signal, storage } = input, rpc = input.rpc ?? createSprDepositRpc(), locks = input.locks ?? globalThis.navigator?.locks
  if (!locks) throw Error('A browser registration lock is required.')
  return locks.request(registrationStorageKey(q.owner), { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (!lock) throw Error('Another tab is checking or submitting this registration.')
    const prior = readRegistrationReceipt(q.owner, storage)
    if (prior) return prior
    assertFresh(q, signal)
    const record = (await listWallets()).find(x => x.id === q.accountId && x.solanaAddress === q.owner)
    if (!record || (await registryPda(q.owner))[0] !== q.recordAddress) throw Error('The selected wallet or registry changed.')
    const keys = await deriveSprPublicIdentity(record, input.passphrase, signal)
    if (!same(keys.signingPublicKey, key(q.owner).toBytes()) || await publicKeyHash(keys) !== q.keyHash || await registryState(rpc, q.owner, q.keyHash) !== 'absent') throw Error('The registry or shielded identity changed. Check registration again.')
    const tx = await makeTransaction(q.owner, keys, q.blockhash, q.lastValidBlockHeight)
    if (q.unsigned !== bytesToNativeBase64(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }))) throw Error('The reviewed transaction changed.')
    const { rent, fee } = await costs(rpc, tx)
    if (rent !== q.rent || fee !== q.fee) throw Error('Registration costs changed. Prepare a fresh review.')
    const send = await rpc.broadcaster({ chain: 'solana', intent: { accountId: record.id, chain: 'solana', from: q.owner, to: q.recordAddress, units: rent },
      feeUnits: fee, blockhash: q.blockhash, lastValidBlockHeight: q.lastValidBlockHeight, preparedBase64: q.unsigned })
    await simulate(rpc, q); assertFresh(q, signal)
    const wire = await signPreparedSolanaTransaction(record, input.passphrase, { version: 'legacy', transactionBase64: q.unsigned, requiredSigners: [q.owner] }, q.owner)
    const signed = Transaction.from(decode(wire))
    const message = signed.compileMessage().serialize()
    if (!same(message, tx.compileMessage().serialize()) || signed.signatures.length !== 1 || !signed.signature
      || !await verifyAsync(signed.signature, message, key(q.owner).toBytes())) throw Error('The signature does not match the reviewed registration.')
    assertFresh(q, signal)
    const receipt = { owner: q.owner, keyHash: q.keyHash, signature: bs58.encode(signed.signature), lastValidBlockHeight: q.lastValidBlockHeight }
    storage.setItem(registrationStorageKey(q.owner), JSON.stringify(receipt))
    if (readRegistrationReceipt(q.owner, storage)?.signature !== receipt.signature) throw Error('Registration receipt storage is unavailable.')
    // Persist the original signature before the only send attempt. Reconciliation is read-only even if the response is lost.
    try { await send(wire) } catch { /* Check this signature and registry on the next read. */ }
    return receipt
  })
}
export async function reconcileRegistration(receipt: RegistrationReceipt, rpc = createSprDepositRpc()): Promise<RegistrationStatus> {
  const status = await rpc.readSolanaTransfer('getSignatureStatuses', [[receipt.signature], { searchTransactionHistory: true }], res => {
    const rows = contextValue(res)
    if (!Array.isArray(rows) || rows.length !== 1) throw Error('Invalid signature response.')
    if (rows[0] === null) return null
    const row = object(rows[0]); const slot = height(row.slot)
    if (!['processed','confirmed','finalized'].includes(String(row.confirmationStatus)) || !Object.hasOwn(row,'err')) throw Error('Invalid signature status.')
    return { finalized: row.confirmationStatus === 'finalized', failed: row.err !== null, slot }
  }, true)
  const tip = status === null ? await rpc.readSolanaTransfer('getEpochInfo', [finalized], result => {
    const epoch = object(result)
    return { slot: height(epoch.absoluteSlot), height: height(epoch.blockHeight) }
  }) : null
  const expired = tip !== null && tip.height > receipt.lastValidBlockHeight
  const state = await registryState(rpc, receipt.owner, receipt.keyHash, tip?.slot ?? (status?.finalized ? status.slot : 0))
  if (state === 'different') return 'different'
  if (state === 'matching') return status?.finalized && !status.failed ? 'registered' : 'matched-without-confirmation'
  if (status?.finalized && status.failed) return 'failed'
  return expired ? 'expired-absent' : 'pending'
}
export async function clearRetryableRegistration(receipt: RegistrationReceipt, storage: StoragePort, rpc = createSprDepositRpc(), locks = navigator.locks) {
  if (!locks) throw Error('A browser registration lock is required.')
  await locks.request(registrationStorageKey(receipt.owner), async () => {
    const actual = readRegistrationReceipt(receipt.owner, storage)
    if (!actual || actual.signature !== receipt.signature) throw Error('The saved registration receipt changed.')
    const status = await reconcileRegistration(actual, rpc)
    if (status !== 'failed' && status !== 'expired-absent') throw Error('Check the original registration before preparing another.')
    storage.removeItem(registrationStorageKey(receipt.owner))
  })
}
