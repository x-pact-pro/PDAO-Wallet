import { AddressLookupTableAccount, PublicKey, TransactionMessage } from '@solana/web3.js'
import type { Connection, SimulatedTransactionResponse, TokenBalance, TransactionInstruction, VersionedTransaction } from '@solana/web3.js'
import { CLASSIC_TOKEN_PROGRAM as SPL, jupiterMessageHash, jupiterSwapToken, SOL_MINT, type JupiterIntent } from './jupiterOrder.ts'

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const SYSTEM = '11111111111111111111111111111111'
const COMPUTE = 'ComputeBudget111111111111111111111111111111'
const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const EVENT_AUTHORITY = 'D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf'

export type InspectedSwap = Readonly<{
  messageHash: string
  programs: string[]
  writableAccounts: string[]
  maxNetworkFee: bigint
  maxAccountRent: bigint
}>

type RouteAccounts = Readonly<{
  payer: string; source: string; destination: string; wsol: string
  tokenAccount: string; token: ReturnType<typeof jupiterSwapToken>
}>
type SwapRpc = Pick<Connection, 'getAddressLookupTable' | 'getMinimumBalanceForRentExemption' | 'simulateTransaction'>

// Fixed-size Swap variants from the Jupiter aggregator v6 IDL. Variants with
// variable-length fields need a separate decoder before enabling them here.
const legacySwapArgs: Record<number, number> = {
  7: 0, 17: 1, 19: 0, 26: 0, 28: 1, 38: 0, 40: 0, 46: 0, 61: 1, 67: 0, 77: 0,
}

function key(instruction: TransactionInstruction, index: number) {
  return instruction.keys[index]?.pubkey.toBase58()
}

// Legacy formats use Jupiter's jupiter-aggregator-v6 IDL. RouteV2 uses the
// fixed prefix and account order observed in unsigned Jupiter Swap V2 orders.
// Jupiter deserializes and checks the venue-specific Borsh route plan on-chain.
function inspectRoute(instruction: TransactionInstruction, intent: JupiterIntent, accounts: RouteAccounts) {
  const { data, keys } = instruction
  const discriminator = [...data.subarray(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const layouts = {
    bb64facc31c4af14: { v2: true, shared: false, authority: 0, source: 1, destination: 2, inputMint: 3, outputMint: 4, event: 8, fixed: 10 },
    e517cb977ae3ad2a: { v2: false, shared: false, authority: 1, source: 2, destination: 3, inputMint: null, outputMint: 5, event: 7, fixed: 9 },
    c1209b3341d69c81: { v2: false, shared: true, authority: 2, source: 3, destination: 6, inputMint: 7, outputMint: 8, event: 11, fixed: 13 },
  }
  const layout = layouts[discriminator as keyof typeof layouts]
  if (!layout) throw new Error('Unsupported Jupiter ExactIn route instruction. Request a new quote.')
  const { v2, shared, authority, source, destination, inputMint, outputMint, event, fixed } = layout
  if (keys.length <= fixed || key(instruction, authority) !== accounts.payer || !keys[authority].isSigner ||
      key(instruction, source) !== accounts.source || !keys[source].isWritable ||
      key(instruction, destination) !== accounts.destination || !keys[destination].isWritable ||
      (inputMint !== null && key(instruction, inputMint) !== intent.inputMint) || key(instruction, outputMint) !== intent.outputMint ||
      key(instruction, event) !== EVENT_AUTHORITY || key(instruction, event + 1) !== JUPITER ||
      (v2 ? key(instruction, 5) !== SPL || key(instruction, 6) !== SPL || ![JUPITER, accounts.destination].includes(key(instruction, 7))
        : key(instruction, 0) !== SPL || (!shared && ![JUPITER, accounts.destination].includes(key(instruction, 4)))))
    throw new Error('Jupiter route accounts do not match the reviewed wallet, mints or destination.')

  const plan = v2 ? 30 : shared ? 9 : 8
  const economics = v2 ? 8 : data.length - 19
  const end = v2 ? data.length : economics
  if (plan + 4 > end) throw new Error('Jupiter route data is truncated.')
  const steps = view.getUint32(plan, true)
  if (steps === 0 || plan + 4 + steps * (v2 ? 5 : 4) > end) throw new Error('Jupiter route plan is malformed.')
  if (!v2) {
    let offset = plan + 4
    for (let step = 0; step < steps; step++) {
      const argBytes = legacySwapArgs[data[offset]]
      if (argBytes === undefined || offset + 4 + argBytes > end || (argBytes === 1 && data[offset + 1] > 1))
        throw new Error('Unsupported venue encoding in legacy Jupiter route.')
      offset += 4 + argBytes
    }
    if (offset !== end) throw new Error('Legacy Jupiter route has unexpected trailing data.')
  }
  const amount = view.getBigUint64(economics, true)
  const quoted = view.getBigUint64(economics + 8, true)
  const slippage = view.getUint16(economics + 16, true)
  const fee = v2 ? view.getUint16(economics + 18, true) : view.getUint8(economics + 18)
  if (amount !== intent.inputAmount || quoted !== intent.quotedOutput || slippage !== intent.slippageBps ||
      quoted * BigInt(10_000 - slippage) / 10_000n < intent.minimumOutput || fee !== intent.platformFeeBps)
    throw new Error('Jupiter instruction amount, minimum output, slippage or platform fee differs from the reviewed order.')
  // RouteV2 has a further basis point field before the route plan. Wallet
  // support is limited to the observed zero value.
  if (v2 && view.getUint16(28, true) !== 0) throw new Error('Unsupported Jupiter RouteV2 surplus configuration.')
}

function inspectSimulation(
  sim: SimulatedTransactionResponse, keys: string[], accounts: RouteAccounts, intent: JupiterIntent,
  routeIndex: number, wrapped: bigint, maxNetworkFee: bigint, maxAccountRent: bigint,
) {
  if (sim.err !== null) throw new Error('Solana Mainnet simulation rejected the Jupiter order.')
  const { preBalances, postBalances, preTokenBalances, postTokenBalances, fee, innerInstructions } = sim
  if (!preBalances || !postBalances || preBalances.length !== keys.length || postBalances.length !== keys.length ||
      !preTokenBalances || !postTokenBalances || fee == null || !innerInstructions)
    throw new Error('Solana RPC did not return the account and inner-instruction evidence needed to inspect this order.')
  if (fee < 0n || fee > maxNetworkFee) throw new Error('Simulated network fee exceeds the reviewed fee ceiling.')
  const { tokenAccount, token, wsol, payer } = accounts
  const walletAccounts = new Set([payer, wsol, tokenAccount])
  function balances(rows: TokenBalance[]) {
    const byAccount = new Map<string, bigint>()
    for (const row of rows) {
      const address = keys[row.accountIndex]
      if (!address || !row.owner || !row.programId || !/^\d{1,20}$/.test(row.uiTokenAmount.amount))
        throw new Error('Solana RPC returned incomplete token account evidence.')
      if (address === tokenAccount || address === wsol) {
        if (row.owner !== payer || row.programId !== SPL ||
            row.mint !== (address === tokenAccount ? token.mint : SOL_MINT) ||
            row.uiTokenAmount.decimals !== (address === tokenAccount ? token.decimals : 9))
          throw new Error('Simulated swap token accounts do not match the reviewed wallet and mints.')
      }
      if (row.owner === accounts.payer) {
        walletAccounts.add(address)
        byAccount.set(address, BigInt(row.uiTokenAmount.amount))
      }
    }
    return byAccount
  }
  const before = balances(preTokenBalances), after = balances(postTokenBalances)
  if (!after.has(tokenAccount) || after.has(wsol)) throw new Error('Swap did not leave the reviewed token account and unwrapped SOL.')
  const lamportDelta = (address: string) => {
    const index = keys.indexOf(address)
    if (index < 0 || typeof preBalances[index] !== 'bigint' || typeof postBalances[index] !== 'bigint')
      throw new Error('Solana RPC omitted reviewed account balances.')
    return postBalances[index] - preBalances[index]
  }
  for (const address of walletAccounts) {
    if (address !== payer && address !== tokenAccount && address !== wsol &&
        (before.get(address) !== after.get(address) || lamportDelta(address) !== 0n))
      throw new Error('Simulation changed an unrelated wallet token account.')
  }

  const route = innerInstructions.find(group => group.index === routeIndex)
  if (!route || !route.instructions.length) throw new Error('Solana RPC omitted the Jupiter route instruction trace.')
  let spent = 0n, grossReceived = 0n, outputFee = 0n
  for (const inner of route.instructions) {
    const program = inner.programId.toBase58()
    if (program !== SPL && program !== TOKEN_2022 && program !== SYSTEM) continue
    if (!('parsed' in inner)) throw new Error('Simulation returned an undecoded token or system operation inside Jupiter.')
    const parsed = inner.parsed as { type?: string; info?: Record<string, unknown> }
    const info = parsed.info
    if (!info || !parsed.type) throw new Error('Simulation returned incomplete inner instruction evidence.')
    if (!Object.values(info).some(value => typeof value === 'string' && walletAccounts.has(value))) continue
    if (program !== SPL || (parsed.type !== 'transfer' && parsed.type !== 'transferChecked'))
      throw new Error('Jupiter route attempted an unexpected operation on a wallet account.')
    const { source, destination, authority } = info
    const rawAmount = parsed.type === 'transfer' ? info.amount : (info.tokenAmount as { amount?: unknown } | undefined)?.amount
    if (typeof rawAmount !== 'string' || !/^\d{1,20}$/.test(rawAmount)) throw new Error('Simulation omitted a swap transfer amount.')
    const amount = BigInt(rawAmount)
    if (source === accounts.source && authority === accounts.payer && typeof destination === 'string' && !walletAccounts.has(destination)) {
      spent += amount
    } else if (destination === accounts.destination && typeof source === 'string' && !walletAccounts.has(source) && authority !== accounts.payer) {
      grossReceived += amount
    } else if (source === accounts.destination && authority === accounts.payer && intent.feeMint === intent.outputMint &&
        inner.stackHeight === 2 && typeof destination === 'string' && !walletAccounts.has(destination)) {
      outputFee += amount
    } else {
      throw new Error('Jupiter route changed a wallet account outside the reviewed input and output.')
    }
  }
  const feeBps = BigInt(intent.platformFeeBps)
  if (outputFee > grossReceived * feeBps / 10_000n)
    throw new Error('Simulation exceeded the reviewed platform fee.')
  const received = grossReceived - outputFee
  if (spent !== intent.inputAmount || received < intent.minimumOutput) throw new Error('Simulated route transfers do not match the reviewed input and minimum output.')

  const tokenDelta = after.get(tokenAccount)! - (before.get(tokenAccount) ?? 0n)
  const tokenRent = lamportDelta(tokenAccount)
  const solDelta = lamportDelta(payer) + lamportDelta(wsol) + tokenRent + fee
  if (tokenRent < 0n || tokenRent > maxAccountRent || (before.has(tokenAccount) && tokenRent !== 0n) ||
      (intent.inputMint === SOL_MINT ? wrapped !== spent || solDelta !== -spent || tokenDelta !== received
        : tokenDelta !== -spent || solDelta !== received))
    throw new Error('Simulated wallet SOL, token amount or account rent differs from the reviewed swap.')
}

export async function inspectJupiterSwap({ connection, transaction, intent }: {
  connection: SwapRpc
  transaction: VersionedTransaction
  intent: JupiterIntent
}): Promise<InspectedSwap> {
  const message = transaction.message
  const payer = message.staticAccountKeys[0]
  if (payer?.toBase58() !== intent.payer || message.header.numRequiredSignatures !== 1 ||
      message.header.numReadonlySignedAccounts !== 0 || transaction.signatures[0]?.some(byte => byte !== 0))
    throw new Error('Swap requires one unsigned wallet fee payer matching the reviewed selection.')
  if (message.version !== 0) throw new Error('Trade requires a Solana v0 transaction.')
  if (message.addressTableLookups.length > 4) throw new Error('Swap uses too many address lookup tables.')
  const tables: AddressLookupTableAccount[] = await Promise.all(message.addressTableLookups.map(async lookup => {
    const { value } = await connection.getAddressLookupTable(lookup.accountKey, { commitment: 'confirmed' })
    if (!value?.isActive() || !value.key.equals(lookup.accountKey)) throw new Error('Swap uses an unavailable address lookup table.')
    return value
  }))
  const decompiled = TransactionMessage.decompile(message, { addressLookupTableAccounts: tables })
  const { instructions } = decompiled
  if (instructions.length > 16) throw new Error('Swap contains too many instructions.')
  const derive = async (mint: string) => (await PublicKey.findProgramAddress(
    [payer.toBytes(), new PublicKey(SPL).toBytes(), new PublicKey(mint).toBytes()], new PublicKey(ATA),
  ))[0].toBase58()
  const token = jupiterSwapToken(intent)
  const [wsol, tokenAccount] = await Promise.all([derive(SOL_MINT), derive(token.mint)])
  const accounts = { payer: intent.payer, wsol, token, tokenAccount,
    source: intent.inputMint === SOL_MINT ? wsol : tokenAccount, destination: intent.outputMint === SOL_MINT ? wsol : tokenAccount }
  const keyList = message.getAccountKeys({ addressLookupTableAccounts: tables })
  const addresses = Array.from({ length: keyList.length }, (_, index) => keyList.get(index)!.toBase58())
  const writableAccounts = addresses.filter((_, index) => message.isAccountWritable(index))
  const programs = new Set<string>(), created = new Set<string>(), compute = new Map<number, bigint>()
  let routeIndex = -1, wrapped = 0n, synced = false, closed = false
  for (const [index, instruction] of instructions.entries()) {
    const program = instruction.programId.toBase58()
    const { data, keys } = instruction
    const at = (i: number) => key(instruction, i)
    const reject = () => { throw new Error('Swap contains an unexpected setup, cleanup or compute-budget instruction.') }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    programs.add(program)
    switch (program) {
      case COMPUTE: {
        const opcode = data[0]
        if (keys.length || routeIndex >= 0 || opcode < 1 || opcode > 4 || compute.has(opcode) || data.length !== (opcode === 3 ? 9 : 5)) reject()
        const amount = opcode === 3 ? view.getBigUint64(1, true) : BigInt(view.getUint32(1, true))
        if ((opcode === 1 && (amount < 32_768n || amount > 262_144n || amount % 1024n !== 0n)) ||
            (opcode === 2 && (amount === 0n || amount > 1_400_000n)) ||
            (opcode === 4 && (amount === 0n || amount > 67_108_864n))) reject()
        compute.set(opcode, amount)
        break
      }
      case ATA: {
        const address = at(3) === SOL_MINT ? wsol : at(3) === token.mint ? tokenAccount : undefined
        if (routeIndex >= 0 || !address || created.has(address) || data.length > 1 || ![0, 1].includes(data[0] ?? 0) ||
            (keys.length !== 6 && !(keys.length === 7 && at(6) === 'SysvarRent111111111111111111111111111111111')) ||
            at(0) !== intent.payer || at(1) !== address || !keys[1]?.isWritable || at(2) !== intent.payer || at(4) !== SYSTEM || at(5) !== SPL) reject()
        created.add(address!)
        break
      }
      case SYSTEM: {
        if (routeIndex >= 0 || synced || intent.inputMint !== SOL_MINT || keys.length !== 2 || data.length !== 12 ||
            view.getUint32(0, true) !== 2 || at(0) !== intent.payer || at(1) !== wsol) reject()
        const amount = view.getBigUint64(4, true)
        if (amount === 0n) reject()
        wrapped += amount
        if (wrapped > intent.inputAmount) throw new Error('Swap wraps more SOL than the reviewed input amount.')
        break
      }
      case SPL:
        if (data.length === 1 && data[0] === 17 && keys.length === 1 && at(0) === wsol &&
            intent.inputMint === SOL_MINT && routeIndex < 0 && wrapped === intent.inputAmount && !synced) { synced = true; break }
        if (data.length === 1 && data[0] === 9 && keys.length === 3 && at(0) === wsol &&
            at(1) === intent.payer && at(2) === intent.payer && routeIndex >= 0 && !closed) { closed = true; break }
        reject()
        break
      case JUPITER:
        if (routeIndex >= 0) throw new Error('Swap must contain exactly one Jupiter ExactIn route.')
        inspectRoute(instruction, intent, accounts)
        routeIndex = index
        break
      default:
        throw new Error(`Swap contains an unapproved top-level program: ${program}`)
    }
  }
  if (routeIndex < 0 || !closed || (intent.inputMint === SOL_MINT && !synced))
    throw new Error('Swap lacks the reviewed Jupiter route or expected SOL wrapping and cleanup.')
  const price = compute.get(3) ?? 0n
  const limit = compute.get(2)
  if (price > 0n && limit === undefined) throw new Error('Swap has a compute price without an explicit compute limit.')
  const priorityFee = ((limit ?? 0n) * price + 999_999n) / 1_000_000n
  if (priorityFee > intent.maxPriorityFee) throw new Error('Swap compute fee exceeds the reviewed priority fee ceiling.')
  const maxNetworkFee = intent.maxSignatureFee + priorityFee
  const maxAccountRent = created.size ? BigInt(created.size) * await connection.getMinimumBalanceForRentExemption(165, 'confirmed') : 0n
  const simulation = await connection.simulateTransaction(transaction, { commitment: 'confirmed', sigVerify: false, innerInstructions: true })
  const lookup = simulation.value.loadedAddresses
  if (tables.length && (!lookup || [...lookup.writable, ...lookup.readonly].map(address => address.toBase58()).join(',') !== addresses.slice(message.staticAccountKeys.length).join(',')))
    throw new Error('Simulated address lookup table accounts differ from the inspected accounts.')
  inspectSimulation(simulation.value, addresses, accounts, intent, routeIndex, wrapped, maxNetworkFee, maxAccountRent)
  return { messageHash: await jupiterMessageHash(transaction), programs: [...programs], writableAccounts, maxNetworkFee, maxAccountRent }
}
