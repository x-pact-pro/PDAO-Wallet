import { ed25519 } from '@noble/curves/ed25519'
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, type Blockhash } from '@solana/web3.js'
import { DirectSolanaPaymentIntegrityError } from './directSolanaPaymentErrors'
import { TOKEN_2022_PROGRAM } from './swapMint'

export const PDAO_SOLANA_DIRECT_PAYMENT_TREASURY = '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL'
export const SOLANA_SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const SOLANA_ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'

const U64_MAX = (1n << 64n) - 1n
const tokenProgram = new PublicKey(SOLANA_SPL_TOKEN_PROGRAM)
const associatedTokenProgram = new PublicKey(SOLANA_ASSOCIATED_TOKEN_PROGRAM)

export type DirectSolanaAsset =
  | Readonly<{ kind: 'sol' }>
  | Readonly<{ kind: 'spl'; mint: string; decimals: number; tokenProgram?: typeof SOLANA_SPL_TOKEN_PROGRAM | typeof TOKEN_2022_PROGRAM }>

export type DirectSolanaPaymentInput = Readonly<{
  payer: string
  merchant: string
  principal: bigint
  blockhash: string
  asset: DirectSolanaAsset
  /** Set only after checking the ATA is absent; idempotent instructions close the race. */
  createMerchantAta?: boolean
  /** Set only after checking the ATA is absent; idempotent instructions close the race. */
  createTreasuryAta?: boolean
}>

export type DirectSolanaPaymentReview = Readonly<{
  payer: string
  merchant: string
  treasury: string
  principal: bigint
  fee: bigint
  total: bigint
  blockhash: string
  asset: DirectSolanaAsset
  sourceTokenAccount?: string
  merchantTokenAccount?: string
  treasuryTokenAccount?: string
  transaction: Transaction
  messageBase64: string
}>

function canonicalAddress(value: unknown, label: string): PublicKey {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) throw new Error(`Enter a valid ${label}.`)
  try {
    const key = new PublicKey(value)
    if (key.toBase58() !== value) throw new Error()
    return key
  } catch {
    throw new Error(`Enter a valid ${label}.`)
  }
}

function amounts(principal: bigint) {
  if (typeof principal !== 'bigint' || principal <= 0n || principal > U64_MAX) throw new Error('Enter a valid payment amount.')
  const fee = principal / 10n + (principal % 10n === 0n ? 0n : 1n)
  const total = principal + fee
  if (total > U64_MAX) throw new Error('This payment is larger than Solana can transfer in one instruction.')
  return { fee, total }
}

async function ata(owner: PublicKey, mint: PublicKey, program: PublicKey) {
  return PublicKey.findProgramAddress(
    [owner.toBytes(), program.toBytes(), mint.toBytes()], associatedTokenProgram,
  ).then(([address]) => address)
}

function createAta(payer: PublicKey, owner: PublicKey, mint: PublicKey, address: PublicKey, program: PublicKey) {
  return new TransactionInstruction({
    programId: associatedTokenProgram,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: address, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: program, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1), // Associated Token Account CreateIdempotent.
  })
}

function transferChecked(source: PublicKey, mint: PublicKey, destination: PublicKey, payer: PublicKey, amount: bigint, decimals: number, program: PublicKey) {
  const data = new Uint8Array(10)
  data[0] = 12 // SPL Token TransferChecked.
  let remaining = amount
  for (let index = 1; index < 9; index += 1) {
    data[index] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  data[9] = decimals
  return new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false },
    ],
    data,
  })
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function base64(bytes: Uint8Array) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}

function bytesFromBase64(value: string) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0))
}

export async function buildDirectSolanaPayment(input: DirectSolanaPaymentInput): Promise<DirectSolanaPaymentReview> {
  const payer = canonicalAddress(input.payer, 'payer address')
  const merchant = canonicalAddress(input.merchant, 'merchant address')
  const treasury = canonicalAddress(PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, 'PDAO fee address')
  const blockhash = canonicalAddress(input.blockhash, 'recent blockhash')
  if (payer.equals(treasury)) throw new Error('The PDAO fee wallet cannot be used as the paying wallet.')
  const { fee, total } = amounts(input.principal)
  const transaction = new Transaction({ feePayer: payer, recentBlockhash: String(blockhash.toBase58()) as Blockhash })
  let sourceTokenAccount: string | undefined
  let merchantTokenAccount: string | undefined
  let treasuryTokenAccount: string | undefined

  if (input.asset.kind === 'sol') {
    if (merchant.equals(treasury)) {
      transaction.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: merchant, lamports: total }))
    } else {
      if (!merchant.equals(payer)) transaction.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: merchant, lamports: input.principal }))
      transaction.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: treasury, lamports: fee }))
    }
  } else if (input.asset.kind === 'spl') {
    if (!Number.isInteger(input.asset.decimals) || input.asset.decimals < 0 || input.asset.decimals > 255) {
      throw new Error('The token has invalid decimal precision.')
    }
    const mint = canonicalAddress(input.asset.mint, 'token mint')
    const program = new PublicKey(input.asset.tokenProgram || SOLANA_SPL_TOKEN_PROGRAM)
    if (!program.equals(tokenProgram) && !program.equals(new PublicKey(TOKEN_2022_PROGRAM))) {
      throw new Error('This Solana token program is not supported.')
    }
    const [source, merchantAta, treasuryAta] = await Promise.all([
      ata(payer, mint, program), ata(merchant, mint, program), ata(treasury, mint, program),
    ])
    if (input.createMerchantAta === true || (merchantAta.equals(treasuryAta) && input.createTreasuryAta === true)) {
      transaction.add(createAta(payer, merchant, mint, merchantAta, program))
    }
    if (input.createTreasuryAta === true && !merchantAta.equals(treasuryAta)) {
      transaction.add(createAta(payer, treasury, mint, treasuryAta, program))
    }
    if (merchantAta.equals(treasuryAta)) {
      transaction.add(transferChecked(source, mint, merchantAta, payer, total, input.asset.decimals, program))
    } else {
      if (!source.equals(merchantAta)) transaction.add(transferChecked(source, mint, merchantAta, payer, input.principal, input.asset.decimals, program))
      transaction.add(transferChecked(source, mint, treasuryAta, payer, fee, input.asset.decimals, program))
    }
    merchantTokenAccount = merchantAta.toBase58()
    treasuryTokenAccount = treasuryAta.toBase58()
    sourceTokenAccount = source.toBase58()
  } else {
    throw new Error('This Solana payment asset is not supported.')
  }

  const messageBase64 = base64(transaction.compileMessage().serialize())
  return Object.freeze({
    payer: payer.toBase58(), merchant: merchant.toBase58(), treasury: treasury.toBase58(),
    principal: input.principal, fee, total, blockhash: blockhash.toBase58(), asset: input.asset,
    ...(sourceTokenAccount ? { sourceTokenAccount } : {}),
    ...(merchantTokenAccount ? { merchantTokenAccount } : {}), ...(treasuryTokenAccount ? { treasuryTokenAccount } : {}),
    transaction, messageBase64,
  })
}

/** Verify a wallet returned a valid payer signature over the exact reviewed atomic transfer. */
export async function verifyDirectSolanaPaymentSignature(review: DirectSolanaPaymentReview, signedTransaction: Uint8Array): Promise<Uint8Array> {
  let signed: Transaction
  try { signed = Transaction.from(signedTransaction) }
  catch { throw new DirectSolanaPaymentIntegrityError('The wallet returned an invalid payment transaction. No payment was sent.') }
  const message = bytesFromBase64(review.messageBase64)
  if (signed.feePayer?.toBase58() !== review.payer || signed.recentBlockhash !== review.blockhash ||
      !sameBytes(signed.serializeMessage(), message)) {
    throw new DirectSolanaPaymentIntegrityError('The wallet changed the merchant payment or PDAO fee. No payment was sent.')
  }
  const payerSignature = signed.signatures.find(entry => entry.publicKey.toBase58() === review.payer)?.signature
  if (!payerSignature || !ed25519.verify(payerSignature, message, canonicalAddress(review.payer, 'payer address').toBytes(), { zip215: false })) {
    throw new DirectSolanaPaymentIntegrityError('The wallet returned an invalid payment approval. No payment was sent.')
  }
  try { return signed.serialize({ requireAllSignatures: true, verifySignatures: true }) }
  catch { throw new DirectSolanaPaymentIntegrityError('The wallet returned an invalid payment signature. No payment was sent.') }
}
