import assert from 'node:assert/strict'
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'

const JUPITER = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const payer = (await Keypair.generate()).publicKey

function tx(instructions) {
  return new VersionedTransaction(new TransactionMessage({
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111',
    instructions,
  }).compileToV0Message())
}

function connection() {
  return {
    getAddressLookupTable: async () => ({ value: null }),
    simulateTransaction: async () => ({ value: { err: null } }),
  }
}

function route(...instructions) {
  return tx([...instructions, new TransactionInstruction({ programId: JUPITER, keys: [], data: new Uint8Array([1]) })])
}

const inspect = transaction => inspectJupiterSwap({
  connection: connection(), transaction, payer, inputMint: SOL, outputMint: USDC, inputAmount: 10_000n,
})

const valid = await inspect(route())
assert.match(valid.messageHash, /^[0-9a-f]{64}$/)
assert(valid.programs.includes(JUPITER.toBase58()))

await assert.rejects(inspect(tx([new TransactionInstruction({
  programId: (await Keypair.generate()).publicKey, keys: [], data: new Uint8Array([1]),
})])), /unapproved program/)

await assert.rejects(inspect(route(SystemProgram.transfer({
  fromPubkey: payer, toPubkey: (await Keypair.generate()).publicKey, lamports: 1n,
}))), /unexpected System Program/)

const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const wrappedMint = new PublicKey(SOL)
const [wrappedAta] = await PublicKey.findProgramAddress([payer.toBytes(), tokenProgram.toBytes(), wrappedMint.toBytes()], associatedProgram)
const wrap = amount => SystemProgram.transfer({ fromPubkey: payer, toPubkey: wrappedAta, lamports: amount })
await inspect(route(wrap(5_000n), wrap(5_000n)))
await assert.rejects(inspect(route(wrap(8_000n), wrap(8_000n))), /more SOL than the reviewed input amount/)

const usdc = new PublicKey(USDC)
const [ownedAta] = await PublicKey.findProgramAddress([payer.toBytes(), tokenProgram.toBytes(), usdc.toBytes()], associatedProgram)
const ataCreate = new TransactionInstruction({
  programId: associatedProgram,
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: ownedAta, isSigner: false, isWritable: true },
    { pubkey: payer, isSigner: false, isWritable: false },
    { pubkey: usdc, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: tokenProgram, isSigner: false, isWritable: false },
  ],
  data: new Uint8Array(),
})
await inspect(route(ataCreate))

const attacker = (await Keypair.generate()).publicKey
const [attackerAta] = await PublicKey.findProgramAddress([attacker.toBytes(), tokenProgram.toBytes(), usdc.toBytes()], associatedProgram)
const foreignAtaCreate = new TransactionInstruction({
  programId: associatedProgram,
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: attackerAta, isSigner: false, isWritable: true },
    { pubkey: attacker, isSigner: false, isWritable: false },
    { pubkey: usdc, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: tokenProgram, isSigner: false, isWritable: false },
  ],
  data: new Uint8Array(),
})
await assert.rejects(inspect(route(foreignAtaCreate)), /unexpected associated token account/)

console.log('Jupiter transaction inspection boundaries pass.')
