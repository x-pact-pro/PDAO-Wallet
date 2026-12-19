import bs58 from 'bs58'
import { PublicKey, Transaction } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import { decodeSwapMint, TOKEN_2022_PROGRAM } from './swapMint'
import type { NativeRpc, NativeReview } from './nativeSend'
import {
  buildDirectSolanaPayment, PDAO_SOLANA_DIRECT_PAYMENT_TREASURY,
  SOLANA_SPL_TOKEN_PROGRAM, verifyDirectSolanaPaymentSignature,
  type DirectSolanaAsset, type DirectSolanaPaymentReview as TransferReview,
} from './directSolanaPayment'

export const DIRECT_SOLANA_ASSETS = Object.freeze({
  SOL: Object.freeze({ kind: 'sol' as const, symbol: 'SOL', name: 'Solana', decimals: 9 }),
  USDC: Object.freeze({ kind: 'spl' as const, symbol: 'USDC', name: 'USD Coin', decimals: 6, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
  USDT: Object.freeze({ kind: 'spl' as const, symbol: 'USDT', name: 'Tether USD', decimals: 6, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' }),
  PDAO: Object.freeze({ kind: 'spl' as const, symbol: 'PDAO', name: 'PDAO', decimals: 6, mint: '9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump', tokenProgram: TOKEN_2022_PROGRAM }),
})
export type DirectSolanaAssetKey = keyof typeof DIRECT_SOLANA_ASSETS
export const directSolanaPaymentPendingKey = 'pdao-direct-solana-payment-pending-v1'
export const walletTransactionSubmitLockKey = 'pdao-wallet-transaction-submit-v1'
const MAX_U64 = (1n << 64n) - 1n

export type DirectSolanaPaymentInput = Readonly<{
  payer: string
  merchant: string
  amount: string
  asset: DirectSolanaAssetKey
}>
export type DirectSolanaPaymentReview = Readonly<{
  transfer: TransferReview
  input: DirectSolanaPaymentInput
  lastValidBlockHeight: number
  networkFeeLamports: bigint
  rentLamports: bigint
  sourceTokenBalance?: bigint
  createMerchantAta: boolean
  createTreasuryAta: boolean
}>
export type DirectSolanaPending = Readonly<{
  id: string
  payer: string
  merchant: string
  treasury: string
  asset: DirectSolanaAssetKey
  principal: string
  fee: string
  total: string
  blockhash: string
  lastValidBlockHeight: number
  networkFeeLamports: string
  rentLamports: string
  createMerchantAta: boolean
  createTreasuryAta: boolean
  messageBase64: string
  /** Exact already-approved wire transaction, retained only for same-signature rebroadcast. */
  signedTransactionBase64?: string
  reference: string
  acknowledged: boolean
}>
export type DirectSolanaObservation = Readonly<{
  pending: DirectSolanaPending
  status: 'pending' | 'confirmed' | 'failed' | 'expired-unverified'
  actualFeeLamports?: bigint
  slot?: number
}>
export type DirectSolanaStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Solana returned an invalid payment response.')
  return value as Record<string, any>
}
function contextual(value: unknown): unknown {
  const envelope = record(value), context = record(envelope.context)
  if (!Number.isSafeInteger(context.slot) || context.slot < 0 || !Object.hasOwn(envelope, 'value')) {
    throw new Error('Solana returned an incomplete payment response.')
  }
  return envelope.value
}
function base64(value: Uint8Array): string {
  return btoa(Array.from(value, byte => String.fromCharCode(byte)).join(''))
}
function fromBase64(value: string): Uint8Array {
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0))
  if (base64(bytes) !== value) throw new Error('Solana returned invalid transaction data.')
  return bytes
}
function u64le(bytes: Uint8Array): bigint {
  let result = 0n
  for (let i = 7; i >= 0; i -= 1) result = (result << 8n) | BigInt(bytes[i]!)
  return result
}
function fromLamports(value: unknown): bigint {
  const exact = typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value
  if (typeof exact !== 'bigint' || exact < 0n || exact > MAX_U64) throw new Error('Solana returned an invalid balance.')
  return exact
}
function assetDescriptor(key: DirectSolanaAssetKey): DirectSolanaAsset {
  const asset = DIRECT_SOLANA_ASSETS[key]
  return asset.kind === 'sol' ? { kind: 'sol' } : {
    kind: 'spl', mint: asset.mint, decimals: asset.decimals,
    ...('tokenProgram' in asset ? { tokenProgram: asset.tokenProgram } : {}),
  }
}
export function parseDirectSolanaAmount(input: string, asset: DirectSolanaAssetKey): bigint {
  const decimals = DIRECT_SOLANA_ASSETS[asset].decimals
  const value = input.trim()
  if (value.length > 100 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error('Enter a valid amount.')
  const [whole, fraction = ''] = value.split('.')
  if (fraction.length > decimals) throw new Error(`Use up to ${decimals} decimal places for ${asset}.`)
  const units = BigInt(whole! + fraction.padEnd(decimals, '0'))
  if (units <= 0n || units > MAX_U64) throw new Error('Enter an amount within the network limit.')
  return units
}
export function formatDirectSolanaAmount(units: bigint, asset: DirectSolanaAssetKey): string {
  const decimals = DIRECT_SOLANA_ASSETS[asset].decimals
  const digits = units.toString().padStart(decimals + 1, '0')
  const whole = decimals ? digits.slice(0, -decimals) : digits
  const fractional = decimals ? digits.slice(-decimals).replace(/0+$/, '') : ''
  return fractional ? `${whole}.${fractional}` : whole
}

type TokenAccount = { exists: false } | { exists: true; owner: string; mint: string; amount: bigint; frozen: boolean }
function accountData(value: unknown): { owner: string; bytes: Uint8Array } | null {
  if (value === null) return null
  const row = record(value)
  if (typeof row.owner !== 'string' || row.executable !== false || !Array.isArray(row.data) || row.data.length !== 2 || row.data[1] !== 'base64') {
    throw new Error('Solana returned an invalid token account.')
  }
  return { owner: row.owner, bytes: fromBase64(row.data[0]) }
}
function tokenAccount(value: unknown, expectedProgram: string): TokenAccount {
  const account = accountData(contextual(value))
  if (!account) return { exists: false }
  if (account.owner !== expectedProgram || account.bytes.length < 165) throw new Error('This token account does not match the selected token program.')
  if (expectedProgram === SOLANA_SPL_TOKEN_PROGRAM && account.bytes.length !== 165) throw new Error('This classic SPL account has an unsupported layout.')
  if (expectedProgram === TOKEN_2022_PROGRAM && account.bytes.length !== 165) {
    const bytes = account.bytes
    if (bytes.length <= 166 || bytes[165] !== 2) throw new Error('This Token-2022 account has an invalid extension layout.')
    let immutableOwner = false
    for (let offset = 166; offset < bytes.length;) {
      if (offset + 4 > bytes.length) throw new Error('This Token-2022 account has a truncated extension.')
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset)
      const extensionType = view.getUint16(0, true), extensionLength = view.getUint16(2, true)
      offset += 4
      if (offset + extensionLength > bytes.length || extensionType !== 7 || extensionLength !== 0 || immutableOwner) {
        throw new Error('This Token-2022 account uses an unsupported extension.')
      }
      immutableOwner = true
      offset += extensionLength
    }
    if (!immutableOwner) throw new Error('This Token-2022 account is missing its immutable-owner extension.')
  }
  const state = account.bytes[108]
  if (state !== 1 && state !== 2) throw new Error('This token account is not initialized.')
  return {
    exists: true,
    mint: new PublicKey(account.bytes.slice(0, 32)).toBase58(),
    owner: new PublicKey(account.bytes.slice(32, 64)).toBase58(),
    amount: u64le(account.bytes.slice(64, 72)),
    frozen: state === 2,
  }
}
function assertTokenAccount(account: TokenAccount, owner: string, mint: string, label: string): asserts account is Extract<TokenAccount, { exists: true }> {
  if (!account.exists || account.owner !== owner || account.mint !== mint || account.frozen) {
    throw new Error(`${label} token account is missing, frozen, or does not match the selected token.`)
  }
}
function mintInfo(value: unknown, mint: string): number {
  const account = accountData(contextual(value))
  if (!account) throw new Error('The selected token mint does not exist.')
  if (mint === DIRECT_SOLANA_ASSETS.PDAO.mint) {
    const decoded = decodeSwapMint(new PublicKey(mint), account.owner, account.bytes)
    if (decoded.program !== DIRECT_SOLANA_ASSETS.PDAO.tokenProgram) {
      throw new Error('The official PDAO mint is not owned by the supported Token-2022 program.')
    }
    return decoded.decimals
  }
  if (account.owner !== SOLANA_SPL_TOKEN_PROGRAM || account.bytes.length !== 82 || account.bytes[45] !== 1)
    throw new Error('The selected stablecoin mint is not a valid classic SPL token.')
  const decimals = account.bytes[44]!
  if (mint !== DIRECT_SOLANA_ASSETS.USDC.mint && mint !== DIRECT_SOLANA_ASSETS.USDT.mint) throw new Error('This token is not enabled for direct checkout.')
  return decimals
}

export async function prepareDirectSolanaPayment(rpc: NativeRpc, input: DirectSolanaPaymentInput): Promise<DirectSolanaPaymentReview> {
  const asset = assetDescriptor(input.asset)
  const principal = parseDirectSolanaAmount(input.amount, input.asset)
  const { blockhash, lastValidBlockHeight } = await rpc.readSolanaTransfer('getLatestBlockhash', [{ commitment: 'confirmed' }], result => {
    const value = record(contextual(result))
    if (typeof value.blockhash !== 'string' || !Number.isSafeInteger(value.lastValidBlockHeight) || value.lastValidBlockHeight < 0) throw new Error('Solana did not return a usable blockhash.')
    return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight as number }
  })

  let createMerchantAta = false, createTreasuryAta = false, rentLamports = 0n, sourceTokenBalance: bigint | undefined
  let preliminary: TransferReview
  if (asset.kind === 'sol') {
    preliminary = await buildDirectSolanaPayment({ payer: input.payer, merchant: input.merchant, principal, blockhash, asset })
  } else {
    const decimals = await rpc.readSolanaTransfer('getAccountInfo', [asset.mint, { encoding: 'base64', commitment: 'confirmed' }], value => mintInfo(value, asset.mint))
    if (decimals !== asset.decimals) throw new Error('The official token precision does not match the on-chain mint.')
    const probe = await buildDirectSolanaPayment({ payer: input.payer, merchant: input.merchant, principal, blockhash, asset })
    const tokenProgram = asset.tokenProgram || SOLANA_SPL_TOKEN_PROGRAM
    const [source, merchant, treasury] = await Promise.all([
      rpc.readSolanaTransfer('getAccountInfo', [probe.sourceTokenAccount, { encoding: 'base64', commitment: 'confirmed' }], value => tokenAccount(value, tokenProgram)),
      rpc.readSolanaTransfer('getAccountInfo', [probe.merchantTokenAccount, { encoding: 'base64', commitment: 'confirmed' }], value => tokenAccount(value, tokenProgram)),
      rpc.readSolanaTransfer('getAccountInfo', [probe.treasuryTokenAccount, { encoding: 'base64', commitment: 'confirmed' }], value => tokenAccount(value, tokenProgram)),
    ])
    assertTokenAccount(source, input.payer, asset.mint, 'Your')
    const requiredTokenDebit = input.payer === input.merchant ? probe.fee : probe.total
    if (source.amount < requiredTokenDebit) throw new Error(`Your ${input.asset} balance does not cover the ${input.payer === input.merchant ? '10% fee' : 'payment and 10% fee'}.`)
    sourceTokenBalance = source.amount
    if (merchant.exists) assertTokenAccount(merchant, input.merchant, asset.mint, 'Merchant')
    else createMerchantAta = true
    if (treasury.exists) assertTokenAccount(treasury, PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, asset.mint, 'PDAO fee')
    else createTreasuryAta = true
    if (createMerchantAta || createTreasuryAta) {
      const tokenAccountSize = tokenProgram === TOKEN_2022_PROGRAM ? 170 : 165
      const rentPerAccount = await rpc.readSolanaTransfer('getMinimumBalanceForRentExemption', [tokenAccountSize, { commitment: 'confirmed' }], fromLamports)
      if (rentPerAccount === 0n) throw new Error('Solana did not return the required token-account rent.')
      const sameRecipientAccount = probe.merchantTokenAccount === probe.treasuryTokenAccount
      const accountCount = sameRecipientAccount
        ? Number(createMerchantAta || createTreasuryAta)
        : Number(createMerchantAta) + Number(createTreasuryAta)
      rentLamports = rentPerAccount * BigInt(accountCount)
    }
    preliminary = await buildDirectSolanaPayment({ payer: input.payer, merchant: input.merchant, principal, blockhash, asset, createMerchantAta, createTreasuryAta })
  }

  const [networkFeeLamports, payerBalance] = await Promise.all([
    rpc.readSolanaTransfer('getFeeForMessage', [preliminary.messageBase64, { commitment: 'confirmed' }], value => {
      const exact = contextual(value)
      if (exact === null) throw new Error('Solana could not estimate the network fee. Prepare the payment again.')
      return fromLamports(exact)
    }),
    rpc.readSolanaTransfer('getBalance', [input.payer, { commitment: 'confirmed' }], value => fromLamports(contextual(value))),
  ])
  const debit = asset.kind === 'sol' ? input.payer === input.merchant ? preliminary.fee : preliminary.total : 0n
  if (payerBalance < debit + networkFeeLamports + rentLamports) {
    throw new Error(asset.kind === 'sol'
      ? 'Your SOL balance does not cover the amount, 10% fee, and network fee.'
      : 'Your SOL balance does not cover the network fee and token-account rent.')
  }
  return Object.freeze({ transfer: preliminary, input: Object.freeze({ ...input, amount: input.amount.trim() }),
    lastValidBlockHeight, networkFeeLamports, rentLamports, createMerchantAta, createTreasuryAta,
    ...(sourceTokenBalance !== undefined ? { sourceTokenBalance } : {}) })
}

export async function directPaymentNativeReview(review: TransferReview, lastValidBlockHeight: number): Promise<Extract<NativeReview, { chain: 'solana' }>> {
  return {
    chain: 'solana',
    intent: { accountId: 'direct-merchant-payment', chain: 'solana', network: 'solana', from: review.payer,
      to: review.merchant, units: review.total },
    feeUnits: 0n, blockhash: review.blockhash, lastValidBlockHeight,
    preparedBase64: base64(await review.transaction.serialize({ requireAllSignatures: false, verifySignatures: false })),
  }
}

function validatePending(value: unknown): DirectSolanaPending {
  const row = record(value)
  const asset = row.asset as DirectSolanaAssetKey
  if (!Object.hasOwn(DIRECT_SOLANA_ASSETS, asset) || typeof row.id !== 'string' || row.id.length > 80 ||
      typeof row.payer !== 'string' || typeof row.merchant !== 'string' || row.treasury !== PDAO_SOLANA_DIRECT_PAYMENT_TREASURY ||
      typeof row.blockhash !== 'string' || typeof row.messageBase64 !== 'string' || row.messageBase64.length > 50_000 ||
      (row.signedTransactionBase64 !== undefined && (typeof row.signedTransactionBase64 !== 'string' || row.signedTransactionBase64.length > 100_000)) ||
      typeof row.reference !== 'string' || typeof row.acknowledged !== 'boolean' ||
      typeof row.createMerchantAta !== 'boolean' || typeof row.createTreasuryAta !== 'boolean' ||
      !Number.isSafeInteger(row.lastValidBlockHeight) || row.lastValidBlockHeight < 0 ||
      !['principal', 'fee', 'total', 'networkFeeLamports', 'rentLamports'].every(key => typeof row[key] === 'string' && /^(0|[1-9]\d{0,19})$/.test(row[key]))) {
    throw new Error('The saved direct-payment status could not be read. Do not start another payment yet.')
  }
  const reference = bs58.decode(row.reference)
  if (reference.length !== 64 || PublicKey.isOnCurve(new PublicKey(row.payer).toBytes()) === false) {
    throw new Error('The saved direct-payment status is invalid. Do not start another payment yet.')
  }
  if (row.signedTransactionBase64 !== undefined) {
    const signedWire = fromBase64(row.signedTransactionBase64)
    let signed: Transaction
    try { signed = Transaction.from(signedWire) }
    catch (error) { throw new Error('The saved payment approval is invalid. Do not resubmit it.', { cause: error }) }
    const signature = signed.signature
    const message = signed.compileMessage().serialize()
    if (!signature || bs58.encode(signature) !== row.reference || base64(message) !== row.messageBase64 ||
        !ed25519.verify(signature, message, new PublicKey(row.payer).toBytes(), { zip215: false })) {
      throw new Error('The saved payment approval does not match its reviewed transaction. Do not resubmit it.')
    }
  }
  return {
    id: row.id, payer: new PublicKey(row.payer).toBase58(), merchant: new PublicKey(row.merchant).toBase58(),
    treasury: row.treasury, asset, principal: row.principal, fee: row.fee, total: row.total,
    blockhash: new PublicKey(row.blockhash).toBase58(), lastValidBlockHeight: row.lastValidBlockHeight,
    networkFeeLamports: row.networkFeeLamports, rentLamports: row.rentLamports,
    createMerchantAta: row.createMerchantAta === true, createTreasuryAta: row.createTreasuryAta === true,
    messageBase64: row.messageBase64,
    ...(typeof row.signedTransactionBase64 === 'string' ? { signedTransactionBase64: row.signedTransactionBase64 } : {}),
    reference: row.reference, acknowledged: row.acknowledged,
  }
}
export function readDirectSolanaPending(storage: DirectSolanaStorage): DirectSolanaPending | null {
  const raw = storage.getItem(directSolanaPaymentPendingKey)
  return raw === null ? null : validatePending(JSON.parse(raw))
}
export function clearDirectSolanaPending(storage: DirectSolanaStorage, id: string) {
  if (readDirectSolanaPending(storage)?.id === id) storage.removeItem(directSolanaPaymentPendingKey)
}
function persistPending(storage: DirectSolanaStorage, pending: DirectSolanaPending) {
  storage.setItem(directSolanaPaymentPendingKey, JSON.stringify(pending))
}

export async function submitDirectSolanaPayment(input: {
  rpc: NativeRpc
  review: DirectSolanaPaymentReview
  storage: DirectSolanaStorage
  assertCurrent: () => Promise<void>
  sign: (prepared: { transactionBase64: string; version: 'legacy'; requiredSigners: string[] }) => Promise<Uint8Array>
  onPending: (pending: DirectSolanaPending) => void
}) {
  const { rpc, review, storage, assertCurrent, sign, onPending } = input
  if (readDirectSolanaPending(storage)) throw new Error('Check the previous payment before starting another.')
  const nativeReview = await directPaymentNativeReview(review.transfer, review.lastValidBlockHeight)
  const valid = await rpc.readSolanaTransfer('isBlockhashValid', [review.transfer.blockhash, { commitment: 'confirmed' }], value => {
    const result = contextual(value)
    if (typeof result !== 'boolean') throw new Error('Solana could not verify the payment review.')
    return result
  })
  if (!valid) throw new Error('The payment review expired. Prepare it again before signing.')
  await assertCurrent()
  const unsigned = base64(await review.transfer.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }))
  const wire = await sign({ transactionBase64: unsigned, version: 'legacy', requiredSigners: [review.transfer.payer] })
  const signedWire = await verifyDirectSolanaPaymentSignature(review.transfer, wire)
  const signed = Transaction.from(signedWire)
  if (!signed.signature) throw new Error('The signed payment has no payer signature.')
  const reference = bs58.encode(signed.signature)
  await assertCurrent()
  if (readDirectSolanaPending(storage)) throw new Error('Another direct payment is already being recovered.')
  const pending: DirectSolanaPending = Object.freeze({
    id: crypto.randomUUID(), payer: review.transfer.payer, merchant: review.transfer.merchant,
    treasury: review.transfer.treasury, asset: review.input.asset, principal: review.transfer.principal.toString(),
    fee: review.transfer.fee.toString(), total: review.transfer.total.toString(), blockhash: review.transfer.blockhash,
    lastValidBlockHeight: review.lastValidBlockHeight, networkFeeLamports: review.networkFeeLamports.toString(),
    rentLamports: review.rentLamports.toString(), createMerchantAta: review.createMerchantAta,
    createTreasuryAta: review.createTreasuryAta,
    messageBase64: review.transfer.messageBase64, signedTransactionBase64: base64(signedWire), reference, acknowledged: false,
  })
  persistPending(storage, pending)
  onPending(pending)
  // Keep the exact signed message and reference if network acknowledgement is uncertain.
  const send = await rpc.broadcaster(nativeReview)
  const returned = await send(base64(signedWire))
  if (returned !== reference) throw new Error('Solana returned a different payment signature. Keep the saved payment status and check it before retrying.')
  const submitted = Object.freeze({ ...pending, acknowledged: true })
  persistPending(storage, submitted)
  onPending(submitted)
  return submitted
}

/** Re-broadcast the exact signed transaction after an uncertain RPC acknowledgement.
 *  It never creates a new signature, and it refuses to resend after the blockhash expires.
 */
export async function retryDirectSolanaPayment(input: {
  rpc: NativeRpc
  storage: DirectSolanaStorage
  pendingInput: DirectSolanaPending
  onPending: (pending: DirectSolanaPending) => void
}) {
  const { rpc, storage, pendingInput, onPending } = input
  const pending = validatePending(pendingInput)
  if (!pending.signedTransactionBase64) throw new Error('This saved payment cannot be resent. Check its status before taking another action.')
  const current = readDirectSolanaPending(storage)
  if (current?.id !== pending.id || current.reference !== pending.reference ||
      current.signedTransactionBase64 !== pending.signedTransactionBase64) {
    throw new Error('The saved payment changed. Check its status before taking another action.')
  }

  const observation = await observeDirectSolanaPayment(rpc, pending)
  if (observation.status !== 'pending') {
    persistDirectSolanaObservation(storage, observation)
    const saved = readDirectSolanaPending(storage)
    return saved ? { ...observation, pending: saved } : observation
  }
  const blockhashValid = await rpc.readSolanaTransfer('isBlockhashValid', [pending.blockhash, { commitment: 'confirmed' }], value => {
    const result = contextual(value)
    if (typeof result !== 'boolean') throw new Error('Solana could not verify whether the saved payment can still be sent.')
    return result
  })
  if (!blockhashValid) throw new Error('The saved payment expired. Check its status; it cannot be resent.')

  const asset = assetDescriptor(pending.asset)
  const transfer = await buildDirectSolanaPayment({ payer: pending.payer, merchant: pending.merchant,
    principal: BigInt(pending.principal), blockhash: pending.blockhash, asset,
    createMerchantAta: pending.createMerchantAta, createTreasuryAta: pending.createTreasuryAta })
  const nativeReview = await directPaymentNativeReview(transfer, pending.lastValidBlockHeight)
  const send = await rpc.broadcaster(nativeReview)
  const returned = await send(pending.signedTransactionBase64)
  if (returned !== pending.reference) throw new Error('Solana returned a different signature. Keep checking the saved payment status.')

  const latest = readDirectSolanaPending(storage)
  if (latest?.id !== pending.id || latest.reference !== pending.reference) {
    throw new Error('The saved payment changed while it was being sent. Check its status before taking another action.')
  }
  const submitted = Object.freeze({ ...latest, acknowledged: true })
  persistPending(storage, submitted)
  onPending(submitted)
  return { pending: submitted, status: 'pending' as const }
}

function tokenAmount(rows: unknown, accountIndex: number, owner: string, mint: string): bigint | null {
  if (!Array.isArray(rows)) throw new Error('Solana returned incomplete token balances.')
  const found = rows.find(value => {
    const row = record(value)
    return row.accountIndex === accountIndex && row.owner === owner && row.mint === mint
  })
  if (!found) return null
  const row = record(found), amount = record(row.uiTokenAmount).amount
  if (typeof amount !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(amount)) throw new Error('Solana returned an invalid token receipt.')
  return BigInt(amount)
}
function transferIndex(keys: string[], address: string) {
  const index = keys.indexOf(address)
  if (index < 0) throw new Error('The payment receipt does not contain a reviewed recipient.')
  return index
}

export async function observeDirectSolanaPayment(rpc: NativeRpc, pendingInput: DirectSolanaPending): Promise<DirectSolanaObservation> {
  const pending = validatePending(pendingInput)
  const asset = assetDescriptor(pending.asset)
  const reconstructed = await buildDirectSolanaPayment({ payer: pending.payer, merchant: pending.merchant,
    principal: BigInt(pending.principal), blockhash: pending.blockhash, asset,
    createMerchantAta: pending.createMerchantAta, createTreasuryAta: pending.createTreasuryAta })
  if (reconstructed.fee !== BigInt(pending.fee) || reconstructed.total !== BigInt(pending.total) || reconstructed.messageBase64 !== pending.messageBase64) {
    throw new Error('The saved transaction no longer matches its payment details.')
  }
  const status = await rpc.readSolanaTransfer('getSignatureStatuses', [[pending.reference], { searchTransactionHistory: true }], value => {
    const rows = contextual(value)
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('Solana returned an invalid payment status.')
    if (rows[0] === null) return null
    const row = record(rows[0])
    if (!['processed', 'confirmed', 'finalized'].includes(row.confirmationStatus) || !Number.isSafeInteger(row.slot)) {
      throw new Error('Solana returned an incomplete payment status.')
    }
    return { confirmationStatus: row.confirmationStatus as 'processed' | 'confirmed' | 'finalized', slot: row.slot as number, err: row.err }
  }, true)
  if (status?.confirmationStatus === 'processed') return { pending: Object.freeze({ ...pending, acknowledged: true }), status: 'pending' }
  if (status?.err !== undefined && status?.err !== null) {
    return { pending: Object.freeze({ ...pending, acknowledged: true }), status: 'failed', ...(status ? { slot: status.slot } : {}) }
  }
  if (!status) {
    const height = await rpc.readSolanaTransfer('getBlockHeight', [{ commitment: 'finalized' }], value => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Solana returned an invalid block height.')
      return value
    })
    return height <= pending.lastValidBlockHeight
      ? { pending, status: 'pending' }
      : { pending, status: 'expired-unverified' }
  }
  const tx = await rpc.readSolanaTransfer('getTransaction', [pending.reference, {
    encoding: 'base64', commitment: status.confirmationStatus, maxSupportedTransactionVersion: 0,
  }], value => {
    if (value === null) return null
    const row = record(value)
    if (!Array.isArray(row.transaction) || row.transaction[1] !== 'base64' || typeof row.transaction[0] !== 'string') {
      throw new Error('Solana returned an invalid payment receipt.')
    }
    const wire = fromBase64(row.transaction[0])
    const transaction = Transaction.from(wire)
    const signature = transaction.signature
    if (!signature || bs58.encode(signature) !== pending.reference || base64(transaction.compileMessage().serialize()) !== pending.messageBase64) {
      throw new Error('The payment receipt does not match the exact reviewed transaction.')
    }
    if (!ed25519.verify(signature, transaction.compileMessage().serialize(), new PublicKey(pending.payer).toBytes(), { zip215: false })) {
      throw new Error('The payment receipt signature is invalid.')
    }
    const meta = record(row.meta)
    const actualFeeLamports = fromLamports(meta.fee)
    if (meta.err !== null) return { status: 'failed' as const, actualFeeLamports, slot: row.slot as number }
    const message = transaction.compileMessage()
    const keys = message.accountKeys.map(key => key.toBase58())
    const principal = BigInt(pending.principal), fee = BigInt(pending.fee)
    if (asset.kind === 'sol') {
      const pre = meta.preBalances, post = meta.postBalances
      if (!Array.isArray(pre) || !Array.isArray(post) || pre.length !== keys.length || post.length !== keys.length) throw new Error('The SOL receipt has incomplete balances.')
      const payer = transferIndex(keys, pending.payer), merchant = transferIndex(keys, pending.merchant), treasury = transferIndex(keys, pending.treasury)
      const merchantDelta = fromLamports(post[merchant]) - fromLamports(pre[merchant])
      const treasuryDelta = fromLamports(post[treasury]) - fromLamports(pre[treasury])
      const selfRecipient = pending.payer === pending.merchant
      const recipientsMatch = selfRecipient
        ? merchantDelta === -(fee + actualFeeLamports) && treasuryDelta === fee
        : pending.merchant === pending.treasury
          ? merchantDelta === principal + fee
          : merchantDelta === principal && treasuryDelta === fee
      const expectedPayerDebit = (selfRecipient ? fee : principal + fee) + actualFeeLamports
      if (fromLamports(pre[payer]) - fromLamports(post[payer]) !== expectedPayerDebit || !recipientsMatch) {
        throw new Error('The SOL receipt does not prove the reviewed merchant and fee amounts.')
      }
    } else {
      const mint = asset.mint
      const source = transferIndex(keys, reconstructed.sourceTokenAccount!)
      const merchant = transferIndex(keys, reconstructed.merchantTokenAccount!)
      const treasury = transferIndex(keys, reconstructed.treasuryTokenAccount!)
      const pre = meta.preTokenBalances, post = meta.postTokenBalances
      const sourceBefore = tokenAmount(pre, source, pending.payer, mint) ?? 0n
      const sourceAfter = tokenAmount(post, source, pending.payer, mint) ?? 0n
      const merchantBefore = tokenAmount(pre, merchant, pending.merchant, mint) ?? 0n
      const merchantAfter = tokenAmount(post, merchant, pending.merchant, mint) ?? 0n
      const treasuryBefore = tokenAmount(pre, treasury, pending.treasury, mint) ?? 0n
      const treasuryAfter = tokenAmount(post, treasury, pending.treasury, mint) ?? 0n
      const selfRecipient = pending.payer === pending.merchant
      const recipientsMatch = selfRecipient
        ? merchantAfter - merchantBefore === -(sourceBefore - sourceAfter) && sourceBefore - sourceAfter === fee && treasuryAfter - treasuryBefore === fee
        : reconstructed.merchantTokenAccount === reconstructed.treasuryTokenAccount
          ? merchantAfter - merchantBefore === principal + fee
          : merchantAfter - merchantBefore === principal && treasuryAfter - treasuryBefore === fee
      const expectedTokenDebit = selfRecipient ? fee : principal + fee
      if (sourceBefore - sourceAfter !== expectedTokenDebit || !recipientsMatch) {
        throw new Error('The token receipt does not prove the reviewed merchant and fee amounts.')
      }
    }
    if (!Number.isSafeInteger(row.slot) || row.slot !== status.slot) throw new Error('The payment receipt slot does not match its status.')
    return { status: 'confirmed' as const, actualFeeLamports, slot: row.slot as number }
  }, true)
  if (!tx) return { pending, status: 'pending' }
  return { pending: Object.freeze({ ...pending, acknowledged: true }), ...tx }
}

export function persistDirectSolanaObservation(storage: DirectSolanaStorage, observation: DirectSolanaObservation) {
  const current = readDirectSolanaPending(storage)
  if (current?.id !== observation.pending.id || current.reference !== observation.pending.reference) return false
  const terminal = observation.status === 'confirmed' || observation.status === 'failed' || observation.status === 'expired-unverified'
  if (current.acknowledged !== observation.pending.acknowledged || (terminal && current.signedTransactionBase64)) {
    const { signedTransactionBase64: _discarded, ...withoutWire } = observation.pending
    persistPending(storage, terminal ? withoutWire : observation.pending)
  }
  return true
}
