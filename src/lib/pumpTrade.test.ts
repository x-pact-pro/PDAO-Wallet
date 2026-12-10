import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import { PublicKey, TransactionMessage, VersionedTransaction, type AccountInfoWithSpace, type Connection, type TransactionError } from '@solana/web3.js'
import bs58 from 'bs58'
import { expect, it, vi } from 'vitest'
import { bytesToNativeBase64 } from './nativeSend'
import { PUMP, PUMP_FEES, PUMP_AUTO_MAX_SLIPPAGE_BPS, PUMP_MAX_SLIPPAGE_BPS,
  pumpUnits, quotePumpCurve, recommendPumpSlippageBps, type PumpSelection, type PumpSlippageBps } from './pumpCurve'
import { createPumpTradeAdapter, describePumpPriceReview } from './pumpTrade'
import { SOL_MINT } from './jupiterOrder'
import type { PreparedSolanaTransaction } from './walletVault'

const key = (fill: number) => new PublicKey(new Uint8Array(32).fill(fill))
const mint = key(33), token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const hash = (fill: number) => bs58.encode(key(fill).toBytes()) as Parameters<Connection['isBlockhashValid']>[0]
const blockhash = hash(11)
const feeWallet = '2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp'
const seed = new Uint8Array(32).fill(19)
const signal = new AbortController().signal
const setU64 = (target: Uint8Array, offset: number, value: bigint) => new DataView(target.buffer).setBigUint64(offset, value, true)
const account = (owner: PublicKey, data: Uint8Array): AccountInfoWithSpace<Uint8Array> =>
  ({ owner, data, executable: false, lamports: 100_000_000n, rentEpoch: 0n, space: BigInt(data.length) })
const tokenAccount = (owner: PublicKey) => {
  const data = new Uint8Array(165)
  data.set(mint.toBytes(), 0); data.set(owner.toBytes(), 32); data[108] = 1
  setU64(data, 64, 900_000_000_000_000n)
  return account(token, data)
}
const state = { virtualTokens: 1_000_000_000_000_000n, virtualSol: 30_000_000_000n,
  realTokens: 800_000_000_000_000n, realSol: 10_000_000_000n, protocol: 100n, creator: 25n }

async function fixture({ side = 'buy', slippageMode = 'manual', slippageBps, missingAta = false, simulatedMismatch = false,
  maliciousOwner = false, complete = false, block0TaxBps = 0n, createdAtSlot = 0n, taxExemptCreator = false, legacyCurve = false }:
  { side?: PumpSelection['side']; slippageMode?: 'auto' | 'manual'; slippageBps?: PumpSlippageBps; missingAta?: boolean;
    simulatedMismatch?: boolean; maliciousOwner?: boolean; complete?: boolean; block0TaxBps?: bigint;
    createdAtSlot?: bigint; taxExemptCreator?: boolean; legacyCurve?: boolean } = {}) {
  const payer = new PublicKey(await getPublicKeyAsync(seed))
  const [curve] = await PublicKey.findProgramAddress([new TextEncoder().encode('bonding-curve'), mint.toBytes()], PUMP)
  const selection = { payer: payer.toBase58(), mint: mint.toBase58(), side, amount: side === 'buy' ? '0.010000000' : '100',
    slippageMode, ...(slippageMode === 'manual' && slippageBps !== undefined ? { slippageBps } : {}) }
  const amount = pumpUnits(selection.amount, side === 'buy' ? 9 : 6)
  const context = { slot: 50n }
  const appliesBlock0 = !legacyCurve && block0TaxBps > 0n && context.slot <= createdAtSlot && !taxExemptCreator
  const curveState = { ...state, block0TaxBps: appliesBlock0 ? block0TaxBps : 0n }
  const zeroTolerance = quotePumpCurve(amount, side, curveState, 0)
  const effectiveSlippage = slippageMode === 'auto' ? recommendPumpSlippageBps(zeroTolerance.priceImpactBps) : slippageBps
  const economics = quotePumpCurve(amount, side, curveState, effectiveSlippage)
  const mintData = new Uint8Array(82); mintData[44] = 6; mintData[45] = 1
  const curveData = new Uint8Array(legacyCurve ? 166 : 206)
  curveData.set([23, 183, 248, 55, 96, 216, 172, 96]); curveData[48] = Number(complete); curveData.set(key(58).toBytes(), 49)
  setU64(curveData, 8, state.virtualTokens); setU64(curveData, 16, state.virtualSol)
  setU64(curveData, 24, state.realTokens); setU64(curveData, 32, state.realSol)
  if (!legacyCurve) {
    setU64(curveData, 166, createdAtSlot)
    curveData.set((taxExemptCreator ? payer : key(59)).toBytes(), 174)
  }
  const global = new Uint8Array(1104)
  global.set([167, 232, 232, 177, 200, 108, 114, 127]); global.set(key(44).toBytes(), 741)
  setU64(global, 1096, block0TaxBps)
  const fees = new Uint8Array(109)
  fees.set([143, 52, 146, 187, 219, 123, 76, 155]); fees[65] = 1
  setU64(fees, 93, 100n); setU64(fees, 101, 25n)
  const [userToken] = await PublicKey.findProgramAddress([payer.toBytes(), token.toBytes(), mint.toBytes()], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))
  const rpc = {
    getTransaction: vi.fn().mockResolvedValue(null),
    getGenesisHash: vi.fn(async () => new PublicKey('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d').toBase58()),
    getMultipleAccountsInfoAndContext: vi.fn(async (keys: PublicKey[]) => ({ context, value: keys.length === 4
      ? [account(token, mintData), account(maliciousOwner ? token : PUMP, curveData), account(PUMP, global), account(PUMP_FEES, fees)]
      : [missingAta ? null : tokenAccount(payer), tokenAccount(curve)] })),
    getLatestBlockhashAndContext: vi.fn().mockResolvedValue({ context, value: { blockhash, lastValidBlockHeight: 200n } }),
    getFeeForMessage: vi.fn().mockResolvedValue({ context, value: 5000n }),
    getMinimumBalanceForRentExemption: vi.fn().mockResolvedValue(2_000_000n),
    getSignatureStatuses: vi.fn().mockResolvedValue({ context, value: [null] }),
    isBlockhashValid: vi.fn().mockResolvedValue({ context, value: true }),
    getBlockHeight: vi.fn().mockResolvedValue(150n),
    simulateTransaction: vi.fn(async (wire: VersionedTransaction) => {
      const keys = wire.message.staticAccountKeys
      const accountIndex = keys.findIndex(value => value.equals(userToken))
      const pre = keys.map(() => 50_000_000n), post = [...pre]
      post[0] += side === 'buy' ? -amount - 5000n - (missingAta ? 2_000_000n : 0n) : economics.out - 5000n
      const balance = (units: bigint) => ({ accountIndex, mint: mint.toBase58(), owner: payer.toBase58(), programId: token.toBase58(),
        uiTokenAmount: { amount: units.toString(), decimals: 6, uiAmount: null, uiAmountString: units.toString() } })
      const preAmount = missingAta ? 0n : 900_000_000_000_000n
      const delta = simulatedMismatch ? 1n : side === 'buy' ? economics.out : -amount
      return { context, value: { err: null as TransactionError | null, fee: 5000n, logs: [], preBalances: pre, postBalances: post,
        preTokenBalances: missingAta ? [] : [balance(preAmount)], postTokenBalances: [balance(preAmount + delta)] } }
    }),
    sendRawTransaction: vi.fn(async (wire: Uint8Array) => bs58.encode(VersionedTransaction.deserialize(wire).signatures[0])),
  }
  const saved = new Map<string, string>()
  const storage = { getItem: (id: string) => saved.get(id) ?? null, setItem: (id: string, data: string) => { saved.set(id, data) } }
  let now = 1000
  const adapter = createPumpTradeAdapter(rpc, () => storage, action => action(), () => now)
  const sign = vi.fn(async (prepared: PreparedSolanaTransaction) => {
    const wire = Uint8Array.from(atob(prepared.transactionBase64), character => character.charCodeAt(0))
    const tx = VersionedTransaction.deserialize(wire)
    tx.addSignature(payer, await signAsync(tx.message.serialize(), seed))
    return bytesToNativeBase64(tx.serialize())
  })
  const execution = { signal, assertCurrent: vi.fn(), sign, onReceipt: vi.fn() }
  return { adapter, rpc, selection, execution, economics, amount, storage, advance: () => { now += 25_000 } }
}

const choices = [0, 50, 100, 250, PUMP_MAX_SLIPPAGE_BPS, undefined] as const
const terms = (['buy', 'sell'] as const).flatMap(side => choices.map(slippageBps => ({ side, slippageBps })))
it.each(terms)('builds and simulates a $side instruction with the selected $slippageBps bps', async ({ side, slippageBps }) => {
  const fx = await fixture({ side, slippageBps, missingAta: side === 'buy' })
  const quote = await fx.adapter.quote(fx.selection, signal)
  expect(quote.selection).toEqual(fx.selection)
  expect(quote.route).toBe('Pump.fun bonding curve')
  expect(quote.input.units).toBe(fx.amount)
  expect(quote.output.units).toBe(fx.economics.out)
  expect(quote.priceImpactBps).toBe(fx.economics.priceImpactBps)
  expect(quote.slippageBps).toBe(slippageBps ?? 100)
  const numerator = quote.output.units * BigInt(10_000 - (slippageBps ?? 100))
  expect(quote.minimum.units * 10_000n >= numerator).toBe(true)
  expect((quote.minimum.units - 1n) * 10_000n < numerator).toBe(true)
  const wire = fx.rpc.simulateTransaction.mock.calls[0][0]
  expect(wire.serialize().length).toBeLessThanOrEqual(1232)
  const { instructions } = TransactionMessage.decompile(wire.message)
  expect(instructions).toHaveLength(side === 'buy' ? 2 : 1)
  const trade = instructions.at(-1)!
  expect(trade.programId.toBase58()).toBe(PUMP.toBase58())
  expect(trade.keys[6].pubkey.toBase58()).toBe(feeWallet)
  expect(trade.keys[13].pubkey.toBase58()).toBe(fx.selection.payer)
  expect(trade.keys).toHaveLength(side === 'buy' ? 27 : 26)
  const data = new DataView(trade.data.buffer, trade.data.byteOffset)
  // Pump IDL buy_exact_quote_in_v2 and sell_v2 use different discriminators and the same two u64 offsets.
  expect(Array.from(trade.data.slice(0, 8))).toEqual(side === 'buy'
    ? [194, 171, 28, 70, 104, 77, 91, 47] : [93, 246, 130, 60, 231, 233, 64, 178])
  expect(data.getBigUint64(8, true)).toBe(fx.amount)
  expect(data.getBigUint64(16, true)).toBe(quote.minimum.units)
  const price = describePumpPriceReview(quote)
  expect(price).toMatchObject({
    inputMint: side === 'buy' ? SOL_MINT : mint.toBase58(), outputMint: side === 'buy' ? mint.toBase58() : SOL_MINT,
    inputDecimals: side === 'buy' ? 9 : 6, outputDecimals: side === 'buy' ? 6 : 9,
    inputUnits: String(data.getBigUint64(8, true)), minimumOutputUnits: String(data.getBigUint64(16, true)),
    expectedOutputUnits: String(fx.economics.out),
  })
  if (side === 'buy') expect(trade.data[24]).toBe(0)
  expect(fx.rpc.sendRawTransaction).not.toHaveBeenCalled()
})

it('rejects unowned or completed curves, unusable simulation and amounts above remaining curve liquidity', async () => {
  const forged = await fixture({ maliciousOwner: true })
  await expect(forged.adapter.quote(forged.selection, signal)).rejects.toThrow(/layout/)
  const complete = await fixture({ complete: true })
  await expect(complete.adapter.quote(complete.selection, signal)).rejects.toThrow(/complete/)
  const failed = await fixture({ simulatedMismatch: true })
  await expect(failed.adapter.quote(failed.selection, signal)).rejects.toThrow(/minimum output/)
  expect(() => quotePumpCurve(1_000_000_000_000n, 'buy', state)).toThrow(/remaining/)
  for (const invalid of [-1, 9991, 10000, 1.5, '50', null]) {
    expect(() => quotePumpCurve(10_000_000n, 'buy', state, invalid as PumpSlippageBps)).toThrow(/tolerance/)
  }
  expect(() => quotePumpCurve(10_000_000n, 'buy', state, PUMP_MAX_SLIPPAGE_BPS + 1)).toThrow(/500 basis points/)
  expect(() => pumpUnits('1.0000000001', 9)).toThrow(/decimal/)
})

it('applies a bounded deterministic PDAO Auto policy to the current curve quote', async () => {
  expect(recommendPumpSlippageBps(0)).toBe(50)
  expect(recommendPumpSlippageBps(100)).toBe(60)
  expect(recommendPumpSlippageBps(1_000)).toBe(150)
  expect(recommendPumpSlippageBps(50_000)).toBe(PUMP_AUTO_MAX_SLIPPAGE_BPS)
  expect(() => recommendPumpSlippageBps(-1)).toThrow(/non-negative/)

  const fx = await fixture({ slippageMode: 'auto', missingAta: true })
  const quote = await fx.adapter.quote(fx.selection, signal)
  expect(quote.selection).toMatchObject({ slippageMode: 'auto' })
  expect(quote.selection.slippageBps).toBeUndefined()
  expect(quote.slippageBps).toBe(recommendPumpSlippageBps(quote.priceImpactBps))
  expect(quote.slippageBps).toBeGreaterThanOrEqual(50)
  expect(quote.slippageBps).toBeLessThanOrEqual(PUMP_AUTO_MAX_SLIPPAGE_BPS)
  expect(quote.minimum.units).toBe(quote.output.units - quote.output.units * BigInt(quote.slippageBps) / 10_000n)
  const trade = TransactionMessage.decompile(fx.rpc.simulateTransaction.mock.calls[0][0].message).instructions.at(-1)!
  expect(new DataView(trade.data.buffer, trade.data.byteOffset).getBigUint64(16, true)).toBe(quote.minimum.units)
  expect(fx.rpc.sendRawTransaction).not.toHaveBeenCalled()
})

it('reads the live Pump Block 0 rate, applies it only in the creation slot, and honors the exempt creator', async () => {
  const taxed = await fixture({ block0TaxBps: 100n, createdAtSlot: 50n })
  const quote = await taxed.adapter.quote(taxed.selection, signal)
  expect(quote.output.units).toBe(taxed.economics.out)
  expect(quote.fees.find(fee => fee.label === 'Estimated Pump Block 0 fee (included)')?.amount.units)
    .toBe(taxed.economics.block0TaxFee)
  expect(taxed.economics.block0TaxFee).toBeGreaterThan(0n)

  const laterSlot = await fixture({ block0TaxBps: 100n, createdAtSlot: 49n })
  const laterQuote = await laterSlot.adapter.quote(laterSlot.selection, signal)
  expect(laterQuote.fees.some(fee => fee.label === 'Estimated Pump Block 0 fee (included)')).toBe(false)

  const exempt = await fixture({ block0TaxBps: 100n, createdAtSlot: 50n, taxExemptCreator: true })
  const exemptQuote = await exempt.adapter.quote(exempt.selection, signal)
  expect(exemptQuote.fees.some(fee => fee.label === 'Estimated Pump Block 0 fee (included)')).toBe(false)

  const legacy = await fixture({ block0TaxBps: 100n, createdAtSlot: 50n, legacyCurve: true })
  const legacyQuote = await legacy.adapter.quote(legacy.selection, signal)
  expect(legacyQuote.fees.some(fee => fee.label === 'Estimated Pump Block 0 fee (included)')).toBe(false)
  expect(legacyQuote.output.units).toBe(quotePumpCurve(legacy.amount, 'buy', state, 100).out)
  expect(legacy.rpc.getMinimumBalanceForRentExemption).toHaveBeenCalledWith(206, 'confirmed')
})

it.each(['buy', 'sell'] as const)('reopens the original %s price and signed message hash after a lost submission response', async side => {
  const fx = await fixture({ side })
  const quote = await fx.adapter.quote(fx.selection, signal)
  const priceReview = describePumpPriceReview(quote)
  fx.rpc.sendRawTransaction.mockImplementationOnce(async wire => {
    const transaction = VersionedTransaction.deserialize(wire)
    const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(transaction.message.serialize()))
    expect(fx.adapter.readReceipt()).toMatchObject({
      signature: bs58.encode(transaction.signatures[0]), messageHash: Buffer.from(digest).toString('hex'), priceReview,
    })
    throw new Error('fixture network loss')
  })
  await expect(fx.adapter.execute(quote, fx.execution)).rejects.toThrow(/outcome is unknown/)
  const reopened = createPumpTradeAdapter(fx.rpc, () => fx.storage, action => action()).readReceipt()
  expect(reopened).toEqual(fx.execution.onReceipt.mock.calls[0][0])
  expect(reopened?.priceReview).toEqual(priceReview)
  expect(fx.rpc.sendRawTransaction.mock.calls).toHaveLength(1)
  await expect(fx.adapter.execute(quote, fx.execution)).rejects.toThrow(/fresh Pump quote/)
  expect(fx.execution.sign).toHaveBeenCalledOnce()
})

it('archives an expired unresolved Pump receipt on explicit continuation and refuses the old message', async () => {
  const fx = await fixture()
  const first = await fx.adapter.quote(fx.selection, signal)
  await fx.adapter.execute(first, fx.execution)
  const original = fx.adapter.readReceipt()!
  const sameWire = await fx.adapter.quote(fx.selection, signal)
  await expect(fx.adapter.execute(sameWire, { ...fx.execution, acknowledgedSignature: original.signature })).rejects.toThrow(/already recorded/)
  fx.rpc.getLatestBlockhashAndContext.mockResolvedValue({ context: { slot: 50n }, value: { blockhash: hash(12), lastValidBlockHeight: 250n } })
  const replacement = await fx.adapter.quote(fx.selection, signal)
  fx.rpc.getBlockHeight.mockResolvedValue(201n)
  fx.rpc.isBlockhashValid.mockResolvedValueOnce({ context: { slot: 50n }, value: false })
  await expect(fx.adapter.execute(replacement, fx.execution)).rejects.toThrow(/previous swap/)
  expect(fx.execution.sign).toHaveBeenCalledTimes(1)
  fx.rpc.isBlockhashValid.mockResolvedValueOnce({ context: { slot: 50n }, value: false })
  await fx.adapter.execute(replacement, { ...fx.execution, acknowledgedSignature: original.signature })
  expect(fx.adapter.readReceipt()?.signature).not.toBe(original.signature)
  expect(JSON.parse(fx.storage.getItem('pdao-pump-curve-receipt-v1-unresolved')!)).toEqual([original])
  await expect(fx.adapter.execute(sameWire, fx.execution)).rejects.toThrow(/archived/)
  expect(fx.rpc.sendRawTransaction).toHaveBeenCalledTimes(2)
})

it.each(['buy', 'sell'] as const)('requires a successful second %s simulation and allows output above the reviewed quote', async side => {
  for (const improved of [false, true]) {
    const fx = await fixture({ side, slippageBps: 0 })
    const original = await fx.adapter.quote(fx.selection, signal)
    const simulate = fx.rpc.simulateTransaction.getMockImplementation()!
    fx.rpc.simulateTransaction.mockImplementationOnce(async wire => {
      const response = await simulate(wire)
      if (!improved) {
        response.value.err = { InstructionError: [0, { Custom: 6003 }] }
      } else if (side === 'buy') {
        const owner = response.value.postTokenBalances[0].uiTokenAmount
        owner.amount = (BigInt(owner.amount) + 1n).toString()
      } else {
        response.value.postBalances[0] += 1n
      }
      return response
    })
    fx.execution.sign.mockRejectedValueOnce(new Error('Wallet declined'))
    await expect(fx.adapter.execute(original, fx.execution)).rejects.toThrow(improved ? /Wallet declined/ : /successful, inspectable Pump simulation/)
    expect(fx.execution.sign).toHaveBeenCalledTimes(improved ? 1 : 0)
    expect(original.minimum.units).toBe(original.output.units)
    expect(original.output.units).toBe(fx.economics.out)
    expect(fx.rpc.sendRawTransaction).not.toHaveBeenCalled()
    expect(fx.adapter.readReceipt()).toBeNull()
  }
})

it('rejects changed signed bytes, expired review and signer cancellation before any submission', async () => {
  const fx = await fixture()
  const quote = await fx.adapter.quote(fx.selection, signal)
  fx.execution.sign.mockImplementationOnce(async prepared => {
    const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(prepared.transactionBase64), c => c.charCodeAt(0)))
    tx.message.recentBlockhash = hash(99)
    return bytesToNativeBase64(tx.serialize())
  })
  await expect(fx.adapter.execute(quote, fx.execution)).rejects.toThrow(/changed the reviewed/)
  const expired = await fixture()
  const expiring = await expired.adapter.quote(expired.selection, signal)
  expired.advance()
  await expect(expired.adapter.execute(expiring, expired.execution)).rejects.toThrow(/expired/)
  const cancelled = await fixture()
  const reviewed = await cancelled.adapter.quote(cancelled.selection, signal)
  cancelled.execution.sign.mockRejectedValueOnce(new Error('Wallet cancelled'))
  await expect(cancelled.adapter.execute(reviewed, cancelled.execution)).rejects.toThrow('Wallet cancelled')
  expect(cancelled.execution.onReceipt).not.toHaveBeenCalled()
  expect(expired.execution.sign).not.toHaveBeenCalled()
  for (const { rpc, adapter } of [fx, expired, cancelled]) {
    expect(rpc.sendRawTransaction).not.toHaveBeenCalled()
    expect(adapter.readReceipt()).toBeNull()
  }
})
