import { afterEach, expect, it, vi } from 'vitest'
import { Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction,
  type CompiledInnerInstruction, type TokenBalance, type VersionedTransactionResponse } from '@solana/web3.js'
import bs58 from 'bs58'
import { blockhash } from '@solana/kit'
import { inspectFinalizedSwap, readFinalizedSwap } from './finalizedSwap'
import { CLASSIC_TOKEN_PROGRAM, jupiterMessageHash, SOL_MINT, USDC_MINT } from './jupiterOrder'
import { TOKEN_2022_PROGRAM } from './swapMint'
import { CLOSE_PUMP_VOLUME, PUMP_AMM, pumpVolumeAccount } from './jupiterTransit'
import { PUMP, PUMP_FEES } from './pumpCurve'

const slot = 9007199254740993n
const genesis = new PublicKey('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d').toBase58()
const sol = new PublicKey(SOL_MINT), mint = new PublicKey(USDC_MINT), spl = new PublicKey(CLASSIC_TOKEN_PROGRAM)
const ata = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const jup = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
const jupEvent = new PublicKey('D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf')
const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n))
const text = (s: string) => new TextEncoder().encode(s)
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'))
const pdao = new PublicKey('9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump')
const associated = async (owner: PublicKey, asset: PublicKey, program = spl) =>
  (await PublicKey.findProgramAddress([owner.toBytes(), program.toBytes(), asset.toBytes()], ata))[0]
const pda = async (seed: string, extra?: PublicKey) =>
  (await PublicKey.findProgramAddress([text(seed), ...(extra ? [extra.toBytes()] : [])], PUMP))[0]

const input = 1_000_000n, output = 8_000_005n
const defaultTrade = { input, output, protocolFee: 415n, creatorFee: 335n, protocolFeeBps: 0n, creatorFeeBps: 0n }
const dv = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)

function eventBytes(buy: boolean, owner: PublicKey, feeRecipient: PublicKey, creator: PublicKey, trade: typeof defaultTrade) {
  const { input, output, protocolFee, creatorFee } = trade
  const name = text(buy ? 'buy_exact_quote_in_v2' : 'sell_v2'), tail = 270 + name.length
  const data = new Uint8Array(tail + 117)
  data.set(hex('e445a52e51cb9a1dbddb7fd34ee661ee'))
  data.set(mint.toBytes(), 16)
  const nativePrincipal = buy ? input - protocolFee - creatorFee : output
  dv(data).setBigUint64(48, nativePrincipal, true)
  dv(data).setBigUint64(56, buy ? output : input, true)
  data[64] = Number(buy)
  data.set(owner.toBytes(), 65)
  data.set(feeRecipient.toBytes(), 137)
  dv(data).setBigUint64(169, trade.protocolFeeBps, true)
  dv(data).setBigUint64(177, protocolFee, true)
  data.set(creator.toBytes(), 185)
  dv(data).setBigUint64(217, trade.creatorFeeBps, true)
  dv(data).setBigUint64(225, creatorFee, true)
  dv(data).setUint32(266, name.length, true)
  data.set(name, 270)
  data.set(sol.toBytes(), tail + 37)
  dv(data).setBigUint64(tail + 69, nativePrincipal, true)
  return data
}

// Original synthetic v0 transaction, signed locally before any "bank" rows
// exist. The RPC doubles below serve only this fixture, never send a packet.
async function setup(venue: 'jupiter' | 'pump', buy: boolean, options: {
  settled?: typeof defaultTrade; signedInput?: bigint; minimumOutput?: bigint; partialFill?: boolean; sharedV2?: boolean; token2022?: boolean; transit?: boolean
} = {}) {
  const trade = options.settled ?? defaultTrade
  const { input, output, protocolFee, creatorFee } = trade
  const venueFee = protocolFee + creatorFee
  const signer = await Keypair.fromSeed(new Uint8Array(32).fill(197)), owner = signer.publicKey
  const hash = blockhash(key(244).toBase58())
  const mint = options.token2022 ? pdao : new PublicKey(USDC_MINT)
  const tokenProgram = options.token2022 ? new PublicKey(TOKEN_2022_PROGRAM) : spl
  const assetProgram = (asset: PublicKey) => asset.equals(mint) ? tokenProgram : spl
  const tokenAta = await associated(owner, mint, tokenProgram), solAta = await associated(owner, sol)
  const curve = await pda('bonding-curve', mint), curveAta = await associated(curve, mint)
  const creator = key(198), vault = await pda('creator-vault', creator), eventAuthority = await pda('__event_authority')
  const feeRecipient = key(199), inputPool = key(200), outputPool = key(201), venueAuthority = key(202)
  const source = buy ? solAta : tokenAta, dest = buy ? tokenAta : solAta
  const inputMint = buy ? sol : mint, outputMint = buy ? mint : sol
  const program = venue === 'pump' ? PUMP : jup
  let accounts: PublicKey[], data: Uint8Array
  if (venue === 'jupiter') {
    accounts = [owner, source, dest, inputMint, outputMint, assetProgram(inputMint), assetProgram(outputMint), jup, jupEvent, jup, inputPool, outputPool, venueAuthority, feeRecipient]
    data = new Uint8Array(40)
    data.set(hex('bb64facc31c4af14'))
    dv(data).setBigUint64(16, output - 2000n, true)
    dv(data).setUint16(26, 2, true)
    dv(data).setUint32(30, 1, true)
    data.set([buy ? 205 : 206, buy ? 1 : 0, 16, 39, 0, 1], 34)
  } else {
    accounts = [await pda('global'), mint, sol, spl, spl, ata, feeRecipient, await associated(feeRecipient, sol),
      key(203), await associated(key(203), sol), curve, curveAta, await associated(curve, sol), owner, tokenAta, solAta,
      vault, await associated(vault, sol), key(205), ...(buy ? [key(206)] : []), key(207), key(208), key(209),
      PUMP_FEES, PublicKey.default, eventAuthority, PUMP]
    data = new Uint8Array(buy ? 25 : 24)
    data.set(hex(buy ? 'c2ab1c46684d5b2f' : '5df6823ce7e940b2'))
    dv(data).setBigUint64(16, options.minimumOutput ?? output - 2000n, true)
    if (buy) data[24] = Number(options.partialFill ?? false)
  }
  dv(data).setBigUint64(8, options.signedInput ?? input, true)
  const writable = [owner, tokenAta, solAta, curve, curveAta, vault, feeRecipient, inputPool, outputPool]
  const usdc = new PublicKey(USDC_MINT)
  const usdcAta = options.transit ? await associated(owner, usdc) : null
  const amm = new PublicKey(PUMP_AMM), ammEvent = new PublicKey('GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR')
  const volume = options.transit ? new PublicKey(await pumpVolumeAccount(owner)) : null
  if (usdcAta && volume) {
    accounts.push(usdc, usdcAta, key(220), key(221), volume, amm, ammEvent, PublicKey.default)
    writable.push(usdcAta, key(220), key(221), volume)
  }
  if (options.sharedV2) {
    const [authority] = await PublicKey.findProgramAddress([text('authority'), Uint8Array.of(15)], jup)
    const custody = await Promise.all([inputMint, outputMint].map(asset => associated(authority, asset, assetProgram(asset))))
    accounts = [authority, owner, source, ...custody, dest, inputMint, outputMint, assetProgram(inputMint), assetProgram(outputMint), jupEvent, jup, ...accounts.slice(10)]
    writable.push(...custody)
    data = Uint8Array.from([...hex('d19853937cfed8e9'), 15, ...data.subarray(8)])
  }
  const ix = new TransactionInstruction({ programId: program, data, keys: accounts.map(pubkey => ({
    pubkey, isSigner: pubkey.equals(owner), isWritable: writable.some(w => w.equals(pubkey)),
  })) })
  // Independent signed SOL transfer and payer network fee, neither part of the fill.
  const tipData = new Uint8Array(12)
  dv(tipData).setUint32(0, 2, true)
  dv(tipData).setBigUint64(4, 123_456n, true)
  const tip = new TransactionInstruction({ programId: PublicKey.default, data: tipData, keys:
    [{ pubkey: owner, isSigner: true, isWritable: true }, { pubkey: key(210), isSigner: false, isWritable: true }] })
  const message = new TransactionMessage({ payerKey: owner, recentBlockhash: hash, instructions: [ix, tip] }).compileToV0Message()
  const transaction = new VersionedTransaction(message)
  await transaction.sign([signer])
  const signature = bs58.encode(transaction.signatures[0])
  const receipt = { signature, blockhash: hash, lastValidBlockHeight: '401', messageHash: await jupiterMessageHash(transaction) }
  const index = (pubkey: PublicKey) => message.staticAccountKeys.findIndex(k => k.equals(pubkey))
  const preBalances = message.staticAccountKeys.map(() => 50_000_000n)
  const postBalances = [...preBalances]
  const preTokenBalances: TokenBalance[] = [], postTokenBalances: TokenBalance[] = []
  const tokenRow = (account: PublicKey, assetOwner: PublicKey, asset: PublicKey, delta: bigint) => {
    const balance = (n: bigint) => ({ accountIndex: index(account), owner: assetOwner.toBase58(), mint: asset.toBase58(),
      programId: assetProgram(asset).toBase58(), uiTokenAmount: { amount: String(n), decimals: asset.equals(sol) ? 9 : 6, uiAmount: null, uiAmountString: '' } })
    preTokenBalances.push(balance(10_000_000n))
    postTokenBalances.push(balance(10_000_000n + delta))
  }
  const instructions: CompiledInnerInstruction['instructions'] = []
  function transfer(from: PublicKey, to: PublicKey, authority: PublicKey, amount: bigint, asset?: PublicKey, height = 2) {
    const bytes = new Uint8Array(asset ? 10 : 9)
    bytes[0] = asset ? 12 : 3
    dv(bytes).setBigUint64(1, amount, true)
    if (asset) bytes[9] = asset.equals(sol) ? 9 : 6
    instructions.push({ programIdIndex: index(asset ? assetProgram(asset) : spl), accounts: [from, ...(asset ? [asset] : []), to, authority].map(index),
      data: bs58.encode(bytes), stackHeight: height })
  }
  const delivered = venue === 'pump' && buy ? output : output - venueFee
  tokenRow(tokenAta, owner, mint, buy ? delivered : -input)
  if (venue === 'jupiter') {
    transfer(source, inputPool, owner, input, options.token2022 && !buy ? inputMint : undefined, 3)
    if (usdcAta && volume) {
      tokenRow(usdcAta, owner, usdc, 0n)
      transfer(key(220), usdcAta, venueAuthority, 3_000n, usdc, 3)
      transfer(usdcAta, key(221), owner, 3_000n, usdc, 3)
      preBalances[index(volume)] = postBalances[index(volume)] = 0n
      const create = new Uint8Array(52)
      dv(create).setBigUint64(4, 1_346_200n, true)
      dv(create).setBigUint64(12, 137n, true)
      create.set(amm.toBytes(), 20)
      instructions.push(
        { programIdIndex: index(amm), accounts: [index(owner), index(volume)], data: '1', stackHeight: 2 },
        { programIdIndex: index(PublicKey.default), accounts: [index(owner), index(volume)], data: bs58.encode(create), stackHeight: 3 },
        { programIdIndex: index(amm), accounts: [owner, volume, ammEvent, amm].map(index), data: CLOSE_PUMP_VOLUME, stackHeight: 2 })
    }
    transfer(outputPool, dest, venueAuthority, output, outputMint, 3)
    transfer(dest, feeRecipient, owner, venueFee, options.token2022 && buy ? outputMint : undefined)
    tokenRow(inputPool, venueAuthority, inputMint, input)
    tokenRow(outputPool, venueAuthority, outputMint, -output)
    tokenRow(feeRecipient, key(211), outputMint, venueFee)
  } else {
    transfer(buy ? curveAta : tokenAta, buy ? tokenAta : curveAta, buy ? curve : owner, buy ? output : input, mint)
    tokenRow(curveAta, curve, mint, buy ? -output : input)
    instructions.push({ programIdIndex: index(PUMP), accounts: [index(eventAuthority)], stackHeight: 2,
      data: bs58.encode(eventBytes(buy, owner, feeRecipient, creator, trade)) })
    postBalances[index(curve)] += buy ? input - venueFee : -output
    postBalances[index(feeRecipient)] += protocolFee
    postBalances[index(vault)] += creatorFee
  }
  postBalances[0] += (buy ? -input : delivered) - 5000n - 123_456n
  postBalances[index(key(210))] += 123_456n
  const response = { slot, version: 0 as const, transaction: { message, signatures: [signature] },
    meta: { err: null, fee: 5000n, preBalances, postBalances, preTokenBalances, postTokenBalances,
      innerInstructions: [{ index: 0, instructions }] } } satisfies VersionedTransactionResponse
  const tx = vi.spyOn(Connection.prototype, 'getTransaction').mockResolvedValue(response)
  const network = vi.spyOn(Connection.prototype, 'getGenesisHash').mockResolvedValue(genesis)
  const status = { slot, confirmations: null, confirmationStatus: 'finalized' as const, err: null }
  const readStatus = vi.spyOn(Connection.prototype, 'getSignatureStatuses').mockResolvedValue({ context: { slot }, value: [status] })
  const read = () => readFinalizedSwap(receipt, new AbortController().signal)
  return { read, receipt, response, index, curve, tokenAta, inputPool, instructions, tx, network, readStatus, status, delivered }
}

afterEach(() => vi.restoreAllMocks())

it.each([true, false])('keeps refunded volume rent and intermediate USDC out of the original PDAO fill (buy=%s)', async buy => {
  const f = await setup('jupiter', buy, { token2022: true, transit: true })
  expect((await f.read()).fill).toMatchObject({ inputUnits: String(input), outputUnits: String(f.delivered) })
  const close = f.instructions.find(i => i.data === CLOSE_PUMP_VOLUME)!
  f.response.meta.preBalances[close.accounts[1]] = 1_346_200n
  expect((await f.read()).fill).toBeNull()
  f.response.meta.preBalances[close.accounts[1]] = 0n
  f.instructions.splice(1, 1) // The outgoing USDC transfer would consume pre-existing principal.
  expect((await f.read()).fill).toBeNull()
})

it.each([[true, false], [false, false], [true, true], [false, true]])('attributes PDAO Token-2022 principal and rejects changed program evidence (buy=%s shared=%s)', async (buy, sharedV2) => {
  const f = await setup('jupiter', buy, { token2022: true, sharedV2 })
  const expected = { inputUnits: String(input), outputUnits: String(f.delivered),
    inputMint: buy ? SOL_MINT : pdao.toBase58(), outputMint: buy ? pdao.toBase58() : SOL_MINT }
  expect((await f.read()).fill).toMatchObject(expected)
  const row = f.response.meta.postTokenBalances.find(row => row.accountIndex === f.index(f.tokenAta))!
  row.programId = CLASSIC_TOKEN_PROGRAM
  expect((await f.read()).fill).toBeNull()
  row.programId = TOKEN_2022_PROGRAM
  f.instructions[buy ? 1 : 0].programIdIndex = f.index(spl)
  expect((await f.read()).fill).toBeNull()
})

it.each([true, false])('attributes shared V2 ExactIn principal with the authority ID prefix (buy=%s)', async buy => {
  const f = await setup('jupiter', buy, { sharedV2: true })
  expect((await f.read()).fill).toMatchObject({ inputUnits: String(input), outputUnits: String(f.delivered),
    inputMint: buy ? SOL_MINT : USDC_MINT, outputMint: buy ? USDC_MINT : SOL_MINT })
  f.instructions.shift()
  expect((await f.read()).fill).toBeNull()
})

it.each(['jupiter', 'pump'] as const)('%s uses exact signed buy and sell legs, separate from rent and payer fees', async venue => {
  for (const buy of [true, false]) {
    const f = await setup(venue, buy)
    const expected = { inputUnits: String(input), outputUnits: String(f.delivered), inputMint: buy ? SOL_MINT : USDC_MINT,
      outputMint: buy ? USDC_MINT : SOL_MINT, inputDecimals: buy ? 9 : 6, outputDecimals: buy ? 6 : 9 }
    expect(await f.read()).toMatchObject({ fill: expected, networkFee: '0.000005', successful: true })
    // Setup rent debit or refund from closing a wrapped account changes only
    // the reported net payer movement.
    f.response.meta.postBalances[0] += 2_039_280n
    expect((await f.read()).fill).toEqual(expected)
    expect((await inspectFinalizedSwap(f.receipt, f.response)).fill).toBeNull()
    expect(f.tx).toHaveBeenCalledWith(f.receipt.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
    vi.restoreAllMocks()
  }
})

it('reports the proved Pump buy debit when fee rounding leaves one lamport of the signed budget unused', async () => {
  // At 100 + 25 bps, 9,900 lamports to the curve plus 99 + 25 in fees spends 10,024.
  const settled = { input: 10_024n, output, protocolFee: 99n, creatorFee: 25n, protocolFeeBps: 100n, creatorFeeBps: 25n }
  const f = await setup('pump', true, { settled, signedInput: 10_025n, minimumOutput: output })
  expect(await f.read()).toMatchObject({ successful: true, networkFee: '0.000005',
    fill: { inputMint: SOL_MINT, inputUnits: '10024', outputUnits: String(output) } })

  f.response.meta.postBalances[f.index(f.curve)]--
  expect((await f.read()).fill).toBeNull()
  f.response.meta.postBalances[f.index(f.curve)]++
  f.instructions.shift() // Remove the token transfer while keeping the matching trade event.
  expect((await f.read()).fill).toBeNull()
})

it.each([
  { scenario: 'buy debit over budget', buy: true, signedInput: input - 1n },
  { scenario: 'buy below the minimum output', buy: true, signedInput: input + 1n, minimumOutput: output + 1n },
  { scenario: 'buy allowing partial fill', buy: true, signedInput: input + 1n, partialFill: true },
  { scenario: 'sell debit below the signed token input', buy: false, signedInput: input + 1n },
  { scenario: 'sell debit above the signed token input', buy: false, signedInput: input - 1n },
])('withholds the Pump fill for $scenario', async ({ buy, ...wire }) => {
  const f = await setup('pump', buy, wire)
  expect((await f.read()).fill).toBeNull()
})

it.each(['jupiter', 'pump'] as const)('%s withholds price after omitted/duplicate CPI or contradictory account evidence', async venue => {
  const f = await setup(venue, true)
  const original = [...f.instructions]
  f.instructions.pop()
  expect((await f.read()).fill).toBeNull()
  f.instructions.splice(0, f.instructions.length, ...original, original[0])
  expect((await f.read()).fill).toBeNull()
  f.instructions.splice(0, f.instructions.length, ...original)
  f.response.meta.postTokenBalances[0].uiTokenAmount.amount = '1'
  expect((await f.read()).fill).toBeNull()
})

it('rejects ambiguous Jupiter native proceeds, invalid output fee authority/depth and mismatched account-table metadata', async () => {
  const f = await setup('jupiter', false)
  const leg = f.instructions[1], original = leg.data
  const feeAuthority = f.instructions[2].accounts[2]
  const changed = bs58.decode(original)
  dv(changed).setBigUint64(1, output + 5000n, true)
  leg.data = bs58.encode(changed)
  expect((await f.read()).fill).toBeNull()
  leg.data = original
  f.instructions[2].stackHeight = 3
  expect((await f.read()).fill).toBeNull()
  f.instructions[2].stackHeight = 2
  f.instructions[2].accounts[2] = f.index(f.inputPool)
  expect((await f.read()).fill).toBeNull()
  f.instructions[2].accounts[2] = feeAuthority
  expect((await f.read()).fill).not.toBeNull()
  Object.assign(f.response.meta, { loadedAddresses: { writable: [key(91)], readonly: [] } })
  expect((await f.read()).fill).toBeNull()
})

it('requires a Pump self-CPI event, canonical event account, SOL quote and matching counterparties', async () => {
  const f = await setup('pump', false), event = f.instructions[1]
  const bytes = bs58.decode(event.data)
  for (const offset of [0, 8, 16, 48, 56, 64, 65, 137, 177, 185, 225, 270, 277 + 9, 277 + 37, 277 + 69]) {
    const changed = bytes.slice()
    changed[offset] ^= 1
    event.data = bs58.encode(changed)
    expect((await f.read()).fill, `offset ${offset}`).toBeNull()
  }
  event.data = bs58.encode(bytes)
  f.response.meta.postBalances[f.index(f.curve)]++
  expect((await f.read()).fill).toBeNull()
  f.response.meta.postBalances[f.index(f.curve)]--
  event.accounts[0] = 0
  expect((await f.read()).fill).toBeNull()
})

it('denies wrong genesis, unfinalized or mismatched status, failed bank execution and substituted original', async () => {
  const f = await setup('pump', true)
  f.readStatus.mockResolvedValueOnce({ context: { slot }, value: [null] })
  expect(await f.read()).toMatchObject({ successful: true, slot: slot.toString(), fill: null })
  f.network.mockResolvedValueOnce(key(55).toBase58())
  await expect(f.read()).rejects.toThrow(/corroborate/)
  f.readStatus.mockResolvedValueOnce({ context: { slot }, value: [{ ...f.status, confirmationStatus: 'confirmed' }] })
  await expect(f.read()).rejects.toThrow(/corroborate/)
  f.readStatus.mockResolvedValueOnce({ context: { slot }, value: [{ ...f.status, slot: slot - 1n }] })
  await expect(f.read()).rejects.toThrow(/corroborate/)
  f.readStatus.mockResolvedValueOnce({ context: { slot: slot - 1n }, value: [f.status] })
  await expect(f.read()).rejects.toThrow(/corroborate/)
  const err = 'AccountInUse'
  f.tx.mockResolvedValueOnce({ ...f.response, meta: { ...f.response.meta, err } })
  await expect(f.read()).rejects.toThrow(/corroborate/)
  f.tx.mockResolvedValueOnce({ ...f.response, meta: { ...f.response.meta, err } })
  f.readStatus.mockResolvedValueOnce({ context: { slot }, value: [{ ...f.status, err }] })
  expect(await f.read()).toMatchObject({ successful: false, fill: null })
  const readReceipt = (change: Partial<typeof f.receipt>) => readFinalizedSwap({ ...f.receipt, ...change }, new AbortController().signal)
  await expect(readReceipt({ messageHash: '0'.repeat(64) })).rejects.toThrow(/saved review/)
  await expect(readReceipt({ blockhash: blockhash(key(88).toBase58()) })).rejects.toThrow(/unavailable/)
  const forged = bs58.encode(new Uint8Array(64).fill(1))
  await expect(readReceipt({ signature: forged })).rejects.toThrow(/unavailable/)
  f.response.transaction.signatures[0] = forged
  await expect(readReceipt({ signature: forged })).rejects.toThrow(/wallet signature/)
})
