import { describe, expect, it, vi } from 'vitest'
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { inspectJupiterSwap } from './solanaTransactionSecurity'

const JUPITER = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
const SOL = 'So11111111111111111111111111111111111111112'
function tx(payer: PublicKey, instructions: TransactionInstruction[]) {
  return new VersionedTransaction(new TransactionMessage({
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111',
    instructions,
  }).compileToV0Message())
}
function connection() {
  return {
    getAddressLookupTable: vi.fn(),
    simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null } }),
  } as never
}

describe('remote Jupiter transaction boundary', () => {
  it('accepts an inspected, simulated Jupiter transaction with one wallet signer', async () => {
    const payer = Keypair.generate().publicKey
    const transaction = tx(payer, [new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] })])
    const result = await inspectJupiterSwap({ connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 10_000n })
    expect(result.programs).toContain(JUPITER.toBase58())
    expect(result.messageHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects transaction substitution with an unapproved program', async () => {
    const payer = Keypair.generate().publicKey
    const malicious = Keypair.generate().publicKey
    const transaction = tx(payer, [new TransactionInstruction({ programId: malicious, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] })])
    await expect(inspectJupiterSwap({ connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 10_000n }))
      .rejects.toThrow('unapproved program')
  })

  it('rejects draining SOL transfers even when a Jupiter instruction is appended', async () => {
    const payer = Keypair.generate().publicKey
    const attacker = Keypair.generate().publicKey
    const transaction = tx(payer, [
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: attacker, lamports: 50_000 }),
      new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] }),
    ])
    await expect(inspectJupiterSwap({ connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 10_000n }))
      .rejects.toThrow('unexpected SOL transfer')
  })
  it('rejects token transfers placed beside an otherwise valid Jupiter instruction', async () => {
    const payer = Keypair.generate().publicKey
    const attacker = Keypair.generate().publicKey
    const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
    const transaction = tx(payer, [
      new TransactionInstruction({
        programId: token,
        keys: [
          { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
          { pubkey: attacker, isSigner: false, isWritable: true },
          { pubkey: payer, isSigner: true, isWritable: false },
        ],
        data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) as TransactionInstruction['data'],
      }),
      new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] }),
    ])
    await expect(inspectJupiterSwap({
      connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 1000000n,
    })).rejects.toThrow('direct token transfer')
  })

  it('rejects small unexpected native SOL transfers, even below maximum swap input', async () => {
    const payer = Keypair.generate().publicKey
    const attacker = Keypair.generate().publicKey
    const transaction = tx(payer, [
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: attacker, lamports: 500 }),
      new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] }),
    ])
    await expect(inspectJupiterSwap({
      connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 1000000n,
    })).rejects.toThrow('unexpected SOL transfer')
  })

  it('preserves valid SOL wrapping to the payer-owned wrapped-SOL token account', async () => {
    const payer = Keypair.generate().publicKey
    const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
    const associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
    const wrapped = new PublicKey(SOL)
    const [ata] = PublicKey.findProgramAddressSync([payer.toBytes(), token.toBytes(), wrapped.toBytes()], associated)
    const transaction = tx(payer, [
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: ata, lamports: 500 }),
      new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) as TransactionInstruction['data'] }),
    ])
    const reviewed = await inspectJupiterSwap({
      connection: connection(), transaction, payer, inputMint: SOL, inputAmount: 1000000n,
    })
    expect(reviewed.programs).toContain(JUPITER.toBase58())
  })

})
