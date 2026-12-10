import {
  AddressLookupTableAccount, PACKET_DATA_SIZE, PublicKey, TransactionInstruction,
  TransactionMessage, VersionedTransaction, type Connection,
} from '@solana/web3.js'
import bs58 from 'bs58'
import { Buffer } from 'buffer'
import type { SwapSelection } from './jupiterOrder.ts'

type JsonRecord = Record<string, unknown>
type LookupConnection = Pick<Connection, 'getAddressLookupTable'>

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function canonicalPublicKey(value: unknown, label: string): PublicKey {
  if (typeof value !== 'string') throw new Error(`Alchemy returned an invalid ${label}.`)
  try {
    const key = new PublicKey(value)
    if (key.toBase58() !== value) throw Error()
    return key
  } catch {
    throw new Error(`Alchemy returned an invalid ${label}.`)
  }
}

function base64Bytes(value: unknown, label: string, maxBytes: number) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(maxBytes / 3) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    throw new Error(`Alchemy returned invalid ${label} data.`)
  let decoded: string
  try { decoded = atob(value) } catch { throw new Error(`Alchemy returned invalid ${label} data.`) }
  if (decoded.length > maxBytes || btoa(decoded) !== value) throw new Error(`Alchemy returned invalid ${label} data.`)
  return Uint8Array.from(decoded, character => character.charCodeAt(0))
}

function readInstruction(value: unknown, label: string) {
  const row = record(value)
  if (Object.keys(row).some(key => !['programId', 'accounts', 'data'].includes(key)) ||
      !Array.isArray(row.accounts) || row.accounts.length > 64)
    throw new Error(`Alchemy returned an invalid ${label} instruction.`)
  const programId = canonicalPublicKey(row.programId, `${label} program`)
  const keys = row.accounts.map((value, index) => {
    const account = record(value)
    if (Object.keys(account).some(key => !['pubkey', 'isSigner', 'isWritable'].includes(key)) ||
        typeof account.isSigner !== 'boolean' || typeof account.isWritable !== 'boolean')
      throw new Error(`Alchemy returned an invalid ${label} account at index ${index}.`)
    return { pubkey: canonicalPublicKey(account.pubkey, `${label} account`),
      isSigner: account.isSigner, isWritable: account.isWritable }
  })
  return new TransactionInstruction({ programId, keys, data: Buffer.from(base64Bytes(row.data, label, PACKET_DATA_SIZE)) })
}

function readInstructionList(value: unknown, label: string) {
  if (!Array.isArray(value) || value.length > 8) throw new Error(`Alchemy returned invalid ${label} instructions.`)
  return value.map((instruction, index) => readInstruction(instruction, `${label} ${index + 1}`))
}

function readBlockhash(value: unknown) {
  if (typeof value === 'string') return canonicalPublicKey(value, 'blockhash').toBase58()
  if (!Array.isArray(value) || value.length !== 32 || !value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
    throw new Error('Alchemy did not return a valid transaction blockhash.')
  return bs58.encode(Uint8Array.from(value as number[]))
}

async function readLookupTables(value: unknown, connection: LookupConnection) {
  const entries = Object.entries(record(value))
  if (entries.length > 16) throw new Error('Alchemy returned too many address lookup tables.')
  return Promise.all(entries.map(async ([address, rows]) => {
    const key = canonicalPublicKey(address, 'address lookup table')
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 256)
      throw new Error('Alchemy returned an invalid address lookup table.')
    const addresses = rows.map((row, index) => canonicalPublicKey(row, `lookup table address ${index + 1}`))
    const { value: table } = await connection.getAddressLookupTable(key, { commitment: 'confirmed' })
    if (!table || !table.key.equals(key) || !table.isActive() || table.state.addresses.length < addresses.length ||
        addresses.some((entry, index) => !entry.equals(table.state.addresses[index])))
      throw new Error('Alchemy returned lookup table data that differs from the active Solana table.')
    return new AddressLookupTableAccount({
      key,
      state: { ...table.state, addresses },
    })
  }))
}

function units(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 0xffffffffffffffffn)
    throw new Error(`Alchemy returned an invalid ${label}.`)
  return BigInt(value)
}

/** Converts Alchemy Trader API instructions into the locally reviewed wallet transaction. */
export async function buildAlchemySwapTransaction(body: unknown, selection: SwapSelection, connection: LookupConnection) {
  const row = record(body)
  const metadata = record(row.blockhashWithMetadata)
  const { payer, inputMint, outputMint, inputAmount, slippageBps } = selection
  if (row.inputMint !== inputMint || row.outputMint !== outputMint || row.swapMode !== 'ExactIn' ||
      row.slippageBps !== slippageBps || inputAmount <= 0n || units(row.inAmount, 'input amount') !== inputAmount ||
      units(row.outAmount, 'estimated output') === 0n || units(row.otherAmountThreshold, 'minimum output') === 0n)
    throw new Error('Alchemy swap build does not match the selected wallet assets, amount, or slippage.')
  if (!Number.isSafeInteger(metadata.lastValidBlockHeight) || Number(metadata.lastValidBlockHeight) < 1)
    throw new Error('Alchemy did not return a valid block height for the transaction.')

  const compute = readInstructionList(row.computeBudgetInstructions, 'compute budget')
  const setup = readInstructionList(row.setupInstructions, 'setup')
  const other = readInstructionList(row.otherInstructions, 'other')
  const swap = readInstruction(row.swapInstruction, 'swap')
  const cleanup = row.cleanupInstruction == null ? [] : [readInstruction(row.cleanupInstruction, 'cleanup')]
  const tip = row.tipInstruction == null ? [] : [readInstruction(row.tipInstruction, 'tip')]
  const instructions = [...compute, ...setup, swap, ...cleanup, ...other, ...tip]
  if (instructions.length > 16) throw new Error('Alchemy swap build contains too many instructions.')

  const recentBlockhash = readBlockhash(metadata.blockhash) as unknown as NonNullable<ConstructorParameters<typeof TransactionMessage>[0]['recentBlockhash']>
  const lookupTables = await readLookupTables(row.addressesByLookupTableAddress, connection)
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: canonicalPublicKey(payer, 'wallet payer'),
    recentBlockhash,
    instructions,
  }).compileToV0Message(lookupTables))
  if (transaction.message.header.numRequiredSignatures !== 1 || transaction.serialize().length > PACKET_DATA_SIZE)
    throw new Error('Alchemy swap build is not a single-wallet Solana transaction.')

  return {
    ...row,
    transaction: btoa(String.fromCharCode(...transaction.serialize())),
    requestId: `alchemy-${metadata.lastValidBlockHeight}`,
    lastValidBlockHeight: metadata.lastValidBlockHeight,
    router: 'metis',
    gasless: false,
    taker: payer,
    signatureFeePayer: payer,
    prioritizationFeePayer: payer,
    rentFeePayer: payer,
    feeBps: 0,
    feeMint: null,
    platformFee: { feeBps: 0 },
    signatureFeeLamports: 5_000,
    prioritizationFeeLamports: 1_000_000,
  }
}
