import { AddressLookupTableAccount, PublicKey, SystemProgram, Transaction, VersionedTransaction, type Connection, type MessageV0 } from '@solana/web3.js'

const MAX_WIRE_BYTES = 1232
const PROGRAM_NAMES = new Map([
  [SystemProgram.programId.toBase58(), 'System Program'],
  ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'SPL Token Program'],
  ['TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'Token-2022 Program'],
  ['ComputeBudget111111111111111111111111111111', 'Compute Budget Program'],
  ['ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'Associated Token Program'],
])

export type SolanaDappInstructionReview = {
  programId: string
  programName: string
  accounts: string[]
  dataHex: string
  summary: string
  requiresAttention: boolean
}

export type SolanaDappTransactionReview = {
  version: 'legacy' | 0
  feePayer: string
  requiredSigners: string[]
  recentBlockhash: string
  instructions: SolanaDappInstructionReview[]
  hasAddressLookupTables: boolean
  lookupTableAddresses: string[]
}

const MAX_LOOKUP_TABLES = 8

function decodeWire(value: string): Uint8Array {
  if (!value || value.length > Math.ceil(MAX_WIRE_BYTES / 3) * 4 + 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('The dApp supplied an invalid Solana transaction.')
  }
  let binary: string
  try { binary = atob(value) } catch { throw new Error('The dApp supplied an invalid Solana transaction.') }
  if (!binary.length || binary.length > MAX_WIRE_BYTES || btoa(binary) !== value) {
    throw new Error('The dApp supplied an invalid Solana transaction.')
  }
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

export function solanaDappLookupTableAddresses(transactionBase64: string): string[] {
  const wire = decodeWire(transactionBase64)
  let transaction: VersionedTransaction
  try { transaction = VersionedTransaction.deserialize(wire) }
  catch { throw new Error('PDAO could not decode this Solana transaction for review.') }
  if (transaction.version === 'legacy') return []
  if (transaction.version !== 0) throw new Error('PDAO currently supports Solana legacy and v0 transactions only.')
  const lookups = (transaction.message as MessageV0).addressTableLookups
  if (lookups.length > MAX_LOOKUP_TABLES) throw new Error('This transaction references too many address tables to review safely.')
  return lookups.map(({ accountKey }) => accountKey.toBase58())
}

/** Require a fresh successful Mainnet simulation before any dApp transaction is signed. */
export async function simulateSolanaDappTransaction(
  transactionBase64: string,
  connection: Pick<Connection, 'simulateTransaction'>,
  options: { sigVerify?: boolean; minContextSlot?: number } = {},
): Promise<void> {
  const wire = decodeWire(transactionBase64)
  let transaction: VersionedTransaction
  try { transaction = VersionedTransaction.deserialize(wire) }
  catch { throw new Error('PDAO could not decode this Solana transaction for simulation.') }
  let result
  try {
    result = await connection.simulateTransaction(transaction, {
      commitment: 'confirmed', sigVerify: options.sigVerify ?? false, innerInstructions: true,
      ...(options.minContextSlot !== undefined ? { minContextSlot: options.minContextSlot } : {}),
    })
  } catch {
    throw new Error('PDAO could not safely simulate this transaction, so it did not request a signature. Reconnect and try again.')
  }
  if (result.value.err !== null) {
    throw new Error('This transaction did not pass Solana network simulation. PDAO did not request a signature. Return to the site and build a fresh transaction.')
  }
}

function u64(data: Uint8Array, offset: number): bigint | undefined {
  if (data.length < offset + 8) return undefined
  let result = 0n
  for (let index = 7; index >= 0; index--) result = (result << 8n) | BigInt(data[offset + index])
  return result
}

function summarize(programId: string, data: Uint8Array, recipient?: string): { summary: string; requiresAttention: boolean } {
  if (programId === SystemProgram.programId.toBase58() && data.length === 12 && data[0] === 2 && data[1] === 0 && data[2] === 0 && data[3] === 0) {
    const amount = u64(data, 4)
    if (amount !== undefined) {
      const sol = `${(amount / 1_000_000_000n).toString()}.${(amount % 1_000_000_000n).toString().padStart(9, '0')}`.replace(/0+$/, '').replace(/\.$/, '')
      return { summary: `Transfer ${sol || '0'} SOL${recipient ? ` · Recipient: ${recipient}` : ''}`, requiresAttention: false }
    }
  }
  if ((programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' || programId === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') && data.length >= 9) {
    const amount = data[0] === 3 ? u64(data, 1) : data[0] === 12 && data.length >= 10 ? u64(data, 1) : undefined
    if (amount !== undefined) return { summary: `Token transfer · ${amount.toString()} raw units; token details need review`, requiresAttention: true }
    if ([4, 9, 13, 15].includes(data[0])) return { summary: 'Token authority or account operation · inspect carefully', requiresAttention: true }
  }
  const name = PROGRAM_NAMES.get(programId)
  return { summary: name ? `${name} instruction · inspect the account list` : 'Unrecognized program · inspect this instruction before signing', requiresAttention: true }
}

function makeReview(
  version: 'legacy' | 0,
  accountKeys: PublicKey[],
  requiredSignatures: number,
  recentBlockhash: string,
  rawInstructions: Array<{ programId: PublicKey | undefined; accounts: Array<PublicKey | undefined>; data: Uint8Array }>,
  expectedSigner: string,
  hasAddressLookupTables: boolean,
  lookupTableAddresses: string[] = [],
): SolanaDappTransactionReview {
  const requiredSigners = accountKeys.slice(0, requiredSignatures).map(key => String(key.toBase58()))
  if (!requiredSigners.includes(String(expectedSigner))) throw new Error('The selected PDAO account is not a required signer for this transaction.')
  if (rawInstructions.length === 0 || rawInstructions.length > 32) throw new Error('PDAO cannot review an empty or oversized instruction list.')
  const instructions = rawInstructions.map(({ programId, accounts, data }) => {
    if (!programId || accounts.some(account => !account)) throw new Error('This transaction uses unresolved lookup-table addresses that PDAO cannot review safely.')
    const program = programId.toBase58()
    const accountAddresses = accounts.map(account => account!.toBase58())
    const { summary, requiresAttention } = summarize(program, data, accountAddresses[1])
    return { programId: program, programName: PROGRAM_NAMES.get(program) ?? 'Program', accounts: accountAddresses, dataHex: [...data].map(byte => byte.toString(16).padStart(2, '0')).join(''), summary, requiresAttention }
  })
  return {
    version, feePayer: accountKeys[0]?.toBase58() ?? '', requiredSigners,
    recentBlockhash, instructions, hasAddressLookupTables, lookupTableAddresses,
  }
}

/** Decodes a transaction only for display and signing eligibility; it never sends it. */
export function inspectSolanaDappTransaction(
  transactionBase64: string,
  expectedSigner: string,
  lookupTables: readonly AddressLookupTableAccount[] = [],
): SolanaDappTransactionReview {
  const wire = decodeWire(transactionBase64)
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(expectedSigner)) throw new Error('The selected PDAO account is invalid.')
  let transaction: VersionedTransaction
  try { transaction = VersionedTransaction.deserialize(wire) }
  catch { throw new Error('PDAO could not decode this Solana transaction for review.') }
  if (transaction.version === 'legacy') {
    const legacy = Transaction.from(wire)
    const message = legacy.compileMessage()
    return makeReview('legacy', message.accountKeys, message.header.numRequiredSignatures, message.recentBlockhash,
      legacy.instructions.map(instruction => ({ programId: instruction.programId, accounts: instruction.keys.map(key => key.pubkey), data: Uint8Array.from(instruction.data) })),
      expectedSigner, false)
  }
  if (transaction.version !== 0) throw new Error('PDAO currently supports Solana legacy and v0 transactions only.')
  try {
      const message = transaction.message as MessageV0
      if (message.addressTableLookups.length > MAX_LOOKUP_TABLES) throw new Error('This transaction references too many address tables to review safely.')
      const suppliedTables = lookupTables
      if (suppliedTables.length !== message.addressTableLookups.length ||
          message.addressTableLookups.some((lookup, index) => suppliedTables[index]?.key.toBase58() !== lookup.accountKey.toBase58())) {
        throw new Error('PDAO must load every referenced address table before reviewing this transaction.')
      }
      const resolvedKeys = message.getAccountKeys({ addressLookupTableAccounts: [...suppliedTables] })
      const accountKeys = Array.from({ length: resolvedKeys.length }, (_, index) => {
        const key = resolvedKeys.get(index)
        if (!key) throw new Error('This transaction contains an unresolved lookup-table address.')
        return key
      })
      const rawInstructions = message.compiledInstructions.map(instruction => ({
        programId: accountKeys[instruction.programIdIndex],
        accounts: instruction.accountKeyIndexes.map(index => accountKeys[index]),
        data: Uint8Array.from(instruction.data),
      }))
      return makeReview(0, accountKeys, message.header.numRequiredSignatures, message.recentBlockhash, rawInstructions,
        expectedSigner, message.addressTableLookups.length > 0, message.addressTableLookups.map(lookup => lookup.accountKey.toBase58()))
  } catch (versionedError) {
    if (versionedError instanceof Error && /PDAO|selected PDAO|instruction list|lookup-table|supports Solana/.test(versionedError.message)) throw versionedError
    throw new Error('PDAO could not decode this Solana transaction for review.', { cause: versionedError })
  }
}
