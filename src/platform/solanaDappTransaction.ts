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
  transactionBase64: string
  version: 'legacy' | 0
  feePayer: string
  requiredSigners: string[]
  recentBlockhash: string
  instructions: SolanaDappInstructionReview[]
  hasAddressLookupTables: boolean
  lookupTableAddresses: string[]
  tokenAccountsContextSlot?: number
}

const MAX_LOOKUP_TABLES = 8
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'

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

function formatTokenAmount(raw: bigint, decimals: number) {
  const scale = 10n ** BigInt(decimals)
  const whole = raw / scale
  const fraction = (raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

function authorityName(value: number) {
  return ({ 0: 'mint', 1: 'freeze', 2: 'account owner', 3: 'close account', 4: 'transfer fee config',
    5: 'withheld fee withdrawal', 6: 'mint close', 7: 'interest rate', 8: 'permanent delegate',
    9: 'confidential transfer', 10: 'transfer hook', 11: 'confidential transfer fee',
    12: 'metadata pointer', 13: 'group pointer', 14: 'group member pointer' } as Record<number, string>)[value] ?? `authority type ${value}`
}

function summarize(programId: string, data: Uint8Array, accounts: string[]): { summary: string; requiresAttention: boolean } {
  const recipient = accounts[1]
  if (programId === SystemProgram.programId.toBase58() && data.length === 12 && data[0] === 2 && data[1] === 0 && data[2] === 0 && data[3] === 0) {
    const amount = u64(data, 4)
    if (amount !== undefined) {
      const sol = `${(amount / 1_000_000_000n).toString()}.${(amount % 1_000_000_000n).toString().padStart(9, '0')}`.replace(/0+$/, '').replace(/\.$/, '')
      return { summary: `Transfer ${sol || '0'} SOL${recipient ? ` · Recipient: ${recipient}` : ''}`, requiresAttention: false }
    }
  }
  if ((programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' || programId === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') && data.length >= 1) {
    const opcode = data[0]
    if (opcode === 3 && data.length === 9) {
      const amount = u64(data, 1)
      if (amount !== undefined) return { summary: `Token transfer · ${amount.toString()} raw units · destination token account ${recipient ?? 'unknown'}`, requiresAttention: true }
    }
    if (opcode === 12 && data.length === 10) {
      const amount = u64(data, 1), decimals = data[9]
      if (amount !== undefined && accounts[1] && accounts[2])
        return {
          summary: `Transfer ${formatTokenAmount(amount, decimals)} token units (instruction decimals: ${decimals}) · mint ${accounts[1]} · destination token account ${accounts[2]}`,
          // The instruction names a token account, not the human wallet that owns it.
          // Keep this explicit until the wallet can verify that on-chain owner in the same review.
          requiresAttention: true,
        }
    }
    if ((opcode === 4 && data.length === 9) || (opcode === 13 && data.length === 10)) {
      const amount = u64(data, 1)
      const delegate = accounts[opcode === 13 ? 2 : 1]
      const mint = opcode === 13 ? accounts[1] : undefined
      if (amount !== undefined && delegate)
        return { summary: `APPROVE: delegate ${delegate} can spend up to ${amount.toString()} raw token units${mint ? ` · mint ${mint}` : ''}`, requiresAttention: true }
    }
    if (opcode === 6) {
      const type = data[1]
      const option = data[2]
      if (data.length >= 3 && (option === 0 || option === 1) &&
          ((option === 0 && data.length === 3) || (option === 1 && data.length === 35))) {
        const authority = option === 1 ? new PublicKey(data.slice(3, 35)).toBase58() : 'None'
        return { summary: `SET AUTHORITY: change ${authorityName(type)} authority to ${authority}`, requiresAttention: true }
      }
      return { summary: 'SET AUTHORITY: malformed authority instruction; do not approve', requiresAttention: true }
    }
    if (opcode === 5) return { summary: 'REVOKE: remove the token account delegate', requiresAttention: true }
    if ([7, 8, 9, 10, 11, 14, 15].includes(opcode))
      return { summary: 'Token mint, burn, close, freeze or authority operation · inspect carefully', requiresAttention: true }
    if (data.length >= 9 && [3, 12].includes(opcode)) {
      const amount = u64(data, 1)
      if (amount !== undefined) return { summary: `Token transfer · ${amount.toString()} raw units · inspect token details`, requiresAttention: true }
    }
  }
  const name = PROGRAM_NAMES.get(programId)
  return { summary: name ? `${name} instruction · inspect the account list` : 'Unrecognized program · inspect this instruction before signing', requiresAttention: true }
}

type TokenAccountReviewState = { mint: string; owner: string; state: number }
type TokenMintReviewState = { decimals: number }
type TokenAccountInfo = { owner: PublicKey; data: Uint8Array; executable?: boolean }

function freezeReview(review: SolanaDappTransactionReview): SolanaDappTransactionReview {
  for (const instruction of review.instructions) {
    Object.freeze(instruction.accounts)
    Object.freeze(instruction)
  }
  Object.freeze(review.instructions)
  Object.freeze(review.requiredSigners)
  Object.freeze(review.lookupTableAddresses)
  return Object.freeze(review)
}

export function solanaDappReviewMatchesTransaction(review: SolanaDappTransactionReview, transactionBase64: string, signer: string): boolean {
  return review.transactionBase64 === transactionBase64 && review.requiredSigners.includes(signer)
}

/** Re-resolve display metadata without allowing a different transaction to reuse approval. */
export async function refreshSolanaDappTransactionReview(
  review: SolanaDappTransactionReview,
  transactionBase64: string,
  signer: string,
  connection: Pick<Connection, 'getMultipleAccountsInfoAndContext'>,
): Promise<{ review: SolanaDappTransactionReview; detailsChanged: boolean }> {
  if (!solanaDappReviewMatchesTransaction(review, transactionBase64, signer)) {
    throw new Error('The Solana transaction changed. Review the current request before signing.')
  }
  const fresh = await resolveSolanaDappTokenTransfers(review, connection)
  return { review: fresh, detailsChanged: JSON.stringify(fresh.instructions) !== JSON.stringify(review.instructions) }
}

function instructionBytes(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(hex)) return undefined
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16))
}

function hasTokenLayout(info: TokenAccountInfo | null | undefined, programId: string, size: 82 | 165): info is TokenAccountInfo {
  if (!info || info.executable || info.owner.toBase58() !== programId) return false
  if (info.data.length === size) return true
  if (programId !== TOKEN_2022_PROGRAM_ID || info.data.length <= 165 || info.data.length === 355 ||
      info.data[165] !== (size === 82 ? 1 : 2)) return false
  return size !== 82 || info.data.subarray(82, 165).every(byte => byte === 0)
}

function validOption(data: Uint8Array, offset: number): boolean {
  return (data[offset] === 0 || data[offset] === 1) && data.subarray(offset + 1, offset + 4).every(byte => byte === 0)
}

function readTokenAccountState(info: TokenAccountInfo | null | undefined, programId: string): TokenAccountReviewState | undefined {
  if (!hasTokenLayout(info, programId, 165) || ![72, 109, 129].every(offset => validOption(info.data, offset))) return undefined
  const state = info.data[108]
  if (state !== 1 && state !== 2) return undefined
  return {
    mint: new PublicKey(info.data.subarray(0, 32)).toBase58(),
    owner: new PublicKey(info.data.subarray(32, 64)).toBase58(),
    state,
  }
}

function readTokenMintState(info: TokenAccountInfo | null | undefined, programId: string): TokenMintReviewState | undefined {
  if (!hasTokenLayout(info, programId, 82) || info.data[45] !== 1 || ![0, 46].every(offset => validOption(info.data, offset))) return undefined
  return { decimals: info.data[44] }
}

async function associatedTokenCreationOwners(instructions: SolanaDappInstructionReview[]) {
  const owners = new Map<string, Array<{ owner: string; mint: string; tokenProgram: string; instructionIndex: number }>>()
  for (const [instructionIndex, instruction] of instructions.entries()) {
    if (instruction.programId !== ASSOCIATED_TOKEN_PROGRAM_ID || instruction.accounts.length < 6) continue
    const data = instructionBytes(instruction.dataHex)
    if (!data || (data.length !== 0 && !(data.length === 1 && (data[0] === 0 || data[0] === 1)))) continue
    const [account, owner, mint, tokenProgram] = [instruction.accounts[1], instruction.accounts[2], instruction.accounts[3], instruction.accounts[5]]
    if (!account || !owner || !mint || ![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(tokenProgram)) continue
    try {
      const [derived] = await PublicKey.findProgramAddress(
        [new PublicKey(owner).toBytes(), new PublicKey(tokenProgram).toBytes(), new PublicKey(mint).toBytes()],
        new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
      )
      if (derived.toBase58() === account) {
        const creations = owners.get(account) ?? []
        creations.push({ owner, mint, tokenProgram, instructionIndex })
        owners.set(account, creations)
      }
    } catch { /* Invalid associated-account metadata is not trusted. */ }
  }
  return owners
}

/** Resolve SPL transfer destination token accounts to their wallet owners before approval. */
export async function resolveSolanaDappTokenTransfers(
  review: SolanaDappTransactionReview,
  connection: Pick<Connection, 'getMultipleAccountsInfoAndContext'>,
): Promise<SolanaDappTransactionReview> {
  type TransferCandidate = {
    instructionIndex: number
    programId: string
    source: string
    destination: string
    amount: bigint
    checkedMint: string | undefined
    checkedDecimals: number | undefined
  }
  const transfers = review.instructions.flatMap<TransferCandidate>((instruction, instructionIndex) => {
    if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(instruction.programId)) return []
    const data = instructionBytes(instruction.dataHex)
    if (!data) return []
    const opcode = data[0]
    if (opcode === 3 && data.length === 9 && instruction.accounts.length >= 3) {
      const amount = u64(data, 1)
      if (amount !== undefined) return [{ instructionIndex, programId: instruction.programId, source: instruction.accounts[0], destination: instruction.accounts[1], amount, checkedMint: undefined, checkedDecimals: undefined }]
    }
    if (opcode === 12 && data.length === 10 && instruction.accounts.length >= 4) {
      const amount = u64(data, 1)
      if (amount !== undefined) return [{ instructionIndex, programId: instruction.programId, source: instruction.accounts[0], destination: instruction.accounts[2], amount, checkedMint: instruction.accounts[1], checkedDecimals: data[9] }]
    }
    return []
  })
  if (transfers.length === 0) return review

  let keys = [...new Set(transfers.flatMap(transfer => [transfer.source, transfer.destination, transfer.checkedMint].filter((value): value is string => Boolean(value))))]
  let accountInfos = new Map<string, TokenAccountInfo | null>()
  let tokenAccountsContextSlot = review.tokenAccountsContextSlot ?? 0
  const readAccounts = async () => {
    const result = await connection.getMultipleAccountsInfoAndContext(keys.map(key => new PublicKey(key)), {
      commitment: 'confirmed', ...(tokenAccountsContextSlot ? { minContextSlot: tokenAccountsContextSlot } : {}),
    })
    const slot = Number(result.context.slot)
    if (!Number.isSafeInteger(slot) || slot < tokenAccountsContextSlot || result.value.length !== keys.length) {
      throw new Error('The token account RPC returned an invalid snapshot.')
    }
    tokenAccountsContextSlot = slot
    accountInfos = new Map(keys.map((key, index) => [key, result.value[index]]))
  }
  try {
    await readAccounts()
    const missingMints = transfers.flatMap(transfer => {
      const mint = transfer.checkedMint ?? readTokenAccountState(accountInfos.get(transfer.source), transfer.programId)?.mint
      return mint && !accountInfos.has(mint) ? [mint] : []
    })
    if (missingMints.length) {
      // Refresh accounts and the newly discovered unchecked-transfer mints in
      // one RPC snapshot, at least as recent as the discovery read.
      keys = [...new Set([...keys, ...missingMints])]
      await readAccounts()
    }
  } catch {
    // Optional display metadata must never leave stale recipient labels behind.
    // The original instruction bytes remain visible; simulation still gates signing.
    accountInfos.clear()
  }
  const ataCreations = await associatedTokenCreationOwners(review.instructions)
  const accountClosures = new Map<string, number[]>()
  const priorOwnerChanges = new Map<string, Array<{ owner: string | null; instructionIndex: number }>>()
  review.instructions.forEach((instruction, instructionIndex) => {
    if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(instruction.programId)) return
    const data = instructionBytes(instruction.dataHex)
    const account = instruction.accounts[0]
    if (data?.[0] === 9 && account) {
      accountClosures.set(account, [...(accountClosures.get(account) ?? []), instructionIndex])
    }
    if (!data || data[0] !== 6 || data[1] !== 2 || !account) return
    if ((data[2] === 0 && data.length === 3) || (data[2] === 1 && data.length === 35)) {
      const owner = data[2] === 1 ? new PublicKey(data.slice(3, 35)).toBase58() : null
      const changes = priorOwnerChanges.get(account) ?? []
      changes.push({ owner, instructionIndex })
      priorOwnerChanges.set(account, changes)
    }
  })
  // Keep the reviewed snapshot immutable so callers can compare it with a fresh
  // RPC resolution immediately before signing.
  const instructions = review.instructions.map(instruction => ({ ...instruction, accounts: [...instruction.accounts] }))

  for (const transfer of transfers) {
    const source = readTokenAccountState(accountInfos.get(transfer.source), transfer.programId)
    const destination = readTokenAccountState(accountInfos.get(transfer.destination), transfer.programId)
    const inferredDestinationOwner = (ataCreations.get(transfer.destination) ?? []).filter(creation =>
      creation.instructionIndex < transfer.instructionIndex && creation.tokenProgram === transfer.programId).at(-1)
    const ownerChange = (priorOwnerChanges.get(transfer.destination) ?? [])
      .filter(change => change.instructionIndex < transfer.instructionIndex).at(-1)
    const mintAddress = transfer.checkedMint ?? source?.mint
    const mint = mintAddress ? readTokenMintState(accountInfos.get(mintAddress), transfer.programId) : undefined
    const target = instructions[transfer.instructionIndex]
    if (!target) continue

    const destinationOwner = ownerChange ? ownerChange.owner : destination?.owner ?? inferredDestinationOwner?.owner
    const resolvedMint = destination?.mint ?? inferredDestinationOwner?.mint
    const sourceAndDestinationMatch = Boolean(source && destinationOwner && mintAddress && source.mint === mintAddress && resolvedMint === mintAddress)
    const checkedDecimalsMatch = transfer.checkedDecimals === undefined || transfer.checkedDecimals === mint?.decimals
    // A closed account may be reinitialized with a different mint, owner or
    // decimals. Its pre-transaction RPC data cannot describe that later state.
    const accountClosedEarlier = [transfer.source, transfer.destination, mintAddress].some(address =>
      address && accountClosures.get(address)?.some(index => index < transfer.instructionIndex))
    const validMetadata = Boolean(sourceAndDestinationMatch && mint && checkedDecimalsMatch && !accountClosedEarlier)

    if (validMetadata) {
      const amount = formatTokenAmount(transfer.amount, mint!.decimals)
      const stateWarning = source!.state === 2 || (destination && destination.state === 2) ? ' · a token account is frozen' : ''
      const extensionWarning = transfer.programId === TOKEN_2022_PROGRAM_ID ? ' · review Token-2022 extensions and transfer fees' : ''
      const ownerChangeWarning = ownerChange ? ' · recipient token-account owner changes earlier in this transaction' : ''
      const laterOwner = (priorOwnerChanges.get(transfer.destination) ?? []).filter(change => change.instructionIndex > transfer.instructionIndex).at(-1)
      const laterOwnerWarning = laterOwner ? ` · a later instruction changes the recipient owner to ${laterOwner.owner ?? 'None'}` : ''
      target.summary = `Transfer ${amount} tokens · mint ${mintAddress} · recipient wallet ${destinationOwner} · destination token account ${transfer.destination}${stateWarning}${extensionWarning}${ownerChangeWarning}${laterOwnerWarning}`
      target.requiresAttention = Boolean(stateWarning || extensionWarning || ownerChange || laterOwner)
    } else {
      const mintDetail = mintAddress ? ` · mint ${mintAddress}` : ''
      const reason = accountClosedEarlier
        ? ' · an earlier instruction closes an account used by this transfer; review its subsequent initialization'
        : transfer.checkedDecimals !== undefined && mint && !checkedDecimalsMatch
        ? ` · instruction decimals ${transfer.checkedDecimals} do not match mint decimals ${mint.decimals}`
        : ' · mint or destination owner could not be verified'
      target.summary = `Token transfer · ${transfer.amount.toString()} raw units${mintDetail} · destination token account ${transfer.destination}${reason}`
      target.requiresAttention = true
    }
  }

  return freezeReview({ ...review, instructions, tokenAccountsContextSlot })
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
  transactionBase64 = '',
): SolanaDappTransactionReview {
  const requiredSigners = accountKeys.slice(0, requiredSignatures).map(key => String(key.toBase58()))
  if (!requiredSigners.includes(String(expectedSigner))) throw new Error('The selected PDAO account is not a required signer for this transaction.')
  if (rawInstructions.length === 0 || rawInstructions.length > 32) throw new Error('PDAO cannot review an empty or oversized instruction list.')
  const instructions = rawInstructions.map(({ programId, accounts, data }) => {
    if (!programId || accounts.some(account => !account)) throw new Error('This transaction uses unresolved lookup-table addresses that PDAO cannot review safely.')
    const program = programId.toBase58()
    const accountAddresses = accounts.map(account => account!.toBase58())
    const { summary, requiresAttention } = summarize(program, data, accountAddresses)
    return { programId: program, programName: PROGRAM_NAMES.get(program) ?? 'Program', accounts: accountAddresses, dataHex: [...data].map(byte => byte.toString(16).padStart(2, '0')).join(''), summary, requiresAttention }
  })
  return freezeReview({
    transactionBase64, version, feePayer: accountKeys[0]?.toBase58() ?? '', requiredSigners,
    recentBlockhash, instructions, hasAddressLookupTables, lookupTableAddresses,
  })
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
      expectedSigner, false, [], transactionBase64)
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
        expectedSigner, message.addressTableLookups.length > 0, message.addressTableLookups.map(lookup => lookup.accountKey.toBase58()), transactionBase64)
  } catch (versionedError) {
    if (versionedError instanceof Error && /PDAO|selected PDAO|instruction list|lookup-table|supports Solana/.test(versionedError.message)) throw versionedError
    throw new Error('PDAO could not decode this Solana transaction for review.', { cause: versionedError })
  }
}
