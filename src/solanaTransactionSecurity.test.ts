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
})
