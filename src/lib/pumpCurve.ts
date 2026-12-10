import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type AccountInfoWithSpace,
  type Connection, type RpcResponseAndContext, type SimulatedTransactionResponse, type SimulateTransactionConfig } from '@solana/web3.js'
import { SOL_MINT } from './jupiterOrder'

// Fixed Pump v2 account order and discriminators from the publisher's IDL.
// https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/idl/pump.json
// v2 refuses a buy across the curve boundary with partial_fill=false.
// https://github.com/pump-fun/pump-public-docs/blob/bc35796152027d2744ca02066d305438e34b67e7/docs/SYNTHETIC_MIGRATION.md
export const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')
export const PUMP_FEES = new PublicKey('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ')
const SPL = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const TOKEN_22 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const SOL = new PublicKey(SOL_MINT)
const SYSTEM = PublicKey.default
const BUY = [194, 171, 28, 70, 104, 77, 91, 47]
const SELL = [93, 246, 130, 60, 231, 233, 64, 178]
const BS = 10_000n
const U64_MAX = (1n << 64n) - 1n
const updatedFeeRecipient = new PublicKey('2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp')
export const PUMP_SLIPPAGE_BPS = 100
// PDAO's app policy is intentionally bounded. Pump's published interface
// defines the minimum-output guard, but does not prescribe a slippage number.
export const PUMP_MAX_SLIPPAGE_BPS = 500
export const PUMP_AUTO_MIN_SLIPPAGE_BPS = 50
export const PUMP_AUTO_MAX_SLIPPAGE_BPS = 200
export const PUMP_REVIEW_MS = 25_000
const PUMP_GLOBAL_MIN_SIZE = 1_104
const PUMP_BLOCK0_TAX_OFFSET = 1_096
const PUMP_CURVE_CREATED_AT_SLOT_OFFSET = 166
const PUMP_CURVE_TAX_EXEMPT_CREATOR_OFFSET = 174
const PUMP_CURVE_CURRENT_SIZE = 206
const bytes = (text: string) => new TextEncoder().encode(text)
const pda = async (program: PublicKey, name: string, ...keys: PublicKey[]) =>
  (await PublicKey.findProgramAddress([bytes(name), ...keys.map(key => key.toBytes())], program))[0]
const associated = async (owner: PublicKey, program: PublicKey, mint: PublicKey) =>
  (await PublicKey.findProgramAddress([owner.toBytes(), program.toBytes(), mint.toBytes()], ATA))[0]
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)
const u64 = (data: Uint8Array, offset: number) => view(data).getBigUint64(offset, true)
const keyAt = (data: Uint8Array, offset: number) => new PublicKey(data.slice(offset, offset + 32))
const ceilFee = (amount: bigint, bps: bigint) => (amount * bps + BS - 1n) / BS

export type PumpSlippageBps = number
export type PumpSelection = Readonly<{ mint: string; side: 'buy' | 'sell'; amount: string; payer: string;
  slippageMode?: 'auto' | 'manual'; slippageBps?: PumpSlippageBps }>
export type PumpAmount = Readonly<{ units: bigint; decimals: number; asset: 'SOL' | 'token' }>
export type PumpQuote = Readonly<{
  selection: PumpSelection; expiresAt: number; route: string; input: PumpAmount; output: PumpAmount; minimum: PumpAmount
  slippageBps: number; priceImpactBps: number; fees: readonly Readonly<{ label: string; amount: PumpAmount }>[]
}>
export type PumpQuoteRpc = Pick<Connection, 'getMultipleAccountsInfoAndContext' | 'getLatestBlockhashAndContext' |
  'getMinimumBalanceForRentExemption' | 'getFeeForMessage'> & {
  simulateTransaction(transaction: VersionedTransaction, config: SimulateTransactionConfig): Promise<RpcResponseAndContext<SimulatedTransactionResponse>>
}
type Account = AccountInfoWithSpace<Uint8Array>

function owned(account: Account | null | undefined, owner: PublicKey, minimumSize: number, discriminator?: number[]) {
  if (!account || account.executable || !account.owner.equals(owner) || account.data.length < minimumSize ||
      discriminator?.some((byte, index) => account.data[index] !== byte)) throw new Error('The account does not match the Pump program layout.')
  return account.data
}

// Token-2022 pads the base layout to 165 bytes, then an account type and TLV records.
// Only metadata on mints and immutable ownership on ATAs are admitted.
function extensions(data: Uint8Array, size: number, type: number, fixed: ReadonlyMap<number, number | null>) {
  if (data.length === size) return
  if (data.length < 170 || data[165] !== type || data.subarray(size, 165).some(Boolean)) throw new Error('Invalid Token-2022 account layout.')
  const seen = new Set<number>()
  const reader = view(data)
  for (let offset = 166; offset < data.length;) {
    if (data.subarray(offset).every(byte => byte === 0)) return
    if (offset + 4 > data.length) throw new Error('Invalid Token-2022 extension layout.')
    const id = reader.getUint16(offset, true)
    const length = reader.getUint16(offset + 2, true)
    const expected = fixed.get(id)
    offset += 4 + length
    if (offset > data.length || expected === undefined || seen.has(id) || (expected !== null && expected !== length)) {
      throw new Error('This Token-2022 extension is unsupported.')
    }
    seen.add(id)
  }
}

export function pumpUnits(value: string, decimals: number) {
  if (!/^\d{1,20}(?:\.\d{1,18})?$/.test(value)) throw new Error('Enter a positive decimal amount.')
  const [whole, fraction = ''] = value.split('.')
  if (fraction.length > decimals) throw new Error(`This amount exceeds ${decimals} decimal places.`)
  const amount = BigInt(`${whole}${fraction.padEnd(decimals, '0')}`)
  if (amount <= 0n || amount > U64_MAX) throw new Error('The amount is outside the Solana token range.')
  return amount
}

function feeRates(data: Uint8Array, marketCap: bigint) {
  const count = view(data).getUint32(65, true)
  if (count === 0 || count > 256 || data.length < 69 + count * 40) throw new Error('Invalid Pump fee tier schedule.')
  let selected = 69
  let previous = -1n
  for (let index = 0; index < count; index++) {
    const offset = 69 + 40 * index
    const threshold = u64(data, offset) + (u64(data, offset + 8) << 64n)
    if (threshold <= previous) throw new Error('Invalid Pump fee tier order.')
    if (marketCap >= threshold) selected = offset
    previous = threshold
  }
  return { protocol: u64(data, selected + 24), creator: u64(data, selected + 32) }
}

export function quotePumpCurve(input: bigint, side: PumpSelection['side'], state: {
  virtualSol: bigint; virtualTokens: bigint; realSol: bigint; realTokens: bigint; protocol: bigint; creator: bigint; block0TaxBps?: bigint
}, slippageBps: PumpSlippageBps = PUMP_SLIPPAGE_BPS) {
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > PUMP_MAX_SLIPPAGE_BPS)
    throw new Error(`Choose a whole-number Pump price tolerance from 0 to ${PUMP_MAX_SLIPPAGE_BPS} basis points.`)
  const { virtualSol, virtualTokens, realSol, realTokens, protocol, creator, block0TaxBps = 0n } = state
  const protocolWithBlock0 = protocol + block0TaxBps
  if (input <= 0n || input > U64_MAX || virtualSol <= 0n || virtualTokens <= 0n || realTokens <= 0n ||
      protocol < 0n || creator < 0n || block0TaxBps < 0n || protocolWithBlock0 + creator >= BS) {
    throw new Error('The active Pump curve cannot quote this amount.')
  }
  let net = side === 'buy' ? input * BS / (BS + protocolWithBlock0 + creator) : input * virtualSol / (virtualTokens + input)
  if (side === 'buy') {
    const cost = net + ceilFee(net, protocolWithBlock0) + ceilFee(net, creator)
    if (cost > input) net -= cost - input
  }
  if (net <= 0n) throw new Error('The trade amount is too small.')
  const protocolFee = ceilFee(net, protocolWithBlock0)
  // Pump combines Block 0 tax with the protocol fee rate before rounding.
  // This is its incremental portion for an accurate, non-duplicated fee display.
  const block0TaxFee = protocolFee - ceilFee(net, protocol)
  const creatorFee = ceilFee(net, creator)
  const out = side === 'buy' ? (net - 1n) * virtualTokens / (virtualSol + net - 1n) : net - protocolFee - creatorFee
  if (side === 'buy' ? out >= realTokens : net > realSol) throw new Error('This trade exceeds the remaining Pump curve liquidity.')
  // Estimate impact against the curve's current marginal price, excluding the
  // Pump fee. This is a deterministic curve estimate, not a volatility feed.
  const spotOut = side === 'buy' ? net * virtualTokens / virtualSol : input * virtualSol / virtualTokens
  const curveOut = side === 'buy' ? out : net
  const priceImpactBps = spotOut > curveOut ? Number((spotOut - curveOut) * BS / spotOut) : 0
  // Round the allowed loss down to whole base units so the signed floor always meets the selected tolerance.
  const minimum = out - out * BigInt(slippageBps) / BS
  if (minimum <= 0n || out > U64_MAX) throw new Error('The trade does not have a usable minimum output.')
  return { out, minimum, protocolFee, block0TaxFee, creatorFee, priceImpactBps }
}

/** PDAO Auto policy: 0.50% base plus 0.01% per 0.1% quoted curve impact, capped at 2%. */
export function recommendPumpSlippageBps(priceImpactBps: number): PumpSlippageBps {
  if (!Number.isSafeInteger(priceImpactBps) || priceImpactBps < 0) throw new Error('Pump price impact must be a non-negative whole number of basis points.')
  return Math.min(PUMP_AUTO_MAX_SLIPPAGE_BPS,
    PUMP_AUTO_MIN_SLIPPAGE_BPS + Math.ceil(priceImpactBps / 10))
}

export async function preparePumpCurve(rpc: PumpQuoteRpc, selection: PumpSelection, signal: AbortSignal, now: () => number) {
  const expiresAt = now() + PUMP_REVIEW_MS
  signal.throwIfAborted()
  const { side, slippageBps: requestedSlippageBps = PUMP_SLIPPAGE_BPS } = selection
  const slippageMode = selection.slippageMode ?? 'manual'
  if (slippageMode !== 'auto' && slippageMode !== 'manual') throw new Error('Choose Auto or Custom Pump price protection.')
  if (slippageMode === 'auto' && selection.slippageBps !== undefined) throw new Error('Auto Pump price protection cannot include a custom tolerance.')
  if (side !== 'buy' && side !== 'sell') throw new Error('Select buy or sell.')
  const mint = new PublicKey(selection.mint), user = new PublicKey(selection.payer)
  if (mint.toBase58() !== selection.mint || user.toBase58() !== selection.payer || mint.equals(SOL) || mint.equals(SYSTEM)) {
    throw new Error('Select a canonical Pump mint and wallet address.')
  }
  const [global, curve, feeConfig, volume, globalVolume, eventAuthority, sharing] = await Promise.all([
    pda(PUMP, 'global'), pda(PUMP, 'bonding-curve', mint), pda(PUMP_FEES, 'fee_config', PUMP), pda(PUMP, 'user_volume_accumulator', user),
    pda(PUMP, 'global_volume_accumulator'), pda(PUMP, '__event_authority'), pda(PUMP_FEES, 'sharing-config', mint),
  ])
  const snapshot = await rpc.getMultipleAccountsInfoAndContext([mint, curve, global, feeConfig], 'confirmed')
  signal.throwIfAborted()
  const [mintInfo, curveInfo, globalInfo, feeInfo] = snapshot.value
  const tokenProgram = mintInfo?.owner
  if (!tokenProgram || (!tokenProgram.equals(SPL) && !tokenProgram.equals(TOKEN_22))) throw new Error('The selected mint is not an SPL token.')
  const mintData = owned(mintInfo, tokenProgram, 82)
  if ((tokenProgram.equals(SPL) && mintData.length !== 82) || mintData[45] !== 1 || mintData[44] > 18) throw new Error('This token mint layout is unsupported.')
  if (tokenProgram.equals(TOKEN_22)) extensions(mintData, 82, 1, new Map([[18, 64], [19, null]]))
  const decimals = mintData[44]
  const curveData = owned(curveInfo, PUMP, 81, [23, 183, 248, 55, 96, 216, 172, 96])
  if (curveData[48] !== 0) throw new Error('This Pump curve is complete. Choose Open in Swap to look for a pool quote.')
  if (curveData[81] || curveData[82] || curveData[124] || (curveData.length > 83 && curveData.length < 115) ||
      (curveData.length > 166 && curveData.length < PUMP_CURVE_CURRENT_SIZE)) {
    throw new Error('This Pump curve variant is unsupported.')
  }
  if (curveData.length >= 115 && ![SYSTEM, SOL].some(key => key.equals(keyAt(curveData, 83)))) {
    throw new Error('This Pump curve is not SOL-paired.')
  }
  // Pump's Global account publishes block0_tax_bps at bytes 1096..1104.
  // Read its live value instead of copying the docs' current configured value.
  const globalData = owned(globalInfo, PUMP, PUMP_GLOBAL_MIN_SIZE, [167, 232, 232, 177, 200, 108, 114, 127])
  const configuredBlock0TaxBps = u64(globalData, PUMP_BLOCK0_TAX_OFFSET)
  if (configuredBlock0TaxBps >= BS) throw new Error('Pump returned an invalid Block 0 fee rate.')
  // Publisher's rotation permits the new recipient before and after the cutoff.
  // https://github.com/pump-fun/pump-public-docs/blob/main/docs/FEE_RECIPIENT_ROTATION.md
  const feeRecipient = updatedFeeRecipient
  const buyback = keyAt(globalData, 741)
  if (feeRecipient.equals(SYSTEM) || buyback.equals(SYSTEM)) throw new Error('Pump fee recipients are unavailable.')
  const creator = keyAt(curveData, 49)
  const virtualTokens = u64(curveData, 8), virtualSol = u64(curveData, 16)
  const realTokens = u64(curveData, 24), realSol = u64(curveData, 32)
  if (virtualTokens === 0n) throw new Error('The Pump curve has no usable reserves.')
  const rate = feeRates(owned(feeInfo, PUMP_FEES, 109, [143, 52, 146, 187, 219, 123, 76, 155]),
    virtualSol * 1_000_000_000_000_000n / virtualTokens)
  const customCreatorBps = (globalData[1045] && curveData.length >= 123) ? u64(curveData, 115) : 0n
  // Older curves omit both trailing fields; Pump treats their missing values
  // as zero. Their next trade grows the account to the current 206-byte size.
  const createdAtSlot = curveData.length >= PUMP_CURVE_CREATED_AT_SLOT_OFFSET + 8
    ? u64(curveData, PUMP_CURVE_CREATED_AT_SLOT_OFFSET) : 0n
  const taxExemptCreator = curveData.length >= PUMP_CURVE_CURRENT_SIZE
    ? keyAt(curveData, PUMP_CURVE_TAX_EXEMPT_CREATOR_OFFSET) : SYSTEM
  const block0TaxBps = snapshot.context.slot <= createdAtSlot && !user.equals(taxExemptCreator)
    ? configuredBlock0TaxBps : 0n
  const amount = pumpUnits(selection.amount, side === 'buy' ? 9 : decimals)
  const curveState = {
    virtualSol, virtualTokens, realSol, realTokens, protocol: rate.protocol,
    creator: creator.equals(SYSTEM) ? 0n : customCreatorBps || rate.creator,
    block0TaxBps,
  }
  const zeroImpactQuote = quotePumpCurve(amount, side, curveState, 0)
  const slippageBps = slippageMode === 'auto'
    ? recommendPumpSlippageBps(zeroImpactQuote.priceImpactBps)
    : requestedSlippageBps
  const economics = slippageBps === 0 ? zeroImpactQuote : quotePumpCurve(amount, side, curveState, slippageBps)
  const vault = await pda(PUMP, 'creator-vault', creator)
  const [curveToken, userToken, feeQuote, buybackQuote, curveQuote, userQuote, vaultQuote, volumeQuote] = await Promise.all([
    associated(curve, tokenProgram, mint), associated(user, tokenProgram, mint), associated(feeRecipient, SPL, SOL),
    associated(buyback, SPL, SOL), associated(curve, SPL, SOL), associated(user, SPL, SOL), associated(vault, SPL, SOL), associated(volume, SPL, SOL),
  ])
  const accounts = await rpc.getMultipleAccountsInfoAndContext([userToken, curveToken], {
    commitment: 'confirmed', minContextSlot: snapshot.context.slot,
  })
  signal.throwIfAborted()
  const [userAccount, curveAccount] = accounts.value
  if (accounts.value.length !== 2) throw new Error('Solana returned an incomplete account snapshot.')
  const checkToken = (account: Account | null, owner: PublicKey) => {
    const data = owned(account, tokenProgram, 165)
    if (!keyAt(data, 0).equals(mint) || !keyAt(data, 32).equals(owner) || data[108] !== 1) throw new Error('Pump token account mint or owner mismatch.')
    if (tokenProgram.equals(TOKEN_22)) extensions(data, 165, 2, new Map([[7, 0]]))
    return u64(data, 64)
  }
  if (checkToken(curveAccount, curve) < realTokens) throw new Error('Pump curve token liquidity changed. Request a fresh quote.')
  if (userAccount) {
    if (checkToken(userAccount, user) < amount && side === 'sell') throw new Error('The wallet has insufficient tokens in its associated account.')
  } else if (side === 'sell') throw new Error('The wallet has no associated account for this token.')
  const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner })
  const instructions: TransactionInstruction[] = []
  if (!userAccount) instructions.push(new TransactionInstruction({ programId: ATA, data: Uint8Array.of(1), keys: [
    meta(user, true, true), meta(userToken, true), meta(user), meta(mint), meta(SYSTEM), meta(tokenProgram),
  ] }))
  const data = new Uint8Array(side === 'buy' ? 25 : 24)
  data.set(side === 'buy' ? BUY : SELL)
  view(data).setBigUint64(8, amount, true)
  view(data).setBigUint64(16, economics.minimum, true)
  // The final v2 buy byte is false, disabling partial fill.
  const keys = [meta(global), meta(mint), meta(SOL), meta(tokenProgram), meta(SPL), meta(ATA), meta(feeRecipient, true),
    meta(feeQuote, true), meta(buyback, true), meta(buybackQuote, true), meta(curve, true), meta(curveToken, true),
    meta(curveQuote, true), meta(user, true, true), meta(userToken, true), meta(userQuote, true), meta(vault, true),
    meta(vaultQuote, true), meta(sharing)]
  if (side === 'buy') keys.push(meta(globalVolume))
  keys.push(meta(volume, true), meta(volumeQuote, true), meta(feeConfig), meta(PUMP_FEES), meta(SYSTEM), meta(eventAuthority), meta(PUMP))
  instructions.push(new TransactionInstruction({ programId: PUMP, keys, data }))
  const latest = await rpc.getLatestBlockhashAndContext({ commitment: 'confirmed', minContextSlot: accounts.context.slot })
  const { blockhash, lastValidBlockHeight } = latest.value
  const message = new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions }).compileToV0Message()
  const transaction = new VersionedTransaction(message)
  if (transaction.serialize().length > 1232) throw new Error('The Pump transaction exceeds Solana packet size.')
  const amountIn: PumpAmount = Object.freeze({ units: amount, decimals: side === 'buy' ? 9 : decimals, asset: side === 'buy' ? 'SOL' : 'token' })
  const amountOut: PumpAmount = Object.freeze({ units: economics.out, decimals: side === 'buy' ? decimals : 9, asset: side === 'buy' ? 'token' : 'SOL' })
  const [fee, rentAta, rentVolume, rentCurve, rentVault] = await Promise.all([
    rpc.getFeeForMessage(message, { commitment: 'confirmed', minContextSlot: latest.context.slot }),
    userAccount ? 0n : rpc.getMinimumBalanceForRentExemption(tokenProgram.equals(SPL) ? 165 : 170, 'confirmed'),
    rpc.getMinimumBalanceForRentExemption(137, 'confirmed'),
    curveData.length >= PUMP_CURVE_CURRENT_SIZE ? 0n : rpc.getMinimumBalanceForRentExemption(PUMP_CURVE_CURRENT_SIZE, 'confirmed'),
    rpc.getMinimumBalanceForRentExemption(0, 'confirmed'),
  ])
  if (fee.value !== 5000n) throw new Error('Solana did not return the expected single-signature fee.')
  const maxRent = rentAta + rentVolume + rentCurve + rentVault
  if (maxRent < 0n || maxRent > 10_000_000n) throw new Error('Pump account rent exceeds the supported ceiling.')
  const feeLine = (label: string, units: bigint) => Object.freeze({ label, amount: Object.freeze({ units, decimals: 9, asset: 'SOL' as const }) })
  const quote: PumpQuote = Object.freeze({ selection: Object.freeze({ ...selection }), expiresAt, route: 'Pump.fun bonding curve',
    slippageBps, input: amountIn, output: amountOut, minimum: Object.freeze({ ...amountOut, units: economics.minimum }),
    priceImpactBps: economics.priceImpactBps,
    fees: Object.freeze([feeLine('Estimated Pump protocol fee (included)', economics.protocolFee - economics.block0TaxFee),
      ...(economics.block0TaxFee ? [feeLine('Estimated Pump Block 0 fee (included)', economics.block0TaxFee)] : []),
      feeLine('Estimated creator fee (included)', economics.creatorFee), feeLine('Solana network fee', fee.value),
      ...(maxRent ? [feeLine('Maximum account rent', maxRent)] : [])]),
  })
  const prepared = { quote, transaction, userToken, tokenProgram, blockhash, lastValidBlockHeight, slot: latest.context.slot, maxRent, networkFee: fee.value }
  await simulatePump(rpc, prepared, signal)
  if (now() >= expiresAt) throw new Error('This Pump quote expired. Request a fresh quote.')
  return prepared
}

export async function simulatePump(rpc: PumpQuoteRpc, prepared: Awaited<ReturnType<typeof preparePumpCurve>>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const { quote, transaction, userToken, tokenProgram, slot, maxRent, networkFee } = prepared
  const { value: sim } = await rpc.simulateTransaction(transaction, { sigVerify: false, commitment: 'confirmed', minContextSlot: slot })
  signal.throwIfAborted()
  if (sim.err !== null || sim.fee !== networkFee || typeof sim.preBalances?.[0] !== 'bigint' ||
      typeof sim.postBalances?.[0] !== 'bigint' || !sim.preTokenBalances || !sim.postTokenBalances) {
    throw new Error('Solana did not return a successful, inspectable Pump simulation.')
  }
  const userTokenIndex = transaction.message.staticAccountKeys.findIndex(key => key.equals(userToken))
  const tokenAmount = (rows: NonNullable<typeof sim.preTokenBalances>, required: boolean) => {
    const row = rows.find(balance => balance.accountIndex === userTokenIndex)
    if (!row && !required) return 0n
    if (!row || row.mint !== quote.selection.mint || row.owner !== quote.selection.payer || row.programId !== tokenProgram.toBase58() ||
        row.uiTokenAmount.decimals !== (quote.selection.side === 'buy' ? quote.output.decimals : quote.input.decimals) ||
        !/^\d{1,20}$/.test(row.uiTokenAmount.amount)) throw new Error('Pump simulation did not prove the selected token account balance.')
    return BigInt(row.uiTokenAmount.amount)
  }
  const buy = quote.selection.side === 'buy'
  const tokenDelta = tokenAmount(sim.postTokenBalances, true) - tokenAmount(sim.preTokenBalances, !buy)
  const solDelta = sim.postBalances[0] - sim.preBalances[0]
  if (buy ? tokenDelta < quote.minimum.units || solDelta >= 0n || -solDelta > quote.input.units + networkFee + maxRent
    : tokenDelta !== -quote.input.units || solDelta + networkFee + maxRent < quote.minimum.units) {
    throw new Error('Pump simulation did not match the reviewed input, minimum output and fee bounds.')
  }
}
