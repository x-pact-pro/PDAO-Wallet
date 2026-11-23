import { verifyAsync } from '@noble/ed25519'
import { Connection, PublicKey, VersionedTransaction, type CompiledInnerInstruction, type MessageV0, type TokenBalance, type VersionedTransactionResponse } from '@solana/web3.js'
import bs58 from 'bs58'
import type { VerifiedTradeFill } from './executionPrice'
import { CLASSIC_TOKEN_PROGRAM, SOL_MINT, jupiterMessageHash, type JupiterReceipt } from './jupiterOrder'
import { jupiterExactInLayout, matchesJupiterRouteAccounts } from './jupiterRoute'
import { CLOSE_PUMP_VOLUME, matchesPumpVolumeClose, observeTransit, PUMP_AMM, PUMP_VOLUME_SIZE, pumpVolumeAccount, type TransitAccount } from './jupiterTransit'
import { solanaMainnetRpcUrl } from './solanaMainnet'
import { PUMP } from './pumpCurve'

export type FinalizedSwap = {
  payer: string
  slot: string
  successful: boolean
  networkFee: string
  nativeChange: string
  tokenChanges: { mint: string; amount: string }[] | null
  fill: VerifiedTradeFill | null
}

function exactAmount(units: bigint, decimals: number, signed = false) {
  const digits = (units < 0n ? -units : units).toString().padStart(decimals + 1, '0')
  const point = digits.length - decimals
  const fraction = digits.slice(point).replace(/0+$/, '')
  const sign = units < 0n ? '−' : signed && units > 0n ? '+' : ''
  return `${sign}${digits.slice(0, point)}${fraction ? `.${fraction}` : ''}`
}

function tokenChanges(payer: string, before?: TokenBalance[] | null, after?: TokenBalance[] | null) {
  if (!Array.isArray(before) || !Array.isArray(after)) return null
  const deltas = new Map<string, { units: bigint; decimals: number }>()
  for (const [rows, sign] of [[before, -1n], [after, 1n]] as const) {
    const indexes = new Set<number>()
    for (const row of rows) {
      if (!row.owner || !Number.isSafeInteger(row.accountIndex) || row.accountIndex < 0 || indexes.has(row.accountIndex)) return null
      indexes.add(row.accountIndex)
      if (row.owner !== payer) continue
      const { amount, decimals } = row.uiTokenAmount
      if (!/^(0|[1-9]\d{0,19})$/.test(amount) || BigInt(amount) >= (1n << 64n) ||
          !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null
      try { if (new PublicKey(row.mint).toBase58() !== row.mint) return null } catch { return null }
      const total = deltas.get(row.mint) ?? { units: 0n, decimals }
      if (total.decimals !== decimals) return null
      total.units += BigInt(amount) * sign
      deltas.set(row.mint, total)
    }
  }
  return [...deltas].filter(([, total]) => total.units !== 0n)
    .map(([mint, total]) => ({ mint, amount: exactAmount(total.units, total.decimals, true) }))
}

export async function inspectFinalizedSwap(receipt: JupiterReceipt, response: VersionedTransactionResponse | null): Promise<FinalizedSwap> {
  const message = response?.transaction.message
  const meta = response?.meta
  if (!response || !message || message.version !== 0 || !meta || response.transaction.signatures.length !== 1 ||
      response.transaction.signatures[0] !== receipt.signature || message.recentBlockhash !== receipt.blockhash ||
      message.header.numRequiredSignatures !== 1 || typeof response.slot !== 'bigint' || response.slot < 0n ||
      typeof meta.fee !== 'bigint' || meta.fee < 0n || typeof meta.preBalances[0] !== 'bigint' ||
      typeof meta.postBalances[0] !== 'bigint' || meta.preBalances[0] < 0n || meta.postBalances[0] < 0n ||
      meta.preBalances.length !== meta.postBalances.length || meta.err === undefined) {
    throw new Error('Finalized transaction details are unavailable for this receipt.')
  }
  const owner = message.staticAccountKeys[0]
  if (!owner || !await verifyAsync(bs58.decode(receipt.signature), message.serialize(), owner.toBytes(), { zip215: false }))
    throw new Error('The finalized message does not match the wallet signature.')
  if (receipt.messageHash !== undefined && await jupiterMessageHash(new VersionedTransaction(message)) !== receipt.messageHash)
    throw new Error('The finalized message does not match the saved review.')
  return {
    payer: owner.toBase58(), slot: response.slot.toString(), successful: meta.err === null,
    networkFee: exactAmount(meta.fee, 9), nativeChange: exactAmount(meta.postBalances[0] - meta.preBalances[0], 9, true),
    tokenChanges: tokenChanges(owner.toBase58(), meta.preTokenBalances, meta.postTokenBalances),
    fill: null,
  }
}

const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const U64_MAX = (1n << 64n) - 1n
const hashPrefix = (data: Uint8Array, length = 8) =>
  Array.from(data.subarray(0, length), b => b.toString(16).padStart(2, '0')).join('')
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)
const associated = async (owner: string, mint: string, program: string) =>
  (await PublicKey.findProgramAddress([owner, program, mint].map(key => new PublicKey(key).toBytes()), ATA))[0].toBase58()

type Trace = {
  keys: string[]
  accounts: number[]
  data: Uint8Array
  route: CompiledInnerInstruction
  message: MessageV0
  meta: NonNullable<VersionedTransactionResponse['meta']>
}

function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw new Error('Incomplete swap execution evidence.')
}

function balanceAt(trace: Trace, index: number, owner: string, mint: string, program: string) {
  const read = (rows?: TokenBalance[] | null) => {
    requireEvidence(Array.isArray(rows))
    const matches = rows.filter(row => row.accountIndex === index)
    if (!matches.length) return null
    const row = matches[0]
    requireEvidence(matches.length === 1 && row.owner === owner && row.mint === mint && row.programId === program)
    const { amount, decimals } = row.uiTokenAmount
    requireEvidence(/^(0|[1-9]\d{0,19})$/.test(amount) && BigInt(amount) <= U64_MAX &&
      Number.isInteger(decimals) && decimals >= 0 && decimals <= 255)
    return { units: BigInt(amount), decimals }
  }
  const pre = read(trace.meta.preTokenBalances), post = read(trace.meta.postTokenBalances)
  // The non-native ATA may have been created in this transaction. A missing
  // pre-token row for an already funded account is insufficient evidence.
  requireEvidence(post && (pre ? pre.decimals === post.decimals : trace.meta.preBalances[index] === 0n))
  return { delta: post.units - (pre?.units ?? 0n), decimals: post.decimals }
}

function tokenLeg(inner: CompiledInnerInstruction['instructions'][number]) {
  const bytes = bs58.decode(inner.data)
  const checked = bytes[0] === 12
  requireEvidence((checked || bytes[0] === 3) && bytes.length === (checked ? 10 : 9) &&
    inner.accounts.length === (checked ? 4 : 3) && Number.isInteger(inner.stackHeight) && inner.stackHeight! >= 2)
  const [source, destination, authority] = checked ? [inner.accounts[0], inner.accounts[2], inner.accounts[3]] : inner.accounts
  requireEvidence(source !== destination)
  return { source, destination, authority, units: view(bytes).getBigUint64(1, true),
    mint: checked ? inner.accounts[1] : null, decimals: checked ? bytes[9] : null }
}

function fill(buy: boolean, mint: string, decimals: number, spent: bigint, delivered: bigint): VerifiedTradeFill {
  requireEvidence(spent > 0n && spent <= U64_MAX && delivered > 0n && delivered <= U64_MAX)
  return { inputMint: buy ? SOL_MINT : mint, outputMint: buy ? mint : SOL_MINT,
    inputDecimals: buy ? 9 : decimals, outputDecimals: buy ? decimals : 9,
    inputUnits: spent.toString(), outputUnits: delivered.toString() }
}

async function jupiterFill(trace: Trace) {
  const { accounts, data, keys, route, message, meta } = trace
  const key = (i: number) => keys[accounts[i]]
  const layout = jupiterExactInLayout(data)
  requireEvidence(layout)
  const { v2, shared, authority, event } = layout
  const source = accounts[layout.source], destination = accounts[layout.destination]
  const payer = keys[0], outputMint = key(layout.outputMint)
  const buy = outputMint !== SOL_MINT
  const program = meta.postTokenBalances?.find(row => row.accountIndex === (buy ? destination : source))?.programId
  requireEvidence(program === CLASSIC_TOKEN_PROGRAM || program === TOKEN_2022)
  const inputProgram = buy ? CLASSIC_TOKEN_PROGRAM : program
  const outputProgram = buy ? program : CLASSIC_TOKEN_PROGRAM
  requireEvidence(accounts.length > event + 2 && accounts[authority] === 0 && message.isAccountWritable(source) && message.isAccountWritable(destination) &&
    key(event) === 'D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf' && key(event + 1) === JUPITER &&
    await matchesJupiterRouteAccounts(layout, data, key, i => message.isAccountWritable(accounts[i]), JUPITER, inputProgram, outputProgram))
  const inputMint = layout.inputMint !== null ? key(layout.inputMint) : buy ? SOL_MINT : meta.preTokenBalances?.find(row => row.accountIndex === source)?.mint
  requireEvidence(inputMint && inputMint !== outputMint && (buy ? inputMint === SOL_MINT : outputMint === SOL_MINT))
  const mint = buy ? outputMint : inputMint
  const [inputAta, outputAta] = await Promise.all([associated(payer, inputMint, inputProgram), associated(payer, outputMint, outputProgram)])
  requireEvidence(keys[source] === inputAta && keys[destination] === outputAta)
  const token = balanceAt(trace, buy ? destination : source, payer, mint, program)
  const args = shared ? 9 : 8
  const economics = v2 ? args : data.length - 19, plan = v2 ? args + 22 : args
  const planEnd = v2 ? data.length : economics
  requireEvidence(plan + 4 <= planEnd && economics >= 8)
  const dv = view(data), steps = dv.getUint32(plan, true)
  requireEvidence(steps > 0 && plan + 4 + steps * (v2 ? 5 : 4) <= planEnd)
  const input = dv.getBigUint64(economics, true), quote = dv.getBigUint64(economics + 8, true)
  const slippage = dv.getUint16(economics + 16, true), bps = v2 ? dv.getUint16(economics + 18, true) : dv.getUint8(economics + 18)
  requireEvidence(slippage <= 100 && bps <= 100 && quote > 0n && (!v2 || dv.getUint16(economics + 20, true) === 0))
  const wallet = new Set([0, source, destination])
  for (const row of [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])])
    if (row.owner === payer) wallet.add(row.accountIndex)
  const walletAddresses = new Set([...wallet].map(index => keys[index]))
  const transit = new Map<string, TransitAccount>()
  const volume = program === TOKEN_2022 && accounts.some(i => keys[i] === PUMP_AMM)
    ? await pumpVolumeAccount(new PublicKey(payer)) : null
  if (program === TOKEN_2022) {
    for (const row of meta.postTokenBalances ?? []) {
      if (row.owner !== payer || row.accountIndex === source || row.accountIndex === destination ||
          !accounts.includes(row.accountIndex)) continue
      const address = keys[row.accountIndex]
      requireEvidence(transit.size < 2 && row.programId === CLASSIC_TOKEN_PROGRAM &&
        row.mint !== inputMint && row.mint !== outputMint && address === await associated(payer, row.mint, CLASSIC_TOKEN_PROGRAM))
      const balance = balanceAt(trace, row.accountIndex, payer, row.mint, CLASSIC_TOKEN_PROGRAM)
      requireEvidence(balance.delta === 0n)
      transit.set(address, { mint: row.mint, decimals: balance.decimals, credit: 0n, used: false })
    }
  }
  const counterparties = new Map<number, { mint: string; decimals: number; delta: bigint }>()
  let spent = 0n, received = 0n, outputFee = 0n
  let parentProgram = '', volumeRent = 0n, volumeClosed = false
  for (const inner of route.instructions) {
    const program = keys[inner.programIdIndex]
    if (inner.stackHeight === 2) parentProgram = program
    if (program === PUMP_AMM && inner.data === CLOSE_PUMP_VOLUME) {
      requireEvidence(volumeRent > 0n && !volumeClosed && inner.stackHeight === 2 &&
        matchesPumpVolumeClose(inner.accounts.map(index => keys[index]), payer, volume))
      volumeClosed = true
    }
    if (![CLASSIC_TOKEN_PROGRAM, TOKEN_2022, PublicKey.default.toBase58()].includes(program) ||
      !inner.accounts.some(i => wallet.has(i))) continue
    if (program === PublicKey.default.toBase58()) {
      const bytes = bs58.decode(inner.data), index = inner.accounts[1]
      requireEvidence(volumeRent === 0n && volume && keys[index] === volume && accounts.includes(index) &&
        parentProgram === PUMP_AMM && inner.stackHeight === 3 && inner.accounts.length === 2 && inner.accounts[0] === 0 &&
        bytes.length === 52 && view(bytes).getUint32(0, true) === 0 && view(bytes).getBigUint64(12, true) === BigInt(PUMP_VOLUME_SIZE) &&
        new PublicKey(bytes.subarray(20)).toBase58() === PUMP_AMM && meta.preBalances[index] === 0n)
      volumeRent = view(bytes).getBigUint64(4, true)
      requireEvidence(volumeRent > 0n)
      continue
    }
    const leg = tokenLeg(inner)
    if (program === CLASSIC_TOKEN_PROGRAM && observeTransit(transit, walletAddresses, payer, {
      source: keys[leg.source], destination: keys[leg.destination], authority: keys[leg.authority],
      amount: leg.units, mint: leg.mint === null ? null : keys[leg.mint], decimals: leg.decimals,
    })) continue
    const outgoing = leg.source === source && leg.authority === 0 && !wallet.has(leg.destination)
    const incoming = leg.destination === destination && !wallet.has(leg.source) && !wallet.has(leg.authority)
    const fee = leg.source === destination && leg.authority === 0 && !wallet.has(leg.destination) && inner.stackHeight === 2
    requireEvidence(outgoing || incoming || fee)
    requireEvidence(program === (outgoing ? inputProgram : outputProgram) && (program !== TOKEN_2022 || leg.mint !== null))
    const asset = outgoing ? inputMint : outputMint, decimals = asset === SOL_MINT ? 9 : token.decimals
    requireEvidence(leg.mint === null || (keys[leg.mint] === asset && leg.decimals === decimals))
    const peer = incoming ? leg.source : leg.destination
    const previous = counterparties.get(peer)
    requireEvidence(!previous || previous.mint === asset)
    counterparties.set(peer, { mint: asset, decimals, delta: (previous?.delta ?? 0n) + (incoming ? -leg.units : leg.units) })
    if (outgoing) spent += leg.units
    else if (incoming) received += leg.units
    else outputFee += leg.units
  }
  if (volumeRent && volume) requireEvidence(meta.postBalances[keys.indexOf(volume)] === (volumeClosed ? 0n : volumeRent))
  requireEvidence([...transit.values()].every(account => account.credit === 0n))
  // In particular the user's wrapped SOL account may have closed. Its
  // counterparty still has to show the actual token movement for that leg.
  for (const [peer, expected] of counterparties) {
    const owner = meta.postTokenBalances?.find(row => row.accountIndex === peer)?.owner
    requireEvidence(owner && owner !== payer && !message.compiledInstructions.some((ix, index) =>
      index !== route.index && ix.accountKeyIndexes.includes(peer)))
    const observed = balanceAt(trace, peer, owner, expected.mint, expected.mint === inputMint ? inputProgram : outputProgram)
    requireEvidence(observed.delta === expected.delta && observed.decimals === expected.decimals)
  }
  const delivered = received - outputFee
  requireEvidence(spent === input && outputFee <= received * BigInt(bps) / 10_000n &&
    delivered >= quote * BigInt(10_000 - slippage) / 10_000n && token.delta === (buy ? delivered : -spent))
  return fill(buy, mint, token.decimals, spent, delivered)
}

// Anchor emit_cpi! prefixes followed by Pump's TradeEvent Borsh layout.
// https://github.com/pump-fun/pump-public-docs/blob/main/idl/pump.json
function pumpEvent(data: Uint8Array, buy: boolean, payer: string, mint: string, feeRecipient: string) {
  const address = (at: number) => new PublicKey(data.subarray(at, at + 32)).toBase58()
  requireEvidence(hashPrefix(data, 16) === 'e445a52e51cb9a1dbddb7fd34ee661ee' &&
    address(16) === mint && data[64] === Number(buy) && address(65) === payer && address(137) === feeRecipient)
  const dv = view(data), name = buy ? 'buy_exact_quote_in_v2' : 'sell_v2'
  requireEvidence(dv.getUint32(266, true) === name.length && new TextDecoder().decode(data.slice(270, 270 + name.length)) === name)
  const tail = 270 + name.length
  // Only the plain native curve fee schedule is attributed here. Additional
  // distributions, migrated pools or different event versions require their own reconciliation.
  requireEvidence(data.length === tail + 117 && data[tail] === 0 && dv.getUint32(tail + 33, true) === 0 &&
    [9, 25, 101, 109].every(offset => dv.getBigUint64(tail + offset, true) === 0n) && address(tail + 37) === SOL_MINT)
  const sol = dv.getBigUint64(48, true), tokens = dv.getBigUint64(56, true)
  requireEvidence(sol > 0n && tokens > 0n && dv.getBigUint64(tail + 69, true) === sol)
  return { sol, tokens, protocolFee: dv.getBigUint64(177, true), creator: address(185), creatorFee: dv.getBigUint64(225, true) }
}

async function pumpFill(trace: Trace) {
  const { accounts, data, keys, route, meta } = trace
  const kind = hashPrefix(data), buy = kind === 'c2ab1c46684d5b2f'
  requireEvidence((buy ? data.length === 25 && data[24] === 0 : kind === '5df6823ce7e940b2' && data.length === 24) &&
    accounts.length === (buy ? 27 : 26))
  const account = (at: number) => keys[accounts[at]]
  const mint = account(1), payer = keys[0], program = account(3)
  const curve = account(10), eventAccount = accounts.at(-2)!
  const pda = async (seed: string, key?: string) => (await PublicKey.findProgramAddress(
    [new TextEncoder().encode(seed), ...(key ? [new PublicKey(key).toBytes()] : [])], PUMP))[0].toBase58()
  requireEvidence(accounts[13] === 0 && mint !== SOL_MINT && account(2) === SOL_MINT && account(4) === CLASSIC_TOKEN_PROGRAM &&
    account(5) === ATA.toBase58() && [CLASSIC_TOKEN_PROGRAM, TOKEN_2022].includes(program) &&
    keys[accounts.at(-1)!] === PUMP.toBase58() && keys[eventAccount] === await pda('__event_authority') &&
    curve === await pda('bonding-curve', mint) && account(11) === await associated(curve, mint, program) &&
    account(14) === await associated(payer, mint, program))
  const events = route.instructions.filter(i => keys[i.programIdIndex] === PUMP.toBase58())
  requireEvidence(events.length === 1 && events[0].stackHeight === 2 && events[0].accounts.length === 1 && events[0].accounts[0] === eventAccount)
  const event = pumpEvent(bs58.decode(events[0].data), buy, payer, mint, account(6))
  requireEvidence(account(16) === await pda('creator-vault', event.creator))
  const token = balanceAt(trace, accounts[14], payer, mint, program)
  const pool = balanceAt(trace, accounts[11], curve, mint, program)
  requireEvidence(pool.decimals === token.decimals && pool.delta === -token.delta && token.delta === (buy ? event.tokens : -event.tokens))
  const tokenMoves = route.instructions.filter(i => [CLASSIC_TOKEN_PROGRAM, TOKEN_2022].includes(keys[i.programIdIndex]) &&
    i.accounts.some(index => index === accounts[11] || index === accounts[14]))
  requireEvidence(tokenMoves.length === 1 && keys[tokenMoves[0].programIdIndex] === program && tokenMoves[0].stackHeight === 2)
  const leg = tokenLeg(tokenMoves[0])
  requireEvidence(leg.source === accounts[buy ? 11 : 14] && leg.destination === accounts[buy ? 14 : 11] &&
    leg.authority === accounts[buy ? 10 : 13] && leg.units === event.tokens &&
    (leg.mint === null || (leg.mint === accounts[1] && leg.decimals === token.decimals)))
  // Check the identified economic counterparties. Account creation/rent,
  // extra instructions touching a counterparty or other fee layouts withhold the price.
  const parties = [accounts[10], accounts[6], accounts[16]]
  requireEvidence(new Set([0, ...parties]).size === 4 && !trace.message.compiledInstructions.some((ix, index) =>
    index !== route.index && ix.accountKeyIndexes.some(i => parties.includes(i))))
  const delta = (i: number) => meta.postBalances[i] - meta.preBalances[i]
  requireEvidence(delta(accounts[10]) === (buy ? event.sol : -event.sol) &&
    delta(accounts[6]) === event.protocolFee && delta(accounts[16]) === event.creatorFee)
  const fees = event.protocolFee + event.creatorFee
  const spent = buy ? event.sol + fees : event.tokens, delivered = buy ? event.tokens : event.sol - fees
  const dv = view(data)
  // spendable_quote_in caps the fee-inclusive buy debit; sell_v2 signs an exact token amount.
  const signedInput = dv.getBigUint64(8, true)
  requireEvidence((buy ? spent <= signedInput : spent === signedInput) && delivered >= dv.getBigUint64(16, true))
  return fill(buy, mint, token.decimals, spent, delivered)
}

async function finalizedFill(connection: Connection, response: VersionedTransactionResponse): Promise<VerifiedTradeFill | null> {
  try {
    const message = response.transaction.message, meta = response.meta
    requireEvidence(message.version === 0 && meta?.err === null && meta.innerInstructions)
    const tables = await Promise.all(message.addressTableLookups.map(async ({ accountKey }) => {
      const { context, value } = await connection.getAddressLookupTable(accountKey, { commitment: 'finalized', minContextSlot: response.slot })
      requireEvidence(value && context.slot >= response.slot && value.key.equals(accountKey))
      return value
    }))
    const resolved = message.resolveAddressTableLookups(tables)
    for (const group of ['writable', 'readonly'] as const) {
      const recorded = meta.loadedAddresses?.[group] ?? []
      requireEvidence(recorded.length === resolved[group].length && recorded.every((key, i) => key.equals(resolved[group][i])))
    }
    const keys = [...message.staticAccountKeys, ...resolved.writable, ...resolved.readonly].map(key => key.toBase58() as string)
    requireEvidence(new Set(keys).size === keys.length && meta.preBalances.length === keys.length &&
      [...meta.preBalances, ...meta.postBalances].every(n => typeof n === 'bigint' && n >= 0n && n <= U64_MAX))
    const swaps = message.compiledInstructions.map((ix, index) => ({ ix, index, program: keys[ix.programIdIndex] }))
      .filter(({ program }) => program === JUPITER || program === PUMP.toBase58())
    requireEvidence(swaps.length === 1)
    const { ix, index, program } = swaps[0], groups = meta.innerInstructions.filter(group => group.index === index)
    requireEvidence(groups.length === 1 && groups[0].instructions.length > 0 &&
      groups[0].instructions.every(i => [i.programIdIndex, ...i.accounts].every(n => Number.isSafeInteger(n) && n >= 0 && n < keys.length &&
        (ix.accountKeyIndexes.includes(n) || n === ix.programIdIndex))))
    const trace = { keys, accounts: ix.accountKeyIndexes, data: ix.data, route: groups[0], message, meta }
    return await (program === JUPITER ? jupiterFill(trace) : pumpFill(trace))
  } catch {
    return null
  }
}

export async function readFinalizedSwap(receipt: JupiterReceipt, signal: AbortSignal) {
  const connection = new Connection(solanaMainnetRpcUrl, {
    commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (input, init) => fetch(input, { ...init, signal, redirect: 'error', credentials: 'omit' }),
  })
  const [genesis, status, response] = await Promise.all([
    connection.getGenesisHash(),
    connection.getSignatureStatuses([receipt.signature], { searchTransactionHistory: true }),
    connection.getTransaction(receipt.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
  ])
  const original = status.value[0]
  if (genesis !== '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' || !response?.meta || status.value.length !== 1 ||
      !original || original.confirmationStatus !== 'finalized' || original.slot !== response.slot || status.context.slot < response.slot ||
      (original.err === null) !== (response.meta.err === null)) throw new Error('Solana could not corroborate this finalized receipt.')
  const details = await inspectFinalizedSwap(receipt, response)
  if (details.successful) details.fill = await finalizedFill(connection, response)
  signal.throwIfAborted()
  return details
}
