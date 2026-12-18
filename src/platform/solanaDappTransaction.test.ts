import { describe, expect, it, vi } from 'vitest'
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js'
import type { Blockhash } from '@solana/web3.js'
import { inspectSolanaDappTransaction, simulateSolanaDappTransaction, solanaDappLookupTableAddresses } from './solanaDappTransaction'

const testBlockhash = 'SysvarRent111111111111111111111111111111111' as unknown as Blockhash

function encode(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

describe('external Solana transaction review', () => {
  it('requires a successful network simulation and rejects failed or unavailable simulations', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 25_000 }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const response = (err: unknown) => ({
      context: { slot: 10 }, value: { err, logs: [], accounts: null, unitsConsumed: 500, returnData: null },
    }) as unknown as Awaited<ReturnType<Connection['simulateTransaction']>>
    const simulateTransaction = vi.fn(async () => response(null))

    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction })).resolves.toBeUndefined()
    expect(simulateTransaction).toHaveBeenCalledOnce()
    const signedSimulation = vi.fn(async (..._args: unknown[]) => response(null))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction: signedSimulation }, {
      sigVerify: true, minContextSlot: 10,
    })).resolves.toBeUndefined()
    expect(signedSimulation.mock.calls[0][1]).toMatchObject({ sigVerify: true, minContextSlot: 10 })
    simulateTransaction.mockImplementationOnce(async () => response({ InstructionError: [0, 'InsufficientFunds'] }))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction }))
      .rejects.toThrow(/did not pass Solana network simulation/)
    simulateTransaction.mockRejectedValueOnce(new Error('RPC unavailable'))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction }))
      .rejects.toThrow(/did not request a signature/)
  })

  it('decodes a legacy native transfer and requires the selected wallet to sign', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 25_000 }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())

    expect(review).toMatchObject({ version: 'legacy', feePayer: payer.publicKey.toBase58(), requiredSigners: [payer.publicKey.toBase58()] })
    expect(review.instructions[0]).toMatchObject({
      programName: 'System Program', summary: `Transfer 0.000025 SOL · Recipient: ${destination.toBase58()}`, requiresAttention: false,
      accounts: [payer.publicKey.toBase58(), destination.toBase58()],
    })
    const other = await Keypair.generate()
    expect(() => inspectSolanaDappTransaction(encode(wire), other.publicKey.toBase58())).toThrow('not a required signer')
  })

  it('decodes v0 transactions and marks unrecognized program instructions for user attention', async () => {
    const payer = await Keypair.generate()
    const unknownProgram = (await Keypair.generate()).publicKey
    const instruction = new TransactionInstruction({
      programId: unknownProgram,
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    })
    const message = new TransactionMessage({
      payerKey: payer.publicKey, recentBlockhash: testBlockhash, instructions: [instruction],
    }).compileToV0Message()
    const wire = new VersionedTransaction(message).serialize()
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())

    expect(review.version).toBe(0)
    expect(review.instructions[0]).toMatchObject({
      programId: unknownProgram.toBase58(), programName: 'Program',
      summary: 'Unrecognized program · inspect this instruction before signing', requiresAttention: true,
    })
  })

  it('resolves v0 account keys from every referenced lookup table before review', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const table = new AddressLookupTableAccount({
      key: new PublicKey(new Uint8Array(32).fill(35)),
      state: {
        deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1n, lastExtendedSlotStartIndex: 0,
        authority: undefined, addresses: [destination],
      },
    })
    const instruction = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 7_500 })
    const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: testBlockhash, instructions: [instruction] })
      .compileToV0Message([table])
    const wire = new VersionedTransaction(message).serialize()
    const encoded = encode(wire)

    expect(solanaDappLookupTableAddresses(encoded)).toEqual([table.key.toBase58()])
    expect(() => inspectSolanaDappTransaction(encoded, payer.publicKey.toBase58())).toThrow('load every referenced address table')
    const review = inspectSolanaDappTransaction(encoded, payer.publicKey.toBase58(), [table])
    expect(review.lookupTableAddresses).toEqual([table.key.toBase58()])
    expect(review.instructions[0]).toMatchObject({
      summary: `Transfer 0.0000075 SOL · Recipient: ${destination.toBase58()}`,
      accounts: [payer.publicKey.toBase58(), destination.toBase58()],
    })
  })

  it('rejects malformed, oversized, empty, and lookup-table transactions that cannot be reviewed', async () => {
    const payer = await Keypair.generate()
    expect(() => inspectSolanaDappTransaction('not-base64', payer.publicKey.toBase58())).toThrow('invalid Solana transaction')
    expect(() => inspectSolanaDappTransaction(encode(new Uint8Array(1233)), payer.publicKey.toBase58())).toThrow('invalid Solana transaction')
    const empty = await new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .serialize({ requireAllSignatures: false, verifySignatures: false })
    expect(() => inspectSolanaDappTransaction(encode(empty), payer.publicKey.toBase58())).toThrow('empty or oversized')
  })
})
