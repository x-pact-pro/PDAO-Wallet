import { verifyAsync } from '@noble/ed25519'
import {
  DepositAsset, InstructionTag, SHIELDED_POOL_PROGRAM_ID, SOL_INTERFACE, StateDiscriminator,
  TREE_ACCOUNT_SIZE, decodeTreeFees, depositInstruction, initializePoseidon,
} from '@heliuslabs/spr/interface'
import { getTreeAddress } from '@heliuslabs/spr/addresses'
import { bytes32, SigningKey } from '@heliuslabs/spr/keypair'
import { LocalShieldedKeys, fetchUserRecord, resolvedAddressFromRecord } from '@heliuslabs/spr/wallet'
import { AccountRole, address, type Instruction } from '@solana/kit'
import { PublicKey, Transaction, TransactionInstruction, type Blockhash } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  bytesToNativeBase64, createNativeRpc, nativeAmountLabel, solanaBalanceValue,
  type NativePending, type NativeReview, type NativeRpc,
} from './nativeSend'
import { deriveLocalReadAuthority, listWallets, signPreparedSolanaTransaction, type WalletRecord } from './walletVault'

const MAX_U64 = (1n << 64n) - 1n
const MAX_NETWORK_FEE = 1_000_000n
const QUOTE_AGE_MS = 30_000
const MAINNET = { commitment: 'confirmed' } as const
export const SPR_DEPOSIT_PENDING_KEY = 'pdao-spr-deposit-pending-v1'
export const SPR_DEPOSIT_PROGRAM = 'ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW'
export const SPR_DEPOSIT_TREE = '777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor'
export const SPR_SOL_MINT = '11111111111111111111111111111111'
const SPR_SOL_INTERFACE = 'CiNmas621VuyofiDSrEPfTXHKrdZuB6jMKECyNiMpLXE'

export const createSprDepositRpc = (request: typeof fetch = fetch): NativeRpc => createNativeRpc({
  solana: ['https://api.mainnet.solana.com', 'https://solana-rpc.publicnode.com'],
  evm: [],
}, request)

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type LockManagerLike = Pick<LockManager, 'request'>
export type SprPublicIdentity = {
  signingPublicKey: Uint8Array; ownerHash: Uint8Array; viewTag: Uint8Array; nullifier: Uint8Array; viewing: Uint8Array
}
export type SprDepositQuote = Readonly<{
  accountId: string; owner: string; units: bigint; fee: bigint; balance: bigint
  blockhash: string; lastValidBlockHeight: number; unsigned: string; createdAt: number
  identity: SprPublicIdentity; vaultFingerprint: string
}>
export type SprDepositPending = NativePending & Readonly<{ chain: 'solana'; reference: string; lastValidBlockHeight: number }>
export type SprDepositStatus = 'pending' | 'confirmed' | 'failed' | 'expired-unverified'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Solana RPC response.')
  return value as Record<string, unknown>
}

function u64(value: unknown): bigint {
  const n = typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value
  if (typeof n !== 'bigint' || n < 0n || n > MAX_U64) throw new Error('Invalid Solana RPC integer.')
  return n
}

function height(value: unknown): number {
  const n = u64(value)
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Solana block height.')
  return Number(n)
}

function executionFailed(err: unknown): boolean {
  if (err === null) return false
  if ((typeof err === 'string' && err.length > 0)
    || (err && typeof err === 'object' && !Array.isArray(err) && Object.keys(err).length === 1)) return true
  throw new Error('Incomplete SPR deposit execution status.')
}

function contextValue(result: unknown): unknown {
  const envelope = object(result)
  height(object(envelope.context).slot)
  if (!Object.hasOwn(envelope, 'value')) throw new Error('Incomplete Solana RPC response.')
  return envelope.value
}

function checkedAddress(value: string): string {
  const key = new PublicKey(value)
  if (key.toBase58() !== value) throw new Error('Invalid Solana address.')
  return value
}

function decodeBase64(text: string): Uint8Array {
  const bytes = Uint8Array.from(atob(text), char => char.charCodeAt(0))
  if (bytesToNativeBase64(bytes) !== text) throw new Error('Invalid base64 transaction or account.')
  return bytes
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length === b.length && Array.from(a).every((byte, i) => byte === b[i])
const fingerprint = (r: WalletRecord) => JSON.stringify([r.id, r.solanaAddress, r.format, r.salt, r.iv, r.ciphertext])

export function parseSprDepositAmount(value: string): bigint {
  const input = value.trim()
  if (!/^(?:0|[1-9]\d{0,10})(?:\.\d{1,9})?$/.test(input)) throw new Error('Enter a positive SOL amount with at most nine decimal places.')
  const [whole, fraction = ''] = input.split('.')
  const amount = BigInt(whole + fraction.padEnd(9, '0'))
  if (amount === 0n || amount > MAX_U64) throw new Error('Enter a positive amount within the Solana limit.')
  return amount
}

export const sprDepositAmountLabel = (amount: bigint) => nativeAmountLabel('solana', amount)

export async function deriveSprPublicIdentity(record: WalletRecord, passphrase: string, signal: AbortSignal): Promise<SprPublicIdentity> {
  await initializePoseidon()
  return deriveLocalReadAuthority(record, passphrase, signal, seed => {
    const checked = bytes32(seed)
    const signing = SigningKey.fromEd25519Bytes(checked)
    checked.fill(0)
    try {
      const derivationSeed = signing.derivationSeed()
      try {
        const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: address(record.solanaAddress), derivationSeed })
        try {
          const identity = keys.address()
          return {
            signingPublicKey: Uint8Array.from(identity.signingPublicKey.ed25519()),
            ownerHash: Uint8Array.from(identity.ownerHash()), viewTag: Uint8Array.from(identity.confidentialViewTag()),
            nullifier: Uint8Array.from(identity.nullifierPublicKey), viewing: Uint8Array.from(identity.viewingPublicKey.toBytes()),
          }
        } finally { keys.destroy() }
      } finally { derivationSeed.fill(0) }
    } finally { signing.destroy() }
  })
}

async function readAccount(rpc: NativeRpc, key: string) {
  return rpc.readSolanaTransfer('getAccountInfo', [key, { ...MAINNET, encoding: 'base64' }], result => {
    const raw = contextValue(result)
    if (raw === null) return undefined
    const account = object(raw)
    if (typeof account.owner !== 'string' || account.executable !== false || !Array.isArray(account.data)
      || account.data.length !== 2 || typeof account.data[0] !== 'string' || account.data[1] !== 'base64'
      || account.data[0].length > Math.ceil(TREE_ACCOUNT_SIZE / 3) * 4) {
      throw new Error('Invalid Solana account.')
    }
    const bytes = decodeBase64(account.data[0])
    if (bytes.length > TREE_ACCOUNT_SIZE) throw new Error('Unexpected Solana account size.')
    return { owner: address(account.owner), data: bytes, lamports: u64(account.lamports) }
  })
}

async function checkIdentityAndTree(rpc: NativeRpc, owner: string, expected: SprPublicIdentity) {
  if (SHIELDED_POOL_PROGRAM_ID !== SPR_DEPOSIT_PROGRAM || String(getTreeAddress(0)) !== SPR_DEPOSIT_TREE
    || String(SOL_INTERFACE) !== SPR_SOL_INTERFACE) throw new Error('The privacy SDK does not match the pinned Default Ring.')
  if (!same(expected.signingPublicKey, bs58.decode(owner))) throw new Error('The shielded signing key does not match this wallet.')
  const registered = await fetchUserRecord({ owner: address(owner), rpc: { getAccount: key => readAccount(rpc, key) } })
  if (!registered || !same(registered.nullifierPublicKey, expected.nullifier) || !same(registered.viewingPublicKey, expected.viewing)) {
    throw new Error('This wallet is not registered with its current local shielded keys.')
  }
  const resolved = resolvedAddressFromRecord(address(owner), registered).address
  if (!same(resolved.ownerHash(), expected.ownerHash) || !same(resolved.confidentialViewTag(), expected.viewTag)) {
    throw new Error('The registered shielded identity does not match this wallet.')
  }
  const tree = await readAccount(rpc, SPR_DEPOSIT_TREE)
  if (!tree || tree.owner !== SHIELDED_POOL_PROGRAM_ID || tree.data.length !== TREE_ACCOUNT_SIZE
    || tree.data[0] !== StateDiscriminator.treeAccount || tree.data[2] !== 0 || tree.data[3] !== 0) {
    throw new Error('The default privacy tree is unavailable or has an unexpected layout.')
  }
  // The SDK checks the complete tree size and discriminator. Simulation rejects a paused tree.
  decodeTreeFees(tree.data)
}

function expectedDepositData(identity: SprPublicIdentity, units: bigint): Uint8Array {
  if (identity.viewTag.length !== 32 || identity.ownerHash.length !== 32) throw new Error('Invalid shielded identity.')
  const result = new Uint8Array(78)
  result.set([InstructionTag.deposit, 1, 0, 1, 0])
  result.set(identity.viewTag, 5)
  result.set(identity.ownerHash, 37)
  new DataView(result.buffer).setBigUint64(69, units, true)
  // Byte 77 is the absent memo option.
  return result
}

function checkInstruction(ix: Instruction, owner: string, identity: SprPublicIdentity, units: bigint) {
  const accounts = ix.accounts ?? []
  const expected = [
    [SPR_DEPOSIT_TREE, AccountRole.WRITABLE], [owner, AccountRole.WRITABLE_SIGNER],
    [SPR_DEPOSIT_PROGRAM, AccountRole.READONLY], [SPR_SOL_MINT, AccountRole.READONLY],
    [SPR_SOL_INTERFACE, AccountRole.WRITABLE],
  ] as const
  if (ix.programAddress !== SHIELDED_POOL_PROGRAM_ID || !ix.data || !same(ix.data, expectedDepositData(identity, units))
    || accounts.length !== expected.length || accounts.some((item, i) => item.address !== expected[i][0] || item.role !== expected[i][1])) {
    throw new Error('The privacy deposit instruction does not match the reviewed SOL deposit.')
  }
}

async function makeDepositInstruction(owner: string, identity: SprPublicIdentity, units: bigint): Promise<Instruction> {
  const ix = await depositInstruction({
    tree: address(SPR_DEPOSIT_TREE), depositor: address(owner),
    deposits: [{ asset: DepositAsset.sol(), viewTag: bytes32(identity.viewTag), recipientOwnerHash: bytes32(identity.ownerHash), amount: units }],
  })
  checkInstruction(ix, owner, identity, units)
  return ix
}

function inspectTransaction(encoded: string, quote: Pick<SprDepositQuote, 'owner' | 'units' | 'identity' | 'blockhash'>) {
  const tx = Transaction.from(decodeBase64(encoded))
  const message = tx.compileMessage()
  if (tx.feePayer?.toBase58() !== quote.owner || tx.recentBlockhash !== quote.blockhash
    || message.header.numRequiredSignatures !== 1 || message.accountKeys[0]?.toBase58() !== quote.owner
    || tx.instructions.length !== 1) throw new Error('The transaction does not match the reviewed deposit.')
  const instruction = tx.instructions[0]
  const expectedAccounts = [SPR_DEPOSIT_TREE, quote.owner, SPR_DEPOSIT_PROGRAM, SPR_SOL_MINT, SPR_SOL_INTERFACE]
  const roles = [[false, true], [true, true], [false, false], [false, false], [false, true]]
  if (instruction.programId.toBase58() !== SPR_DEPOSIT_PROGRAM || instruction.keys.length !== expectedAccounts.length
    || instruction.keys.some((item, i) => item.pubkey.toBase58() !== expectedAccounts[i]
      || item.isSigner !== roles[i][0] || item.isWritable !== roles[i][1])
    || !same(instruction.data, expectedDepositData(quote.identity, quote.units))) {
    throw new Error('The transaction contains an unexpected instruction, account or amount.')
  }
  return tx
}

async function simulate(rpc: NativeRpc, unsigned: string, owner: string, balance: bigint, debit: bigint) {
  await rpc.readSolanaTransfer('simulateTransaction', [unsigned, {
    ...MAINNET, encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false,
    accounts: { encoding: 'base64', addresses: [owner] },
  }], result => {
    const value = object(contextValue(result))
    if (!Object.hasOwn(value, 'err') || value.err !== null || !Array.isArray(value.accounts) || value.accounts.length !== 1) {
      throw new Error('The privacy deposit simulation did not succeed.')
    }
    const remaining = u64(object(value.accounts[0]).lamports)
    if (balance < remaining || balance - remaining !== debit) {
      throw new Error('The simulated wallet debit differs from the deposit and network fee.')
    }
    return true
  })
}

export async function prepareSprDeposit(
  record: WalletRecord, passphrase: string, amount: string, signal: AbortSignal, rpc = createSprDepositRpc(),
): Promise<SprDepositQuote> {
  const units = parseSprDepositAmount(amount)
  const owner = checkedAddress(record.solanaAddress)
  const identity = await deriveSprPublicIdentity(record, passphrase, signal)
  signal.throwIfAborted()
  await checkIdentityAndTree(rpc, owner, identity)
  const latest = await rpc.readSolanaTransfer('getLatestBlockhash', [MAINNET], result => {
    const value = object(contextValue(result))
    if (typeof value.blockhash !== 'string') throw new Error('Solana did not provide a blockhash.')
    return { blockhash: checkedAddress(value.blockhash), lastValidBlockHeight: height(value.lastValidBlockHeight) }
  })
  const ix = await makeDepositInstruction(owner, identity, units)
  const instruction = new TransactionInstruction({
    programId: new PublicKey(ix.programAddress), data: Uint8Array.from(ix.data!),
    keys: ix.accounts!.map(meta => ({ pubkey: new PublicKey(meta.address),
      isSigner: meta.role === AccountRole.WRITABLE_SIGNER || meta.role === AccountRole.READONLY_SIGNER,
      isWritable: meta.role === AccountRole.WRITABLE || meta.role === AccountRole.WRITABLE_SIGNER })),
  })
  const tx = new Transaction({ feePayer: new PublicKey(owner), blockhash: latest.blockhash as Blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight }).add(instruction)
  const message = bytesToNativeBase64(tx.compileMessage().serialize())
  const unsigned = bytesToNativeBase64(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
  const [fee, balance] = await Promise.all([
    rpc.readSolanaTransfer('getFeeForMessage', [message, MAINNET], result => {
      const value = contextValue(result)
      if (value === null) throw new Error('The Solana network could not price this deposit.')
      return u64(value)
    }),
    rpc.readSolanaTransfer('getBalance', [owner, MAINNET], solanaBalanceValue),
  ])
  if (fee > MAX_NETWORK_FEE) throw new Error('The network fee exceeds the deposit fee limit.')
  if (balance < units + fee) throw new Error('The wallet balance does not cover the deposit and network fee.')
  inspectTransaction(unsigned, { owner, units, identity, blockhash: latest.blockhash })
  await simulate(rpc, unsigned, owner, balance, units + fee)
  signal.throwIfAborted()
  return { accountId: record.id, owner, units, fee, balance, ...latest, unsigned,
    createdAt: Date.now(), identity, vaultFingerprint: fingerprint(record) }
}

function fresh(quote: SprDepositQuote) {
  const age = Date.now() - quote.createdAt
  if (age < 0 || age > QUOTE_AGE_MS) throw new Error('The deposit review expired. Prepare a new review.')
}

function assertPending(value: unknown): SprDepositPending {
  const item = object(value)
  if (typeof item.id !== 'string' || item.chain !== 'solana' || typeof item.from !== 'string' || item.to !== item.from
    || typeof item.units !== 'string' || !/^[1-9]\d{0,19}$/.test(item.units) || BigInt(item.units) > MAX_U64
    || typeof item.feeUnits !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(item.feeUnits)
    || BigInt(item.feeUnits) > MAX_NETWORK_FEE || item.nonce !== null || item.externalEvm !== false
    || typeof item.acknowledged !== 'boolean' || typeof item.reference !== 'string'
    || bs58.decode(item.reference).length !== 64) throw new Error('The saved deposit reference is invalid.')
  checkedAddress(item.from)
  return { id: item.id, chain: 'solana', from: item.from, to: item.from, units: item.units, feeUnits: item.feeUnits,
    nonce: null, externalEvm: false, acknowledged: item.acknowledged, reference: item.reference,
    lastValidBlockHeight: height(item.lastValidBlockHeight) }
}

export function readSprDepositPending(storage: StorageLike): SprDepositPending | null {
  const raw = storage.getItem(SPR_DEPOSIT_PENDING_KEY)
  return raw === null ? null : assertPending(JSON.parse(raw))
}

function lockManager(): LockManagerLike {
  if (!navigator.locks) throw new Error('This browser cannot safely coordinate deposit submissions.')
  return navigator.locks
}

export async function submitSprDeposit(input: {
  quote: SprDepositQuote; record: WalletRecord; passphrase: string; storage: StorageLike; signal: AbortSignal
  onPending: (pending: SprDepositPending) => void; rpc?: NativeRpc; locks?: LockManagerLike
}): Promise<SprDepositPending> {
  const rpc = input.rpc ?? createSprDepositRpc()
  const locks = input.locks ?? lockManager()
  return locks.request('pdao-spr-deposit-v1', { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Another deposit is being prepared. Check its status before continuing.')
    if (readSprDepositPending(input.storage)) throw new Error('Check the outstanding deposit before submitting another.')
    fresh(input.quote)
    input.signal.throwIfAborted()
    const current = (await listWallets()).find(record => record.id === input.quote.accountId)
    if (!current || fingerprint(current) !== input.quote.vaultFingerprint || fingerprint(input.record) !== input.quote.vaultFingerprint) {
      throw new Error('The selected wallet changed. Prepare a new deposit review.')
    }
    const identity = await deriveSprPublicIdentity(current, input.passphrase, input.signal)
    if (!same(identity.signingPublicKey, input.quote.identity.signingPublicKey)
      || !same(identity.ownerHash, input.quote.identity.ownerHash) || !same(identity.viewTag, input.quote.identity.viewTag)
      || !same(identity.nullifier, input.quote.identity.nullifier) || !same(identity.viewing, input.quote.identity.viewing)) {
      throw new Error('The local shielded identity changed. Prepare a new review.')
    }
    await checkIdentityAndTree(rpc, input.quote.owner, identity)
    const valid = await rpc.readSolanaTransfer('isBlockhashValid', [input.quote.blockhash, MAINNET], result => {
      const value = contextValue(result)
      if (typeof value !== 'boolean') throw new Error('Invalid blockhash status.')
      return value
    })
    if (!valid) throw new Error('The deposit blockhash expired. Prepare a new review.')
    const balance = await rpc.readSolanaTransfer('getBalance', [input.quote.owner, MAINNET], solanaBalanceValue)
    if (balance < input.quote.units + input.quote.fee) throw new Error('The wallet no longer covers the deposit and fee.')
    await simulate(rpc, input.quote.unsigned, input.quote.owner, balance, input.quote.units + input.quote.fee)
    fresh(input.quote)
    input.signal.throwIfAborted()
    const unsigned = inspectTransaction(input.quote.unsigned, input.quote)
    const wire = await signPreparedSolanaTransaction(current, input.passphrase, {
      version: 'legacy', transactionBase64: input.quote.unsigned, requiredSigners: [input.quote.owner],
    }, input.quote.owner)
    const signed = inspectTransaction(wire, input.quote)
    if (!same(unsigned.compileMessage().serialize(), signed.compileMessage().serialize())
      || signed.signatures.length !== 1 || !signed.signatures[0].signature
      || !await verifyAsync(signed.signatures[0].signature, signed.compileMessage().serialize(), new PublicKey(input.quote.owner).toBytes())) {
      throw new Error('The local signature does not match the reviewed deposit.')
    }
    const signature = bs58.encode(signed.signatures[0].signature)
    const review: NativeReview = { chain: 'solana', intent: { accountId: current.id, chain: 'solana', from: input.quote.owner,
      to: input.quote.owner, units: input.quote.units }, feeUnits: input.quote.fee, blockhash: input.quote.blockhash,
      lastValidBlockHeight: input.quote.lastValidBlockHeight, preparedBase64: input.quote.unsigned }
    const broadcast = await rpc.broadcaster(review)
    fresh(input.quote)
    input.signal.throwIfAborted()
    if (readSprDepositPending(input.storage)) throw new Error('An outstanding deposit must be checked first.')
    const pending: SprDepositPending = { id: crypto.randomUUID(), chain: 'solana', from: input.quote.owner, to: input.quote.owner,
      units: input.quote.units.toString(), feeUnits: input.quote.fee.toString(), nonce: null, externalEvm: false,
      reference: signature, acknowledged: false, lastValidBlockHeight: input.quote.lastValidBlockHeight }
    input.storage.setItem(SPR_DEPOSIT_PENDING_KEY, JSON.stringify(pending))
    if (readSprDepositPending(input.storage)?.reference !== signature) throw new Error('Could not safely save the deposit reference.')
    input.onPending(pending)
    try {
      const sent = await broadcast(wire)
      if (sent !== signature) return pending
      const acknowledged = { ...pending, acknowledged: true }
      input.storage.setItem(SPR_DEPOSIT_PENDING_KEY, JSON.stringify(acknowledged))
      input.onPending(acknowledged)
      return acknowledged
    } catch {
      // Submission may have reached the node. Never retry or discard the reference here.
      return pending
    }
  })
}

export async function observeSprDeposit(pending: SprDepositPending, rpc = createSprDepositRpc()): Promise<SprDepositStatus> {
  const status = await rpc.readSolanaTransfer(
    'getSignatureStatuses',
    [[pending.reference], { searchTransactionHistory: true }],
    result => {
      const value = contextValue(result)
      if (!Array.isArray(value) || value.length !== 1) throw new Error('Invalid SPR deposit signature status.')
      if (value[0] === null) return null
      const item = object(value[0])
      if (!Object.hasOwn(item, 'err') || !['processed', 'confirmed', 'finalized'].includes(String(item.confirmationStatus))) {
        throw new Error('Incomplete SPR deposit signature status.')
      }
      if (item.confirmationStatus === 'processed') return 'pending' as const
      height(item.slot)
      return executionFailed(item.err) ? 'failed' as const : 'confirmed' as const
    },
    true,
  )
  if (status) return status
  const blockHeight = await rpc.readSolanaTransfer('getBlockHeight', [{ commitment: 'finalized' }], height)
  return blockHeight <= pending.lastValidBlockHeight ? 'pending' : 'expired-unverified'
}

export function clearSettledSprDeposit(storage: StorageLike, pending: SprDepositPending, status: SprDepositStatus) {
  if (status !== 'confirmed' && status !== 'failed') throw new Error('The deposit does not have a confirmed result.')
  if (readSprDepositPending(storage)?.reference !== pending.reference) throw new Error('The saved deposit changed.')
  storage.removeItem(SPR_DEPOSIT_PENDING_KEY)
}
