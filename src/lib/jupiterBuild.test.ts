import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { describe, expect, it, vi } from 'vitest'
import { Buffer } from 'buffer'
import { buildJupiterSwapTransaction } from './jupiterBuild'
import { SOL_MINT, USDC_MINT, type SwapSelection } from './jupiterOrder'
import { ASSOCIATED_TOKEN_PROGRAM, PDAO_JUPITER_FEE_BPS, pdaoJupiterFeeAccount } from './jupiterPlatformFee'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint'

const payer = new PublicKey(new Uint8Array(32).fill(17))
const blockhashBytes = Array.from({ length: 32 }, (_, index) => index + 1)
const selection: SwapSelection = {
  payer: payer.toBase58(), inputMint: SOL_MINT, outputMint: USDC_MINT,
  inputAmount: 10_000n, slippageBps: 50,
}
const instruction = (programId = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', accounts = [{ pubkey: payer.toBase58(), isSigner: true, isWritable: true }]) => ({
  programId, accounts, data: btoa('\x01'),
})
const program = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58()
const apiInstruction = (ix: TransactionInstruction) => ({
  programId: ix.programId.toBase58(),
  accounts: ix.keys.map(({ pubkey, isSigner, isWritable }) => ({ pubkey: pubkey.toBase58(), isSigner, isWritable })),
  data: btoa(String.fromCharCode(...ix.data)),
})
const readU32 = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1, true)
const readU64 = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true)
function mockConnection(overrides: Record<string, unknown> = {}) {
  return {
    getAddressLookupTable: vi.fn(),
    simulateTransaction: vi.fn(async () => ({ value: { err: null, unitsConsumed: 100_000 } })),
    ...overrides,
  } as unknown as Parameters<typeof buildJupiterSwapTransaction>[2]
}
function build(overrides: Record<string, unknown> = {}) {
  return {
    inputMint: selection.inputMint, outputMint: selection.outputMint, inAmount: '10000',
    outAmount: '20000', otherAmountThreshold: '19900', swapMode: 'ExactIn', slippageBps: 50,
    routePlan: [{ swapInfo: { inputMint: selection.inputMint, outputMint: selection.outputMint, label: 'Fixture DEX' } }],
    computeBudgetInstructions: [], setupInstructions: [], otherInstructions: [],
    swapInstruction: instruction(), cleanupInstruction: null, tipInstruction: null,
    addressesByLookupTableAddress: {},
    blockhashWithMetadata: { blockhash: blockhashBytes, lastValidBlockHeight: 1000, fetchedAt: '2026-12-10T00:00:00Z' },
    ...overrides,
  }
}

describe('Jupiter Solana swap build', () => {
  it('assembles provider instructions into a wallet-paid v0 transaction with exact lifetime metadata', async () => {
    const ordered = build({
      computeBudgetInstructions: [apiInstruction(ComputeBudgetProgram.setComputeUnitLimit({ units: 240_000 })), instruction(program(41))],
      setupInstructions: [instruction(program(42))],
      cleanupInstruction: instruction(program(43)),
      otherInstructions: [instruction(program(44))],
      tipInstruction: instruction(program(45)),
    })
    const result = await buildJupiterSwapTransaction(ordered, selection, {
      getAddressLookupTable: vi.fn(),
      simulateTransaction: vi.fn(),
    })
    const transaction = VersionedTransaction.deserialize(Buffer.from(result.transaction, 'base64'))
    expect(transaction.version).toBe(0)
    expect(transaction.message.staticAccountKeys[0]?.toBase58()).toBe(selection.payer)
    expect(transaction.message.recentBlockhash).toBe(new PublicKey(blockhashBytes).toBase58())
    expect(transaction.message.header.numRequiredSignatures).toBe(1)
    expect(transaction.message.compiledInstructions.map(({ programIdIndex }) =>
      transaction.message.staticAccountKeys[programIdIndex]?.toBase58())).toEqual([
      ComputeBudgetProgram.programId.toBase58(), program(41), ASSOCIATED_TOKEN_PROGRAM, program(42), 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
      program(43), program(44), program(45),
    ])
    expect(result).toMatchObject({
      router: 'metis', gasless: false, taker: selection.payer,
      lastValidBlockHeight: 1000, feeBps: PDAO_JUPITER_FEE_BPS, feeMint: USDC_MINT,
      feeAccount: expect.any(String),
      platformFee: { feeBps: PDAO_JUPITER_FEE_BPS, feeMint: USDC_MINT }, signatureFeeLamports: 5000,
      prioritizationFeeLamports: 1_000_000,
    })
  })

  it('simulates Jupiter pricing at the runtime ceiling and adds a measured 20% compute limit', async () => {
    const simulateTransaction = vi.fn(async (transaction: VersionedTransaction) => {
      const instructions = TransactionMessage.decompile(transaction.message).instructions
      const temporaryLimit = instructions.find(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2)
      expect(temporaryLimit && readU32(temporaryLimit.data)).toBe(1_400_000)
      return { value: { err: null, unitsConsumed: 123_456 } }
    })
    const result = await buildJupiterSwapTransaction(build({
      computeBudgetInstructions: [apiInstruction(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 7_500 }))],
    }), selection, mockConnection({ simulateTransaction }))
    const transaction = VersionedTransaction.deserialize(Buffer.from(result.transaction, 'base64'))
    const instructions = TransactionMessage.decompile(transaction.message).instructions
    const limit = instructions.find(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2)
    const price = instructions.find(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3)
    expect(simulateTransaction).toHaveBeenCalledOnce()
    expect(limit && readU32(limit.data)).toBe(148_148)
    expect(price && readU64(price.data)).toBe(7_500n)
  })

  it('adds an idempotent PDAO output-token fee account before the routed swap', async () => {
    const result = await buildJupiterSwapTransaction(build(), selection, mockConnection())
    const transaction = VersionedTransaction.deserialize(Buffer.from(result.transaction, 'base64'))
    const setup = TransactionMessage.decompile(transaction.message).instructions.find(ix => ix.programId.toBase58() === ASSOCIATED_TOKEN_PROGRAM)
    const fee = await pdaoJupiterFeeAccount(USDC_MINT, CLASSIC_TOKEN_PROGRAM)
    expect(setup?.data).toEqual(Uint8Array.of(1))
    expect(setup?.keys.map(entry => entry.pubkey.toBase58())).toEqual([
      selection.payer, fee.address, fee.owner, fee.mint, '11111111111111111111111111111111', CLASSIC_TOKEN_PROGRAM,
    ])
    expect(setup?.keys.map(entry => [entry.isSigner, entry.isWritable])).toEqual([
      [true, true], [false, true], [false, false], [false, false], [false, false], [false, false],
    ])
  })

  it('stops the build when the preliminary compute simulation fails', async () => {
    const simulateTransaction = vi.fn(async () => ({ value: { err: { InstructionError: [0, 'ComputationalBudgetExceeded'] }, unitsConsumed: 0 } }))
    await expect(buildJupiterSwapTransaction(build(), selection, mockConnection({ simulateTransaction })))
      .rejects.toThrow(/safe network simulation/)
  })

  it('verifies returned lookup table addresses against the active on-chain table', async () => {
    const key = new PublicKey(new Uint8Array(32).fill(35))
    const addresses = Array.from({ length: 12 }, (_, index) => new PublicKey(new Uint8Array(32).fill(index + 45)))
    const table = new AddressLookupTableAccount({
      key,
      state: {
        deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1n, lastExtendedSlotStartIndex: 0,
        authority: undefined, addresses,
      },
    })
    const getAddressLookupTable = vi.fn(async () => ({ context: { slot: 1n }, value: table }))
    const result = await buildJupiterSwapTransaction(build({
      addressesByLookupTableAddress: { [key.toBase58()]: addresses.slice(0, 10).map(address => address.toBase58()) },
      swapInstruction: instruction(undefined, [
        { pubkey: payer.toBase58(), isSigner: true, isWritable: true },
        ...addresses.slice(0, 10).map(address => ({ pubkey: address.toBase58(), isSigner: false, isWritable: true })),
      ]),
    }), selection, mockConnection({ getAddressLookupTable }))
    const transaction = VersionedTransaction.deserialize(Buffer.from(result.transaction, 'base64'))
    expect(getAddressLookupTable).toHaveBeenCalledWith(key, { commitment: 'confirmed' })
    expect(transaction.message.version).toBe(0)
    if (transaction.message.version !== 0) throw new Error('Expected a v0 transaction.')
    expect(transaction.message.addressTableLookups).toHaveLength(1)
  })

  it.each([
    ['different amount', { inAmount: '10001' }],
    ['different pair', { outputMint: SOL_MINT }],
    ['bad block height', { blockhashWithMetadata: { blockhash: blockhashBytes, lastValidBlockHeight: 0 } }],
    ['invalid instruction data', { swapInstruction: { ...instruction(), data: 'not-base64' } }],
  ])('rejects a build with %s before it can be reviewed', async (_label, override) => {
    await expect(buildJupiterSwapTransaction(build(override), selection, mockConnection())).rejects.toThrow()
  })

  it('rejects lookup table data that is not an on-chain prefix', async () => {
    const key = new PublicKey(new Uint8Array(32).fill(37))
    const actualAddress = new PublicKey(new Uint8Array(32).fill(38))
    const foreignAddress = new PublicKey(new Uint8Array(32).fill(39))
    const table = new AddressLookupTableAccount({
      key,
      state: {
        deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1n, lastExtendedSlotStartIndex: 0,
        authority: undefined, addresses: [actualAddress],
      },
    })
    await expect(buildJupiterSwapTransaction(build({
      addressesByLookupTableAddress: { [key.toBase58()]: [foreignAddress.toBase58()] },
    }), selection, mockConnection({ getAddressLookupTable: vi.fn(async () => ({ context: { slot: 1n }, value: table })) })))
      .rejects.toThrow(/differs from the active Solana table/)
  })
})
