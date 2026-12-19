import { PublicKey, SystemInstruction, Transaction, type Blockhash } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import { describe, expect, it } from 'vitest'
import {
  buildDirectSolanaPayment, PDAO_SOLANA_DIRECT_PAYMENT_TREASURY,
  SOLANA_ASSOCIATED_TOKEN_PROGRAM, SOLANA_SPL_TOKEN_PROGRAM, verifyDirectSolanaPaymentSignature,
} from './directSolanaPayment'
import { TOKEN_2022_PROGRAM } from './swapMint'

const blockhash = 'SysvarRent111111111111111111111111111111111'
let keyIndex = 1
const key = () => new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(keyIndex++))).toBase58()
const u64le = (bytes: Uint8Array) => bytes.slice(1, 9).reduceRight((sum, value) => sum * 256n + BigInt(value), 0n)

describe('atomic public Solana merchant payments', () => {
  it('splits native SOL principal and rounded-up 10% fee into one transaction', async () => {
    const payer = new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(91)))
    const merchant = key()
    const review = await buildDirectSolanaPayment({ payer: payer.toBase58(), merchant, principal: 101n,
      blockhash, asset: { kind: 'sol' } })
    expect(review).toMatchObject({ payer: payer.toBase58(), merchant, treasury: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY,
      principal: 101n, fee: 11n, total: 112n })
    expect(review.transaction.instructions).toHaveLength(2)
    const merchantTransfer = SystemInstruction.decodeTransfer(review.transaction.instructions[0])
    const feeTransfer = SystemInstruction.decodeTransfer(review.transaction.instructions[1])
    expect([merchantTransfer.fromPubkey.toBase58(), merchantTransfer.toPubkey.toBase58(), merchantTransfer.lamports])
      .toEqual([review.payer, merchant, 101n])
    expect([feeTransfer.fromPubkey.toBase58(), feeTransfer.toPubkey.toBase58(), feeTransfer.lamports])
      .toEqual([review.payer, review.treasury, 11n])
  })

  it('allows the PDAO treasury to be the merchant and accounts for both amounts at that address', async () => {
    const payer = new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(94))).toBase58()
    const review = await buildDirectSolanaPayment({ payer, merchant: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY,
      principal: 100n, blockhash, asset: { kind: 'sol' } })
    expect(review).toMatchObject({ merchant: review.treasury, principal: 100n, fee: 10n, total: 110n })
    expect(review.transaction.instructions).toHaveLength(1)
    const payment = SystemInstruction.decodeTransfer(review.transaction.instructions[0]!)
    expect([payment.toPubkey.toBase58(), payment.lamports]).toEqual([review.merchant, 110n])
  })

  it('builds idempotent ATA setup followed by two checked SPL transfers', async () => {
    const payer = new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(92)))
    const merchant = key()
    const mint = key()
    const review = await buildDirectSolanaPayment({ payer: payer.toBase58(), merchant, principal: 100_000_001n,
      blockhash, asset: { kind: 'spl', mint, decimals: 6 }, createMerchantAta: true, createTreasuryAta: true })
    expect(review.fee).toBe(10_000_001n)
    expect(review.total).toBe(110_000_002n)
    expect(review.transaction.instructions).toHaveLength(4)
    const [merchantAta, treasuryAta, principal, fee] = review.transaction.instructions
    expect(merchantAta.programId.toBase58()).toBe(SOLANA_ASSOCIATED_TOKEN_PROGRAM)
    expect(treasuryAta.programId.toBase58()).toBe(SOLANA_ASSOCIATED_TOKEN_PROGRAM)
    expect([...merchantAta.data]).toEqual([1])
    expect([...treasuryAta.data]).toEqual([1])
    for (const [instruction, amount, recipient] of [[principal, 100_000_001n, review.merchantTokenAccount], [fee, 10_000_001n, review.treasuryTokenAccount]] as const) {
      expect(instruction.programId.toBase58()).toBe(SOLANA_SPL_TOKEN_PROGRAM)
      expect(instruction.data[0]).toBe(12)
      expect(u64le(instruction.data)).toBe(amount)
      expect(instruction.data[9]).toBe(6)
      expect(instruction.keys[1].pubkey.toBase58()).toBe(mint)
      expect(instruction.keys[2].pubkey.toBase58()).toBe(recipient)
      expect(instruction.keys[3].pubkey.toBase58()).toBe(review.payer)
      expect(instruction.keys[3].isSigner).toBe(true)
    }
  })

  it('creates only one token account when PDAO is both merchant and fee recipient', async () => {
    const payer = new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(95))).toBase58()
    const mint = key()
    const review = await buildDirectSolanaPayment({ payer, merchant: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY,
      principal: 100_000_000n, blockhash, asset: { kind: 'spl', mint, decimals: 6 },
      createMerchantAta: true, createTreasuryAta: true })
    expect(review.merchantTokenAccount).toBe(review.treasuryTokenAccount)
    expect(review.transaction.instructions).toHaveLength(2)
    expect(review.transaction.instructions[0]?.programId.toBase58()).toBe(SOLANA_ASSOCIATED_TOKEN_PROGRAM)
    const payment = review.transaction.instructions[1]!
    expect([u64le(payment.data), payment.keys[2]?.pubkey.toBase58()]).toEqual([110_000_000n, review.merchantTokenAccount])
  })

  it('builds PDAO Token-2022 transfers against Token-2022 associated accounts', async () => {
    const payer = key(), merchant = key(), mint = '9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump'
    const review = await buildDirectSolanaPayment({ payer, merchant, principal: 1_000_000n, blockhash,
      asset: { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM }, createMerchantAta: true, createTreasuryAta: true })
    const program = new PublicKey(TOKEN_2022_PROGRAM), mintKey = new PublicKey(mint)
    const [sourceAta] = await PublicKey.findProgramAddress(
      [new PublicKey(payer).toBytes(), program.toBytes(), mintKey.toBytes()], new PublicKey(SOLANA_ASSOCIATED_TOKEN_PROGRAM),
    )
    expect(review.sourceTokenAccount).toBe(sourceAta.toBase58())
    expect(review.transaction.instructions.map(instruction => instruction.programId.toBase58()))
      .toEqual([SOLANA_ASSOCIATED_TOKEN_PROGRAM, SOLANA_ASSOCIATED_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_2022_PROGRAM])
    expect(review.transaction.instructions.slice(0, 2).every(instruction => instruction.keys[5]?.pubkey.equals(program))).toBe(true)
  })

  it('does not add ATA creation instructions when the recipients already have accounts', async () => {
    const review = await buildDirectSolanaPayment({ payer: key(), merchant: key(), principal: 10n, blockhash,
      asset: { kind: 'spl', mint: key(), decimals: 9 } })
    expect(review.transaction.instructions).toHaveLength(2)
    expect(review.transaction.instructions.every(instruction => instruction.programId.toBase58() === SOLANA_SPL_TOKEN_PROGRAM)).toBe(true)
  })

  it.each([[1n, 1n], [10n, 1n], [11n, 2n], [99n, 10n]] as const)(
    'rounds the 10%% fee upward for %s base units', async (principal, fee) => {
      const review = await buildDirectSolanaPayment({ payer: key(), merchant: key(), principal, blockhash, asset: { kind: 'sol' } })
      expect(review.fee).toBe(fee)
      expect(review.total).toBe(principal + fee)
    },
  )

  it('rejects zero, negative, overflow, invalid keys, and the treasury as payer', async () => {
    const payer = key()
    const merchant = key()
    const base = { payer, merchant, principal: 100n, blockhash, asset: { kind: 'sol' } as const }
    for (const principal of [0n, -1n, (1n << 64n) - 1n]) {
      await expect(buildDirectSolanaPayment({ ...base, principal })).rejects.toThrow()
    }
    await expect(buildDirectSolanaPayment({ ...base, payer: 'bad-address' })).rejects.toThrow('payer address')
    await expect(buildDirectSolanaPayment({ ...base, blockhash: 'bad-blockhash' })).rejects.toThrow('recent blockhash')
    const selfPayment = await buildDirectSolanaPayment({ ...base, merchant: payer })
    expect(selfPayment.transaction.instructions).toHaveLength(1)
    const selfPaymentFee = SystemInstruction.decodeTransfer(selfPayment.transaction.instructions[0]!)
    expect([selfPaymentFee.toPubkey.toBase58(), selfPaymentFee.lamports]).toEqual([selfPayment.treasury, selfPayment.fee])
    const pdaoMerchant = await buildDirectSolanaPayment({ ...base, merchant: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY })
    expect(pdaoMerchant.merchant).toBe(PDAO_SOLANA_DIRECT_PAYMENT_TREASURY)
    await expect(buildDirectSolanaPayment({ ...base, payer: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY })).rejects.toThrow('fee wallet cannot be used as the paying wallet')
  })

  it('charges only the fee when a token payment is addressed to the paying wallet', async () => {
    const payer = key(), mint = key()
    const review = await buildDirectSolanaPayment({ payer, merchant: payer, principal: 100n, blockhash,
      asset: { kind: 'spl', mint, decimals: 6 } })
    expect(review.transaction.instructions).toHaveLength(1)
    const fee = review.transaction.instructions[0]!
    expect(fee.programId.toBase58()).toBe(SOLANA_SPL_TOKEN_PROGRAM)
    expect(u64le(fee.data)).toBe(review.fee)
  })

  it('accepts the exact payer signature and rejects a wallet-altered message', async () => {
    const seed = new Uint8Array(32).fill(93)
    const payer = new PublicKey(ed25519.getPublicKey(seed))
    const review = await buildDirectSolanaPayment({ payer: payer.toBase58(), merchant: key(), principal: 1_000n,
      blockhash, asset: { kind: 'sol' } })
    review.transaction.signatures = [{ publicKey: payer, signature: Buffer.from(ed25519.sign(review.transaction.serializeMessage(), seed)) }]
    const signed = await review.transaction.serialize({ requireAllSignatures: true, verifySignatures: true })
    expect(await verifyDirectSolanaPaymentSignature(review, signed)).toEqual(signed)

    const modified = Transaction.from(signed)
    modified.instructions[0].data[4] = 0xd0
    modified.instructions[0].data[5] = 0x07
    const changedWire = await modified.serialize({ requireAllSignatures: false, verifySignatures: false })
    await expect(verifyDirectSolanaPaymentSignature(review, changedWire)).rejects.toThrow('changed the merchant payment')
  })

  it('uses the single reviewed blockhash and fee payer for the complete atomic transaction', async () => {
    const payer = key()
    const review = await buildDirectSolanaPayment({ payer, merchant: key(), principal: 50n, blockhash, asset: { kind: 'sol' } })
    expect(review.transaction.recentBlockhash).toBe(blockhash)
    expect(review.transaction.feePayer?.toBase58()).toBe(payer)
    expect(review.transaction.instructions).toHaveLength(2)
    expect(blockhash as Blockhash).toBeTruthy()
  })
})
