import {
  AddressLookupTableAccount, ComputeBudgetProgram, PACKET_DATA_SIZE, PublicKey, TransactionInstruction,
  TransactionMessage, VersionedTransaction, type Connection,
} from '@solana/web3.js'
import bs58 from 'bs58'
import { Buffer } from 'buffer'
import { jupiterSwapToken, SOL_MINT, type SwapSelection } from './jupiterOrder.ts'
import { createPdaoJupiterFeeAccountInstruction, PDAO_JUPITER_FEE_BPS, pdaoJupiterFeeAccount } from './jupiterPlatformFee.ts'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint.ts'

type JsonRecord = Record<string, unknown>
type LookupConnection = Pick<Connection, 'getAddressLookupTable' | 'simulateTransaction'>

const MAX_COMPUTE_UNITS = 1_400_000

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function canonicalPublicKey(value: unknown, label: string): PublicKey {
  if (typeof value !== 'string') throw new Error(`Jupiter returned an invalid ${label}.`)
  try {
    const key = new PublicKey(value)
    if (key.toBase58() !== value) throw Error()
    return key
  } catch {
    throw new Error(`Jupiter returned an invalid ${label}.`)
  }
}

function base64Bytes(value: unknown, label: string, maxBytes: number) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(maxBytes / 3) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    throw new Error(`Jupiter returned invalid ${label} data.`)
  let decoded: string
  try { decoded = atob(value) } catch { throw new Error(`Jupiter returned invalid ${label} data.`) }
  if (decoded.length > maxBytes || btoa(decoded) !== value) throw new Error(`Jupiter returned invalid ${label} data.`)
  return Uint8Array.from(decoded, character => character.charCodeAt(0))
}

function readInstruction(value: unknown, label: string) {
  const row = record(value)
  if (Object.keys(row).some(key => !['programId', 'accounts', 'data'].includes(key)) ||
      !Array.isArray(row.accounts) || row.accounts.length > 64)
    throw new Error(`Jupiter returned an invalid ${label} instruction.`)
  const programId = canonicalPublicKey(row.programId, `${label} program`)
  const keys = row.accounts.map((value, index) => {
    const account = record(value)
    if (Object.keys(account).some(key => !['pubkey', 'isSigner', 'isWritable'].includes(key)) ||
        typeof account.isSigner !== 'boolean' || typeof account.isWritable !== 'boolean')
      throw new Error(`Jupiter returned an invalid ${label} account at index ${index}.`)
    return { pubkey: canonicalPublicKey(account.pubkey, `${label} account`),
      isSigner: account.isSigner, isWritable: account.isWritable }
  })
  return new TransactionInstruction({ programId, keys, data: Buffer.from(base64Bytes(row.data, label, PACKET_DATA_SIZE)) })
}

function readInstructionList(value: unknown, label: string) {
  if (!Array.isArray(value) || value.length > 8) throw new Error(`Jupiter returned invalid ${label} instructions.`)
  return value.map((instruction, index) => readInstruction(instruction, `${label} ${index + 1}`))
}

function readBlockhash(value: unknown) {
  if (typeof value === 'string') return canonicalPublicKey(value, 'blockhash').toBase58()
  if (!Array.isArray(value) || value.length !== 32 || !value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
    throw new Error('Jupiter did not return a valid transaction blockhash.')
  return bs58.encode(Uint8Array.from(value as number[]))
}

async function readLookupTables(value: unknown, connection: LookupConnection) {
  const entries = Object.entries(record(value))
  if (entries.length > 16) throw new Error('Jupiter returned too many address lookup tables.')
  return Promise.all(entries.map(async ([address, rows]) => {
    const key = canonicalPublicKey(address, 'address lookup table')
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 256)
      throw new Error('Jupiter returned an invalid address lookup table.')
    const addresses = rows.map((row, index) => canonicalPublicKey(row, `lookup table address ${index + 1}`))
    const { value: table } = await connection.getAddressLookupTable(key, { commitment: 'confirmed' })
    if (!table || !table.key.equals(key) || !table.isActive() || table.state.addresses.length < addresses.length ||
        addresses.some((entry, index) => !entry.equals(table.state.addresses[index])))
      throw new Error('Jupiter returned lookup table data that differs from the active Solana table.')
    return new AddressLookupTableAccount({
      key,
      state: { ...table.state, addresses },
    })
  }))
}

function units(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 0xffffffffffffffffn)
    throw new Error(`Jupiter returned an invalid ${label}.`)
  return BigInt(value)
}

/** Converts Jupiter Build instructions into the locally reviewed wallet transaction. */
export async function buildJupiterSwapTransaction(body: unknown, selection: SwapSelection, connection: LookupConnection, platformFeeBps = PDAO_JUPITER_FEE_BPS) {
  const row = record(body)
  const metadata = record(row.blockhashWithMetadata)
  const { payer, inputMint, outputMint, inputAmount, slippageBps } = selection
  if (row.inputMint !== inputMint || row.outputMint !== outputMint || row.swapMode !== 'ExactIn' ||
      row.slippageBps !== slippageBps || inputAmount <= 0n || units(row.inAmount, 'input amount') !== inputAmount ||
      units(row.outAmount, 'estimated output') === 0n || units(row.otherAmountThreshold, 'minimum output') === 0n ||
      ![0, PDAO_JUPITER_FEE_BPS].includes(platformFeeBps) ||
      (row.feeBps !== undefined && row.feeBps !== platformFeeBps))
    throw new Error('Jupiter swap build does not match the selected wallet assets, amount, or slippage.')
  if (!Number.isSafeInteger(metadata.lastValidBlockHeight) || Number(metadata.lastValidBlockHeight) < 1)
    throw new Error('Jupiter did not return a valid block height for the transaction.')

  const feeProgram = outputMint === SOL_MINT ? CLASSIC_TOKEN_PROGRAM : jupiterSwapToken(selection, outputMint).program
  const feeAccount = platformFeeBps > 0 ? await pdaoJupiterFeeAccount(outputMint, feeProgram) : null
  const compute = readInstructionList(row.computeBudgetInstructions, 'compute budget')
  const setup = [...(feeAccount ? [createPdaoJupiterFeeAccountInstruction(payer, feeAccount)] : []),
    ...readInstructionList(row.setupInstructions, 'setup')]
  const other = readInstructionList(row.otherInstructions, 'other')
  const swap = readInstruction(row.swapInstruction, 'swap')
  const cleanup = row.cleanupInstruction == null ? [] : [readInstruction(row.cleanupInstruction, 'cleanup')]
  const tip = row.tipInstruction == null ? [] : [readInstruction(row.tipInstruction, 'tip')]
  let instructions = [...compute, ...setup, swap, ...cleanup, ...other, ...tip]
  if (instructions.length > 16) throw new Error('Jupiter swap build contains too many instructions.')

  const recentBlockhash = readBlockhash(metadata.blockhash) as unknown as NonNullable<ConstructorParameters<typeof TransactionMessage>[0]['recentBlockhash']>
  const lookupTables = await readLookupTables(row.addressesByLookupTableAddress, connection)
  const payerKey = canonicalPublicKey(payer, 'wallet payer')
  const computeBudgetProgram = ComputeBudgetProgram.programId
  const limits = compute.filter(ix => ix.programId.equals(computeBudgetProgram) && ix.data[0] === 2)
  if (limits.length > 1) throw new Error('Jupiter returned duplicate compute limits.')
  if (limits.length === 0) {
    if (instructions.length >= 16) throw new Error('Jupiter swap build contains too many instructions.')
    // Jupiter Build intentionally returns a compute-unit price but leaves the limit
    // to the integrator. Simulate at the runtime maximum, then set a tight, bounded
    // limit with 20% headroom before the wallet reviews or signs the transaction.
    const provisional = new VersionedTransaction(new TransactionMessage({
      payerKey,
      recentBlockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_COMPUTE_UNITS }), ...instructions],
    }).compileToV0Message(lookupTables))
    if (provisional.serialize().length > PACKET_DATA_SIZE)
      throw new Error('Jupiter transaction exceeds Solana packet size.')
    const simulation = await connection.simulateTransaction(provisional, {
      commitment: 'confirmed', sigVerify: false, innerInstructions: true,
    })
    if (simulation.value.err !== null)
      throw new Error('The swap could not pass a safe network simulation. Refresh the quote and try again.')
    const consumed = simulation.value.unitsConsumed
    const consumedUnits = typeof consumed === 'bigint' ? consumed :
      typeof consumed === 'number' && Number.isSafeInteger(consumed) ? BigInt(consumed) : 0n
    if (consumedUnits < 1n || consumedUnits > BigInt(MAX_COMPUTE_UNITS))
      throw new Error('The swap simulation did not return a valid compute estimate. Refresh the quote and try again.')
    const limit = Number((consumedUnits * 12n + 9n) / 10n > BigInt(MAX_COMPUTE_UNITS)
      ? BigInt(MAX_COMPUTE_UNITS) : (consumedUnits * 12n + 9n) / 10n)
    instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: limit }), ...instructions]
  }
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey,
    recentBlockhash,
    instructions,
  }).compileToV0Message(lookupTables))
  if (transaction.message.header.numRequiredSignatures !== 1 || transaction.serialize().length > PACKET_DATA_SIZE)
    throw new Error('Jupiter swap build is not a single-wallet Solana transaction.')

  return {
    ...row,
    transaction: btoa(String.fromCharCode(...transaction.serialize())),
    requestId: `jupiter-${crypto.randomUUID()}`,
    lastValidBlockHeight: metadata.lastValidBlockHeight,
    router: 'metis',
    gasless: false,
    taker: payer,
    signatureFeePayer: payer,
    prioritizationFeePayer: payer,
    rentFeePayer: payer,
    feeBps: platformFeeBps,
    feeMint: feeAccount?.mint ?? null,
    feeAccount: feeAccount?.address ?? null,
    platformFee: feeAccount ? { feeBps: platformFeeBps, feeMint: feeAccount.mint } : { feeBps: 0 },
    signatureFeeLamports: 5_000,
    prioritizationFeeLamports: 1_000_000,
  }
}
