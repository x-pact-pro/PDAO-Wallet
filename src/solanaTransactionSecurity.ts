import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'

const SPL_TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ASSOCIATED_TOKEN = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const SOL_WRAPPED = new PublicKey('So11111111111111111111111111111111111111112')
const JUPITER_V6 = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const ALLOWED_PROGRAMS = new Set([
  '11111111111111111111111111111111',
  'ComputeBudget111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  JUPITER_V6,
])
const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
])
const FORBIDDEN_TOKEN_OPCODES = new Set([4, 6, 13]) // Approve, SetAuthority, ApproveChecked

export type InspectedSwap = {
  messageHash: string
  programs: string[]
  writableAccounts: string[]
}

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function messageHash(transaction: VersionedTransaction) {
  const serialized = Uint8Array.from(transaction.message.serialize())
  const digest = await crypto.subtle.digest('SHA-256', serialized.buffer)
  return bytesToHex(new Uint8Array(digest))
}

async function lookupTables(connection: Connection, transaction: VersionedTransaction) {
  const tables: AddressLookupTableAccount[] = []
  if (transaction.message.addressTableLookups.length > 4) throw new Error('Swap has too many untrusted address lookup tables')
  for (const lookup of transaction.message.addressTableLookups) {
    const response = await connection.getAddressLookupTable(lookup.accountKey)
    if (!response.value) throw new Error('Swap uses an unavailable address lookup table')
    tables.push(response.value)
  }
  return tables
}

function readU64LE(data: Uint8Array, offset: number) {
  if (data.length < offset + 8) throw new Error('Malformed System Program transfer')
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true)
}

export async function inspectJupiterSwap(options: {
  connection: Connection
  transaction: VersionedTransaction
  payer: PublicKey
  inputMint: string
  inputAmount: bigint
}) : Promise<InspectedSwap> {
  const { connection, transaction, payer } = options
  const staticKeys = transaction.message.staticAccountKeys
  if (!staticKeys[0]?.equals(payer)) throw new Error('Swap fee payer does not match the selected wallet')
  if (transaction.message.header.numRequiredSignatures !== 1)
    throw new Error('Swap requests an unexpected additional signer')

  const tables = await lookupTables(connection, transaction)
  const decompiled = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: tables })
  const programs = new Set<string>()
  const writable = new Set<string>()
  let sawJupiter = false
  const wrappedSolAccount = PublicKey.findProgramAddressSync(
    [payer.toBytes(), SPL_TOKEN.toBytes(), SOL_WRAPPED.toBytes()], ASSOCIATED_TOKEN,
  )[0]

  for (const instruction of decompiled.instructions) {
    const program = instruction.programId.toBase58()
    programs.add(program)
    if (!ALLOWED_PROGRAMS.has(program)) throw new Error(`Swap contains an unapproved program: ${program}`)
    if (program === JUPITER_V6) sawJupiter = true
    instruction.keys.filter((key) => key.isWritable).forEach((key) => writable.add(key.pubkey.toBase58()))

    if (TOKEN_PROGRAMS.has(program)) {
      const opcode = instruction.data[0]
      if (FORBIDDEN_TOKEN_OPCODES.has(opcode))
        throw new Error('Swap attempted to approve a delegate or change token authority')
      // Jupiter routes perform token movement inside the verified route CPI.
      // Independent top-level transfers can steal funds while a Jupiter instruction is appended.
      if (opcode === 3 || opcode === 12)
        throw new Error('Swap contains an unapproved direct token transfer outside the Jupiter route')
      if (opcode === 9) { // CloseAccount can unwrap only the selected wallet's WSOL ATA.
        if (!instruction.keys[0]?.pubkey.equals(wrappedSolAccount) ||
            !instruction.keys[1]?.pubkey.equals(payer) || !instruction.keys[2]?.pubkey.equals(payer))
          throw new Error('Swap attempted to close or drain an unexpected token account')
      }
      if (opcode === 17 && !instruction.keys[0]?.pubkey.equals(wrappedSolAccount))
        throw new Error('Swap tried to sync an unexpected wrapped-SOL account')
    }

    if (program === '11111111111111111111111111111111' && instruction.data.length >= 12) {
      const opcode = new DataView(instruction.data.buffer, instruction.data.byteOffset, instruction.data.byteLength).getUint32(0, true)
      if (opcode === 2 && instruction.keys[0]?.pubkey.equals(payer)) {
        const lamports = readU64LE(instruction.data, 4)
        if (options.inputMint !== SOL_WRAPPED.toBase58() ||
            !instruction.keys[1]?.pubkey.equals(wrappedSolAccount) ||
            lamports > options.inputAmount)
          throw new Error('Swap attempted an unexpected SOL transfer from the payer')
      }
    }
  }
  if (!sawJupiter) throw new Error('Executable order does not contain the approved Jupiter swap program')

  const simulation = await connection.simulateTransaction(transaction, {
    commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true,
  })
  if (simulation.value.err) throw new Error('Solana Mainnet simulation rejected the inspected swap')

  return {
    messageHash: await messageHash(transaction),
    programs: [...programs],
    writableAccounts: [...writable],
  }
}
