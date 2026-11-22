import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import { PublicKey, TransactionMessage, VersionedTransaction, type AccountInfoWithSpace, type Connection } from '@solana/web3.js'
import bs58 from 'bs58'
import { expect, it, vi } from 'vitest'
import { bytesToNativeBase64 } from './nativeSend'
import { PUMP, PUMP_FEES, pumpUnits, quotePumpCurve, type PumpSelection } from './pumpCurve'
import { createPumpTradeAdapter } from './pumpTrade'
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

async function fixture({ side = 'buy', missingAta = false, simulatedMismatch = false, maliciousOwner = false, complete = false }:
  { side?: PumpSelection['side']; missingAta?: boolean; simulatedMismatch?: boolean; maliciousOwner?: boolean; complete?: boolean } = {}) {
  const payer = new PublicKey(await getPublicKeyAsync(seed))
  const [curve] = await PublicKey.findProgramAddress([new TextEncoder().encode('bonding-curve'), mint.toBytes()], PUMP)
  const selection = { payer: payer.toBase58(), mint: mint.toBase58(), side, amount: side === 'buy' ? '0.010000000' : '100' }
  const amount = pumpUnits(selection.amount, side === 'buy' ? 9 : 6)
  const economics = quotePumpCurve(amount, side, state)
  const mintData = new Uint8Array(82); mintData[44] = 6; mintData[45] = 1
  const curveData = new Uint8Array(166)
  curveData.set([23, 183, 248, 55, 96, 216, 172, 96]); curveData[48] = Number(complete); curveData.set(key(58).toBytes(), 49)
  setU64(curveData, 8, state.virtualTokens); setU64(curveData, 16, state.virtualSol)
  setU64(curveData, 24, state.realTokens); setU64(curveData, 32, state.realSol)
  const global = new Uint8Array(1088)
  global.set([167, 232, 232, 177, 200, 108, 114, 127]); global.set(key(44).toBytes(), 741)
  const fees = new Uint8Array(109)
  fees.set([143, 52, 146, 187, 219, 123, 76, 155]); fees[65] = 1
  setU64(fees, 93, 100n); setU64(fees, 101, 25n)
  const [userToken] = await PublicKey.findProgramAddress([payer.toBytes(), token.toBytes(), mint.toBytes()], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))
  const context = { slot: 50n }
  const rpc = {
    getMultipleAccountsInfoAndContext: vi.fn().mockResolvedValueOnce({ context, value: [account(token, mintData),
      account(maliciousOwner ? token : PUMP, curveData), account(PUMP, global), account(PUMP_FEES, fees)] }).mockResolvedValue({ context, value: [
      missingAta ? null : tokenAccount(payer), tokenAccount(curve),
    ] }),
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
      return { context, value: { err: null, fee: 5000n, logs: [], preBalances: pre, postBalances: post,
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
  return { adapter, rpc, selection, execution, economics, amount, advance: () => { now += 25_000 } }
}

it.each(['buy', 'sell'] as const)('builds and simulates one exact-in Pump v2 %s with the reviewed recipient and threshold', async side => {
  const fx = await fixture({ side, missingAta: side === 'buy' })
  const quote = await fx.adapter.quote(fx.selection, signal)
  expect(quote.selection).toEqual(fx.selection)
  expect(quote.route).toBe('Pump.fun bonding curve')
  expect(quote.input.units).toBe(fx.amount)
  expect(quote.output.units).toBe(fx.economics.out)
  expect(quote.minimum.units).toBe(fx.economics.minimum)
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
  expect(data.getBigUint64(8, true)).toBe(fx.amount)
  expect(data.getBigUint64(16, true)).toBe(quote.minimum.units)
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
  expect(() => pumpUnits('1.0000000001', 9)).toThrow(/decimal/)
})

it('stores the signed receipt before a single submission and keeps it across a transport error', async () => {
  const fx = await fixture()
  const quote = await fx.adapter.quote(fx.selection, signal)
  fx.rpc.sendRawTransaction.mockImplementationOnce(async wire => {
    expect(fx.adapter.readReceipt()?.signature).toBe(bs58.encode(VersionedTransaction.deserialize(wire).signatures[0]))
    throw new Error('fixture network loss')
  })
  await expect(fx.adapter.execute(quote, fx.execution)).rejects.toThrow(/outcome is unknown/)
  expect(fx.adapter.readReceipt()).toEqual(fx.execution.onReceipt.mock.calls[0][0])
  expect(fx.rpc.sendRawTransaction.mock.calls).toHaveLength(1)
  await expect(fx.adapter.execute(quote, fx.execution)).rejects.toThrow(/fresh Pump quote/)
  expect(fx.execution.sign).toHaveBeenCalledOnce()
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
  expect(expired.execution.sign).not.toHaveBeenCalled()
  for (const { rpc, adapter } of [fx, expired, cancelled]) {
    expect(rpc.sendRawTransaction).not.toHaveBeenCalled()
    expect(adapter.readReceipt()).toBeNull()
  }
})
