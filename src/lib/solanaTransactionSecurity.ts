import { PACKET_DATA_SIZE, PublicKey, TransactionMessage } from '@solana/web3.js'
import type { AccountInfo, Connection, SimulatedTransactionResponse, TokenBalance, TransactionInstruction, VersionedTransaction } from '@solana/web3.js'
import { CLASSIC_TOKEN_PROGRAM as SPL, jupiterMessageHash, jupiterSwapToken, readJupiterSwapMint, SOL_MINT, type JupiterIntent } from './jupiterOrder.ts'
import { TOKEN_2022_PROGRAM as TOKEN_2022 } from './swapMint.ts'
import { PDAO_JUPITER_FEE_BPS, pdaoJupiterFeeAccount, PDAO_SOLANA_TREASURY } from './jupiterPlatformFee.ts'
import { jupiterExactInLayout, matchesJupiterRouteAccounts } from './jupiterRoute.ts'
import { assertEmptyPumpVolumeTokenBalances, CLOSE_PUMP_VOLUME, emptyPumpVolumeCloseEvent, emptyPumpVolumeRefund, matchesPumpVolumeClose, observeTransit, PUMP_AMM, PUMP_VOLUME_SIZE, pumpVolumeAccount, UnsupportedJupiterRouteShape, type TransitAccount } from './jupiterTransit.ts'

const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const SYSTEM = '11111111111111111111111111111111'
const COMPUTE = 'ComputeBudget111111111111111111111111111111'
import { JUPITER_SWAP_PROGRAM as JUPITER, JupiterInstructionReviewError, JupiterSimulationError } from './jupiterSimulationError.ts'
const EVENT_AUTHORITY = 'D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf'
const V0_ACCOUNT_LOCK_LIMIT = 64

export type InspectedSwap = Readonly<{
  messageHash: string
  programs: string[]
  writableAccounts: string[]
  maxNetworkFee: bigint
  maxAccountRent: bigint
  reclaimedAccountRent?: bigint
}>

type RouteAccounts = Readonly<{
  payer: string; source: string; destination: string; wsol: string
  endpoints: Map<string, { address: string; token: ReturnType<typeof jupiterSwapToken> }>
  fee: Awaited<ReturnType<typeof pdaoJupiterFeeAccount>> | null
  transit: Map<string, TransitAccount>; volume: string | null
  volumeSnapshot: AccountInfo<Uint8Array> | null
}>
type SwapRpc = Pick<Connection, 'getAccountInfo' | 'getAddressLookupTable' | 'getMinimumBalanceForRentExemption' | 'simulateTransaction'> &
  Partial<Pick<Connection, 'getTokenAccountsByOwner'>>

// Fixed-size Swap variants from the Jupiter aggregator v6 IDL. Variants with
// variable-length fields need a separate decoder before enabling them here.
const legacySwapArgs: Record<number, number> = {
  7: 0, 17: 1, 19: 0, 26: 0, 28: 1, 38: 0, 40: 0, 46: 0, 61: 1, 67: 0, 77: 0,
}

function key(instruction: TransactionInstruction, index: number) {
  return instruction.keys[index]?.pubkey.toBase58()
}

// Jupiter deserializes and checks the venue-specific Borsh route plan on-chain.
async function inspectRoute(instruction: TransactionInstruction, intent: JupiterIntent, accounts: RouteAccounts) {
  const { data, keys } = instruction
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const layout = jupiterExactInLayout(data)
  if (!layout) throw new Error('Unsupported Jupiter ExactIn route instruction. Request a new quote.')
  const { v2, shared, authority, source, destination, inputMint, outputMint, event } = layout
  if (keys.length <= event + 2 || key(instruction, authority) !== accounts.payer || !keys[authority].isSigner ||
      key(instruction, source) !== accounts.source || !keys[source].isWritable ||
      key(instruction, destination) !== accounts.destination || !keys[destination].isWritable ||
      (inputMint !== null && key(instruction, inputMint) !== intent.inputMint) || key(instruction, outputMint) !== intent.outputMint ||
      key(instruction, event) !== EVENT_AUTHORITY || key(instruction, event + 1) !== JUPITER ||
      !await matchesJupiterRouteAccounts(layout, data, i => key(instruction, i), i => keys[i].isWritable, JUPITER,
        intent.inputMint === SOL_MINT ? SPL : accounts.endpoints.get(intent.inputMint)!.token.program,
        intent.outputMint === SOL_MINT ? SPL : accounts.endpoints.get(intent.outputMint)!.token.program))
    throw new Error('Jupiter route accounts do not match the reviewed wallet, mints or destination.')

  const args = shared ? 9 : 8
  const plan = v2 ? args + 22 : args
  const economics = v2 ? args : data.length - 19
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
  if (intent.platformFeeBps === PDAO_JUPITER_FEE_BPS &&
      (!accounts.fee || intent.feeMint !== intent.outputMint || accounts.fee.mint !== intent.outputMint))
    throw new Error('The encoded route does not match PDAO\'s reviewed output-token fee.')
  // RouteV2 has a further basis point field before the route plan. Wallet
  // support is limited to the observed zero value.
  if (v2 && view.getUint16(economics + 20, true) !== 0) throw new Error('Unsupported Jupiter RouteV2 surplus configuration.')
}

function inspectSimulation(
  sim: SimulatedTransactionResponse, keys: string[], accounts: RouteAccounts, intent: JupiterIntent,
  routeIndex: number, wrapped: bigint, maxNetworkFee: bigint, maxAccountRent: bigint,
  created: Set<string>, classicRent: bigint, extendedRent: bigint, volumeRent: bigint,
) {
  const { preBalances, postBalances, preTokenBalances, postTokenBalances, fee, innerInstructions } = sim
  if (!preBalances || !postBalances || preBalances.length !== keys.length || postBalances.length !== keys.length ||
      !preTokenBalances || !postTokenBalances || fee == null || !innerInstructions)
    throw new Error('Solana RPC did not return the account and inner-instruction evidence needed to inspect this order.')
  if (fee < 0n || fee > maxNetworkFee) throw new Error('Simulated network fee exceeds the reviewed fee ceiling.')
  const { endpoints, wsol, payer, transit, volume } = accounts
  const endpointAccounts = new Map([...endpoints.values()].map(endpoint => [endpoint.address, endpoint.token]))
  const walletAccounts = new Set([payer, wsol, ...endpointAccounts.keys()])
  function balances(rows: TokenBalance[]) {
    const byAccount = new Map<string, bigint>()
    for (const row of rows) {
      const address = keys[row.accountIndex]
      if (!address || !row.owner || !row.programId || !/^\d{1,20}$/.test(row.uiTokenAmount.amount))
        throw new Error('Solana RPC returned incomplete token account evidence.')
      const endpoint = endpointAccounts.get(address)
      if (endpoint || address === wsol) {
        const expectedMint = endpoint?.mint ?? SOL_MINT
        const expectedProgram = endpoint?.program ?? SPL
        const expectedDecimals = endpoint?.decimals ?? 9
        if (byAccount.has(address) || row.owner !== payer || row.programId !== expectedProgram ||
            row.mint !== expectedMint || row.uiTokenAmount.decimals !== expectedDecimals)
          throw new Error('Simulated swap token accounts do not match the reviewed wallet and mints.')
      }
      const intermediate = transit.get(address)
      if (intermediate && (byAccount.has(address) || row.owner !== payer || row.programId !== SPL ||
          row.mint !== intermediate.mint || row.uiTokenAmount.decimals !== intermediate.decimals))
        throw new Error('Simulated intermediate token account differs from its canonical wallet ATA.')
      if (accounts.fee && address === accounts.fee.address &&
          (byAccount.has(address) || row.owner !== PDAO_SOLANA_TREASURY || row.programId !== accounts.fee.tokenProgram ||
            row.mint !== accounts.fee.mint || row.uiTokenAmount.decimals !== (accounts.fee.mint === SOL_MINT ? 9 :
              jupiterSwapToken(intent, accounts.fee.mint).decimals)))
        throw new Error('Simulated PDAO fee account does not match the reviewed treasury, mint and token program.')
      if (accounts.fee && address === accounts.fee.address) {
        byAccount.set(address, BigInt(row.uiTokenAmount.amount))
        continue
      }
      if (row.owner === accounts.payer) {
        walletAccounts.add(address)
        byAccount.set(address, BigInt(row.uiTokenAmount.amount))
      }
    }
    return byAccount
  }
  const before = balances(preTokenBalances), after = balances(postTokenBalances)
  if ([...endpoints.keys()].some(mint => !after.has(endpoints.get(mint)!.address)) ||
      ([intent.inputMint, intent.outputMint].includes(SOL_MINT) ? after.has(wsol) : before.get(wsol) !== after.get(wsol)))
    throw new Error('Swap did not leave the reviewed token accounts and native SOL in the expected state.')
  const lamportDelta = (address: string) => {
    const index = keys.indexOf(address)
    if (index < 0 || typeof preBalances[index] !== 'bigint' || typeof postBalances[index] !== 'bigint')
      throw new Error('Solana RPC omitted reviewed account balances.')
    return postBalances[index] - preBalances[index]
  }
  for (const address of walletAccounts) {
    if (address !== payer && !endpointAccounts.has(address) && address !== wsol && !transit.has(address) &&
        (before.get(address) !== after.get(address) || lamportDelta(address) !== 0n))
      throw new Error('Simulation changed an unrelated wallet token account.')
  }

  const route = innerInstructions.find(group => group.index === routeIndex)
  if (!route || !route.instructions.length) throw new Error('Solana RPC omitted the Jupiter route instruction trace.')
  let spent = 0n, grossReceived = 0n, outputFee = 0n, intermediateRent = 0n, paidVolumeRent = 0n, refundedVolumeRent = 0n
  let parentProgram = '', volumeClosed = false
  for (const [innerIndex, inner] of route.instructions.entries()) {
    const program = inner.programId.toBase58()
    if (inner.stackHeight === 2) parentProgram = program
    if (program === PUMP_AMM && 'data' in inner && inner.data === CLOSE_PUMP_VOLUME) {
      if (inner.stackHeight !== 2 || volumeClosed || !matchesPumpVolumeClose(inner.accounts.map(key => key.toBase58()), payer, volume))
        throw new Error('Pump AMM tried to close an unreviewed volume account.')
      if (!paidVolumeRent) {
        const index = volume ? keys.indexOf(volume) : -1
        if (!accounts.volumeSnapshot)
          throw new UnsupportedJupiterRouteShape('This route closes an existing Pump AMM volume account.')
        refundedVolumeRent = emptyPumpVolumeRefund(accounts.volumeSnapshot, payer, preBalances[index], postBalances[index])
        const event = route.instructions[innerIndex + 1]
        if (!event || event.programId.toBase58() !== PUMP_AMM || event.stackHeight !== 3 || !('data' in event) ||
            event.accounts.length !== 1 || event.accounts[0].toBase58() !== inner.accounts[2].toBase58() ||
            !emptyPumpVolumeCloseEvent(event.data, payer))
          throw new Error('Pump AMM did not prove an empty volume account at closure.')
      }
      volumeClosed = true
    }
    if (program !== SPL && program !== TOKEN_2022 && program !== SYSTEM) continue
    if (!('parsed' in inner)) throw new Error('Simulation returned an undecoded token or system operation inside Jupiter.')
    const parsed = inner.parsed as { type?: string; info?: Record<string, unknown> }
    const info = parsed.info
    if (!info || !parsed.type) throw new Error('Simulation returned incomplete inner instruction evidence.')
    if (!Object.values(info).some(value => typeof value === 'string' && walletAccounts.has(value))) continue
    if (program === SYSTEM && parsed.type === 'createAccount' && parentProgram === PUMP_AMM && inner.stackHeight === 3 &&
        volume && info.source === payer && info.newAccount === volume && info.owner === PUMP_AMM &&
        (info.space === PUMP_VOLUME_SIZE || info.space === BigInt(PUMP_VOLUME_SIZE)) && volumeRent > 0n &&
        (info.lamports === volumeRent || info.lamports === Number(volumeRent)) && paidVolumeRent === 0n &&
        preBalances[keys.indexOf(volume)] === 0n) {
      paidVolumeRent = volumeRent
      continue
    }
    const { source, destination, authority } = info
    const sourceToken = typeof source === 'string' ? endpointAccounts.get(source) : undefined
    const destinationToken = typeof destination === 'string' ? endpointAccounts.get(destination) : undefined
    const endpointToken = sourceToken ?? destinationToken
    if ((program !== SPL && program !== endpointToken?.program) || (parsed.type !== 'transfer' && parsed.type !== 'transferChecked'))
      throw new Error('Jupiter route attempted an unexpected operation on a wallet account.')
    const checkedDecimals = (info.tokenAmount as { decimals?: unknown } | undefined)?.decimals
    if (program !== (endpointToken?.program ?? SPL) || (program === TOKEN_2022 &&
        (parsed.type !== 'transferChecked' || info.mint !== endpointToken?.mint ||
          (checkedDecimals !== endpointToken?.decimals && checkedDecimals !== BigInt(endpointToken!.decimals)))))
      throw new Error('Simulated transfer program or mint differs from the reviewed swap.')
    const rawAmount = parsed.type === 'transfer' ? info.amount : (info.tokenAmount as { amount?: unknown } | undefined)?.amount
    if (typeof rawAmount !== 'string' || !/^\d{1,20}$/.test(rawAmount)) throw new Error('Simulation omitted a swap transfer amount.')
    const amount = BigInt(rawAmount)
    if (typeof source !== 'string' || typeof destination !== 'string' || typeof authority !== 'string')
      throw new Error('Simulation omitted a transfer account.')
    if (program === SPL && observeTransit(transit, walletAccounts, payer, {
      source, destination, authority, amount, mint: parsed.type === 'transfer' ? null : String(info.mint),
      decimals: typeof checkedDecimals === 'number' || typeof checkedDecimals === 'bigint' ? Number(checkedDecimals) : null,
    })) continue
    if (source === accounts.source && authority === accounts.payer && typeof destination === 'string' && !walletAccounts.has(destination)) {
      spent += amount
    } else if (destination === accounts.destination && typeof source === 'string' && !walletAccounts.has(source) && authority !== accounts.payer) {
      grossReceived += amount
    } else if (source === accounts.destination && authority === accounts.payer && intent.feeMint === intent.outputMint &&
        inner.stackHeight === 2 && typeof destination === 'string' && !walletAccounts.has(destination) &&
        (!accounts.fee || destination === accounts.fee.address)) {
      outputFee += amount
    } else {
      throw new Error('Jupiter route changed a wallet account outside the reviewed input and output.')
    }
  }
  if (paidVolumeRent && volume && lamportDelta(volume) !== (volumeClosed ? 0n : paidVolumeRent))
    throw new Error('The Pump AMM volume rent or refund differs from its account balance.')
  for (const [address, account] of transit) {
    if (!account.used && !created.has(address) && !before.has(address) && !after.has(address)) continue
    const rent = lamportDelta(address)
    if (!account.used || account.credit !== 0n || !after.has(address) ||
        after.get(address) !== (before.get(address) ?? 0n) ||
        (before.has(address) ? rent !== 0n : !created.has(address) || rent !== classicRent || preBalances[keys.indexOf(address)] !== 0n))
      throw new Error('Jupiter changed a wallet intermediate balance or its account rent.')
    intermediateRent += rent
  }
  const feeBps = BigInt(intent.platformFeeBps)
  if (outputFee > grossReceived * feeBps / 10_000n ||
      (accounts.fee && (outputFee === 0n || grossReceived * feeBps / 10_000n === 0n ||
        outputFee !== grossReceived * feeBps / 10_000n ||
        (after.get(accounts.fee.address) ?? 0n) - (before.get(accounts.fee.address) ?? 0n) !== outputFee)))
    throw new Error('Simulation exceeded the reviewed platform fee.')
  const received = grossReceived - outputFee
  if (spent !== intent.inputAmount || received < intent.minimumOutput) throw new Error('Simulated route transfers do not match the reviewed input and minimum output.')

  let endpointRent = 0n
  for (const [mint, endpoint] of endpoints) {
    const delta = after.get(endpoint.address)! - (before.get(endpoint.address) ?? 0n)
    const rent = lamportDelta(endpoint.address)
    if (rent < 0n || (before.has(endpoint.address) && rent !== 0n) ||
        (mint === intent.inputMint && delta !== -spent) || (mint === intent.outputMint && delta !== received))
      throw new Error('Simulated input or output token balance differs from the reviewed swap.')
    endpointRent += rent
  }
  let feeRent = 0n
  if (accounts.fee && created.has(accounts.fee.address)) {
    const index = keys.indexOf(accounts.fee.address)
    const beforeLamports = preBalances[index], rent = lamportDelta(accounts.fee.address)
    const feeAtaRent = accounts.fee.tokenProgram === TOKEN_2022 ? extendedRent : classicRent
    if (index < 0 || beforeLamports === undefined || beforeLamports < 0n ||
        (beforeLamports === 0n ? rent !== feeAtaRent : rent !== 0n))
      throw new Error('PDAO fee-account rent differs from the reviewed token setup.')
    feeRent = rent
  }
  const totalRent = endpointRent + intermediateRent + feeRent + (volumeClosed ? 0n : paidVolumeRent)
  // A refund must not offset an unauthorized extra wallet debit.
  const solDelta = lamportDelta(payer) + lamportDelta(wsol) + totalRent + fee - refundedVolumeRent
  const expectedSolDelta = intent.inputMint === SOL_MINT ? -spent : intent.outputMint === SOL_MINT ? received : 0n
  if (totalRent > maxAccountRent ||
      (intent.inputMint === SOL_MINT && wrapped !== spent) ||
      (intent.inputMint !== SOL_MINT && intent.outputMint !== SOL_MINT && wrapped !== 0n) ||
      solDelta !== expectedSolDelta)
    throw new Error('Simulated wallet SOL, token amount or account rent differs from the reviewed swap.')
  return refundedVolumeRent
}

export async function inspectJupiterSwap({ connection, transaction, intent, allowEmptyPumpVolumeClose = false }: {
  connection: SwapRpc
  transaction: VersionedTransaction
  intent: JupiterIntent & { excludePumpAmm?: true }
  allowEmptyPumpVolumeClose?: boolean
}): Promise<InspectedSwap> {
  const message = transaction.message
  const payer = message.staticAccountKeys[0]
  if (payer?.toBase58() !== intent.payer || message.header.numRequiredSignatures !== 1 ||
      message.header.numReadonlySignedAccounts !== 0 || transaction.signatures.length !== 1 || transaction.signatures[0].some(byte => byte !== 0))
    throw new Error('Swap requires one unsigned wallet fee payer matching the reviewed selection.')
  if (message.version !== 0) throw new Error('Trade requires a Solana v0 transaction.')
  if (transaction.serialize().length > PACKET_DATA_SIZE) throw new Error('Jupiter transaction exceeds Solana packet size.')
  if (message.staticAccountKeys.length + message.numAccountKeysFromLookups > V0_ACCOUNT_LOCK_LIMIT)
    throw new Error('Swap exceeds the Solana v0 limit of 64 account locks.')
  if (message.addressTableLookups.some(lookup => !lookup.writableIndexes.length && !lookup.readonlyIndexes.length))
    throw new Error('Swap contains an empty address table lookup.')
  const tables = await Promise.all(message.addressTableLookups.map(async lookup => {
    const { value } = await connection.getAddressLookupTable(lookup.accountKey, { commitment: 'confirmed' })
    if (!value?.isActive() || !value.key.equals(lookup.accountKey)) throw new Error('Swap uses an unavailable address lookup table.')
    return value
  }))
  const accountKeysFromLookups = message.resolveAddressTableLookups(tables)
  const decompiled = TransactionMessage.decompile(message, { accountKeysFromLookups })
  const { instructions } = decompiled
  if (instructions.length > 16) throw new Error('Swap contains too many instructions.')
  const derive = async (mint: string, program: string) => (await PublicKey.findProgramAddress(
    [payer.toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes()], new PublicKey(ATA),
  ))[0].toBase58()
  const endpoints = new Map<string, { address: string; token: ReturnType<typeof jupiterSwapToken> }>()
  for (const mint of [intent.inputMint, intent.outputMint]) {
    if (mint === SOL_MINT) continue
    const token = jupiterSwapToken(intent, mint)
    const current = await readJupiterSwapMint(connection, mint)
    if (current.program !== token.program || current.decimals !== token.decimals)
      throw new Error('A reviewed token mint changed. Request a fresh quote.')
    endpoints.set(mint, { address: await derive(mint, token.program), token })
  }
  const feeTokenProgram = intent.outputMint === SOL_MINT ? SPL : jupiterSwapToken(intent, intent.outputMint).program
  const fee = intent.platformFeeBps === PDAO_JUPITER_FEE_BPS
    ? await pdaoJupiterFeeAccount(intent.outputMint, feeTokenProgram) : null
  if (fee && (intent.feeMint !== intent.outputMint || intent.feeAccount !== fee.address))
    throw new Error('PDAO fee terms do not match the configured treasury token account.')
  const wsol = await derive(SOL_MINT, SPL)
  const keyList = message.getAccountKeys({ accountKeysFromLookups })
  const addresses = Array.from({ length: keyList.length }, (_, index) => keyList.get(index)!.toBase58())
  if (intent.excludePumpAmm && addresses.some(address => address === PUMP_AMM))
    throw new Error('The alternate transaction still includes Pump AMM.')
  if (new Set(addresses).size !== addresses.length) throw new Error('Swap contains duplicate resolved account keys.')
  const writableAccounts = addresses.filter((_, index) => message.isAccountWritable(index))
  const route = instructions.find(ix => ix.programId.toBase58() === JUPITER)
  const writableRouteKey = (address: string) => route?.keys.some(k => k.pubkey.toBase58() === address && k.isWritable)
  const transit = new Map<string, TransitAccount>()
  await Promise.all((intent.intermediateMints ?? []).map(async mint => {
    const address = await derive(mint, SPL)
    if (!writableRouteKey(address)) {
      if (writableRouteKey(await derive(mint, TOKEN_2022)))
        throw new UnsupportedJupiterRouteShape('This route uses a Token-2022 intermediate wallet account.')
      return // Shared Jupiter custody does not touch a wallet ATA.
    }
    const current = await readJupiterSwapMint(connection, mint)
    if (current.program !== SPL) throw new Error('Unsupported intermediate token program.')
    transit.set(address, { mint, decimals: current.decimals, credit: 0n, used: false })
  }))
  const derivedVolume = [...endpoints.values()].some(endpoint => endpoint.token.program === TOKEN_2022) &&
    route?.keys.some(k => k.pubkey.toBase58() === PUMP_AMM)
    ? await pumpVolumeAccount(payer) : null
  const volume = derivedVolume && writableRouteKey(derivedVolume) ? derivedVolume : null
  const volumeSnapshot = allowEmptyPumpVolumeClose && volume ? await connection.getAccountInfo(new PublicKey(volume), 'confirmed') : null
  const accounts = { payer: intent.payer, wsol, endpoints, fee, transit, volume, volumeSnapshot,
    source: intent.inputMint === SOL_MINT ? wsol : endpoints.get(intent.inputMint)!.address,
    destination: intent.outputMint === SOL_MINT ? wsol : endpoints.get(intent.outputMint)!.address }
  const programs = new Set<string>(), created = new Set<string>(), compute = new Map<number, bigint>()
  let routeIndex = -1, wrapped = 0n, synced = false, closed = false
  for (const [index, instruction] of instructions.entries()) {
    const program = instruction.programId.toBase58()
    const { data, keys } = instruction
    const at = (i: number) => key(instruction, i)
    const reject = (category: JupiterInstructionReviewError['category']) => { throw new JupiterInstructionReviewError(index, category) }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    programs.add(program)
    switch (program) {
      case COMPUTE: {
        const opcode = data[0]
        if (keys.length || routeIndex >= 0 || opcode < 1 || opcode > 4 || compute.has(opcode) || data.length !== (opcode === 3 ? 9 : 5)) reject('compute-budget')
        const amount = opcode === 3 ? view.getBigUint64(1, true) : BigInt(view.getUint32(1, true))
        if ((opcode === 1 && (amount < 32_768n || amount > 262_144n || amount % 1024n !== 0n)) ||
            (opcode === 2 && (amount === 0n || amount > 1_400_000n)) ||
            (opcode === 4 && (amount === 0n || amount > 67_108_864n))) reject('compute-budget')
        compute.set(opcode, amount)
        break
      }
      case ATA: {
        const endpoint = endpoints.get(at(3))
        const intermediateAddress = transit.get(at(1))?.mint === at(3) ? at(1) : undefined
        const feeAta = Boolean(accounts.fee && at(1) === accounts.fee.address && at(2) === accounts.fee.owner &&
          at(3) === accounts.fee.mint && at(5) === accounts.fee.tokenProgram)
        const address = feeAta ? accounts.fee!.address : at(3) === SOL_MINT ? wsol : endpoint?.address ?? intermediateAddress
        const owner = feeAta ? accounts.fee!.owner : intent.payer
        const tokenProgram = feeAta ? accounts.fee!.tokenProgram : endpoint?.token.program ?? SPL
        if (routeIndex >= 0 || !address || created.has(address) || data.length > 1 || ![0, 1].includes(data[0] ?? 0) ||
            (keys.length !== 6 && !(keys.length === 7 && at(6) === 'SysvarRent111111111111111111111111111111111')) ||
            at(0) !== intent.payer || at(1) !== address || !keys[1]?.isWritable || at(2) !== owner || at(4) !== SYSTEM ||
            at(5) !== tokenProgram || (feeAta && data[0] !== 1)) reject('token-account-setup')
        created.add(address!)
        break
      }
      case SYSTEM: {
        if (routeIndex >= 0 || synced || intent.inputMint !== SOL_MINT || keys.length !== 2 || data.length !== 12 ||
            view.getUint32(0, true) !== 2 || at(0) !== intent.payer || at(1) !== wsol) reject('sol-wrapping')
        const amount = view.getBigUint64(4, true)
        if (amount === 0n) reject('sol-wrapping')
        wrapped += amount
        if (wrapped > intent.inputAmount) throw new Error('Swap wraps more SOL than the reviewed input amount.')
        break
      }
      case SPL:
        if (data.length === 1 && data[0] === 17 && keys.length === 1 && at(0) === wsol &&
            intent.inputMint === SOL_MINT && routeIndex < 0 && wrapped === intent.inputAmount && !synced) { synced = true; break }
        if (data.length === 1 && data[0] === 9 && keys.length === 3 && at(0) === wsol &&
            at(1) === intent.payer && at(2) === intent.payer && routeIndex >= 0 && !closed &&
            [intent.inputMint, intent.outputMint].includes(SOL_MINT)) { closed = true; break }
        reject(data[0] === 17 ? 'token-sync' : data[0] === 9 ? 'token-cleanup' : 'token-operation')
        break
      case JUPITER:
        if (routeIndex >= 0) throw new Error('Swap must contain exactly one Jupiter ExactIn route.')
        await inspectRoute(instruction, intent, accounts)
        routeIndex = index
        break
      default:
        throw new Error(`Swap contains an unapproved top-level program: ${program}`)
    }
  }
  const swapsSol = [intent.inputMint, intent.outputMint].includes(SOL_MINT)
  if (routeIndex < 0 || (swapsSol && !closed) || (intent.inputMint === SOL_MINT && !synced) ||
      (accounts.fee && !created.has(accounts.fee.address)))
    throw new Error('Swap lacks the reviewed Jupiter route or expected SOL wrapping and cleanup.')
  const price = compute.get(3) ?? 0n
  const limit = compute.get(2)
  if (price > 0n && limit === undefined) throw new Error('Swap has a compute price without an explicit compute limit.')
  const priorityFee = ((limit ?? 0n) * price + 999_999n) / 1_000_000n
  if (priorityFee > intent.maxPriorityFee) throw new Error('Swap compute fee exceeds the reviewed priority fee ceiling.')
  const maxNetworkFee = intent.maxSignatureFee + priorityFee
  // The associated account program adds ImmutableOwner to a Token-2022 ATA.
  const extended = [...endpoints.values()].filter(endpoint => endpoint.token.program === TOKEN_2022 && created.has(endpoint.address)).length +
    (accounts.fee?.tokenProgram === TOKEN_2022 && created.has(accounts.fee.address) ? 1 : 0)
  const classic = created.size - extended
  const [classicRent, extendedRent, volumeRent] = await Promise.all([
    classic ? connection.getMinimumBalanceForRentExemption(165, 'confirmed') : 0n,
    extended ? connection.getMinimumBalanceForRentExemption(170, 'confirmed') : 0n,
    volume ? connection.getMinimumBalanceForRentExemption(PUMP_VOLUME_SIZE, 'confirmed') : 0n,
  ])
  const maxAccountRent = BigInt(classic) * classicRent + BigInt(extended) * extendedRent + volumeRent
  const simulation = await connection.simulateTransaction(transaction, { commitment: 'confirmed', sigVerify: false, innerInstructions: true })
  if (simulation.value.err !== null)
    throw new JupiterSimulationError(simulation.value.err, simulation.value.logs, routeIndex, intent.slippageBps)
  const lookup = simulation.value.loadedAddresses
  for (const role of ['writable', 'readonly'] as const) {
    const expected = accountKeysFromLookups[role], simulated = lookup?.[role] ?? []
    if (expected.length !== simulated.length || expected.some((key, i) => !key.equals(simulated[i])))
      throw new Error('Simulated address lookup table accounts differ from the inspected accounts.')
  }
  const reclaimedAccountRent = inspectSimulation(simulation.value, addresses, accounts, intent, routeIndex, wrapped, maxNetworkFee, maxAccountRent,
    created, classicRent, extendedRent, volumeRent)
  if (reclaimedAccountRent && volume) {
    if (!connection.getTokenAccountsByOwner) throw new Error('Pump AMM cashback account evidence is unavailable.')
    await assertEmptyPumpVolumeTokenBalances({ getTokenAccountsByOwner: connection.getTokenAccountsByOwner.bind(connection) }, volume)
  }
  return { messageHash: await jupiterMessageHash(transaction), programs: [...programs], writableAccounts, maxNetworkFee, maxAccountRent,
    ...(reclaimedAccountRent ? { reclaimedAccountRent } : {}) }
}
