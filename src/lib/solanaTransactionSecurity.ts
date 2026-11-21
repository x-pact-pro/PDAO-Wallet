import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'

const SPL_TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ASSOCIATED_TOKEN = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const SYSTEM_PROGRAM = '11111111111111111111111111111111'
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
  const lookups = 'addressTableLookups' in transaction.message ? transaction.message.addressTableLookups : []
  if (lookups.length > 4) throw new Error('Swap has too many untrusted address lookup tables')
  for (const lookup of lookups) {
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
  outputMint: string
  inputAmount: bigint
}) : Promise<InspectedSwap> {
  const { connection, transaction, payer } = options
  const staticKeys = transaction.message.staticAccountKeys
  if (!staticKeys[0]?.equals(payer)) throw new Error('Swap fee payer does not match the selected wallet')
  if (transaction.message.header.numRequiredSignatures !== 1)
    throw new Error('Swap requests an unexpected additional signer')

  const tables = await lookupTables(connection, transaction)
  const decompiled = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: tables })
  if (decompiled.instructions.length > 16) throw new Error('Swap contains too many top-level instructions')
  const programs = new Set<string>()
  const writable = new Set<string>()
  let sawJupiter = false
  let payerWrappedSolLamports = 0n
  const [wrappedSolAccount] = await PublicKey.findProgramAddress(
    [payer.toBytes(), SPL_TOKEN.toBytes(), SOL_WRAPPED.toBytes()], ASSOCIATED_TOKEN,
  )
  const expectedMints = new Set([options.inputMint, options.outputMint])
  const createdTokenAccounts = new Set<string>()

  for (const instruction of decompiled.instructions) {
    const program = instruction.programId.toBase58()
    programs.add(program)
    if (!ALLOWED_PROGRAMS.has(program)) throw new Error(`Swap contains an unapproved program: ${program}`)
    if (program === JUPITER_V6) sawJupiter = true
    instruction.keys.filter((key) => key.isWritable).forEach((key) => writable.add(key.pubkey.toBase58()))

    if (TOKEN_PROGRAMS.has(program)) {
      const opcode = instruction.data[0]
      // Token movement and authority changes belong inside Jupiter's CPI route.
      // At top level, only closing the wallet's wrapped-SOL ATA and SyncNative are needed.
      if (opcode !== 9 && opcode !== 17)
        throw new Error('Swap contains an unapproved top-level token instruction')
      if (opcode === 9) { // CloseAccount can unwrap only the selected wallet's WSOL ATA.
        if (!instruction.keys[0]?.pubkey.equals(wrappedSolAccount) ||
            !instruction.keys[1]?.pubkey.equals(payer) || !instruction.keys[2]?.pubkey.equals(payer))
          throw new Error('Swap attempted to close or drain an unexpected token account')
      }
      if (opcode === 17 && !instruction.keys[0]?.pubkey.equals(wrappedSolAccount))
        throw new Error('Swap tried to sync an unexpected wrapped-SOL account')
    }

    if (program === ASSOCIATED_TOKEN.toBase58()) {
      const opcode = instruction.data[0] ?? 0
      const [funding, associated, owner, mint] = instruction.keys
      if ((opcode !== 0 && opcode !== 1) || !funding?.pubkey.equals(payer) ||
          !funding.isSigner || !funding.isWritable || !owner?.pubkey.equals(payer) || !mint ||
          !expectedMints.has(mint.pubkey.toBase58()) ||
          !instruction.keys[4]?.pubkey.equals(new PublicKey(SYSTEM_PROGRAM)) ||
          !TOKEN_PROGRAMS.has(instruction.keys[5]?.pubkey.toBase58() ?? ''))
        throw new Error('Swap attempted to create an unexpected associated token account')
      const [derived] = await PublicKey.findProgramAddress(
        [payer.toBytes(), TOKEN_PROGRAMS.has(instruction.keys[5]?.pubkey.toBase58() ?? '')
          ? instruction.keys[5]!.pubkey.toBytes() : SPL_TOKEN.toBytes(), mint.pubkey.toBytes()], ASSOCIATED_TOKEN,
      )
      if (!associated?.pubkey.equals(derived)) throw new Error('Swap associated token account does not belong to the selected wallet')
      createdTokenAccounts.add(derived.toBase58())
      if (createdTokenAccounts.size > 2) throw new Error('Swap attempted to create too many token accounts')
    }

    if (program === SYSTEM_PROGRAM) {
      if (instruction.data.length < 12) throw new Error('Swap contains a malformed System Program instruction')
      const opcode = new DataView(instruction.data.buffer, instruction.data.byteOffset, instruction.data.byteLength).getUint32(0, true)
      const lamports = readU64LE(instruction.data, 4)
      if (opcode !== 2 || !instruction.keys[0]?.pubkey.equals(payer) ||
          options.inputMint !== SOL_WRAPPED.toBase58() ||
          !instruction.keys[1]?.pubkey.equals(wrappedSolAccount) || lamports === 0n)
        throw new Error('Swap attempted an unexpected System Program operation or SOL transfer')
      payerWrappedSolLamports += lamports
      if (payerWrappedSolLamports > options.inputAmount)
        throw new Error('Swap attempted to wrap more SOL than the reviewed input amount')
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
