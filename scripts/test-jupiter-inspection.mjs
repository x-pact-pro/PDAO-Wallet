import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  assertJupiterReviewCurrent, decodeJupiterTransaction, jupiterMessageHash, JUPITER_REVIEW_MS,
  CLASSIC_TOKEN_PROGRAM, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt,
  readJupiterSwapMint, saveJupiterReceipt, SOL_MINT, USDC_MINT, verifySignedJupiterOrder,
} from '../src/lib/jupiterOrder.ts'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'
import { JUPITER_SWAP_PROGRAM, JupiterInstructionReviewError, JupiterSimulationError } from '../src/lib/jupiterSimulationError.ts'
import { TOKEN_2022_PROGRAM } from '../src/lib/swapMint.ts'
import { describeInspectedQuote, quoteReviewQuestion } from '../src/lib/reviewedVoiceQuote.ts'

// Unsigned Jupiter Swap V2 Metis /order results for both sides of SOL/USDC,
// captured 2026-11-21, with public mainnet simulation balances and token CPIs.
// No live service, wallet or credentials are required to replay the fixtures.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/jupiter-metis-orders.json', import.meta.url)))
const publicKeys = rows => rows.map(address => new PublicKey(address))
const wire = tx => Buffer.from(tx.serialize()).toString('base64')

function replay(fixture) {
  const { order, lookupTables, simulation } = structuredClone(fixture)
  const tables = lookupTables.map(row => new AddressLookupTableAccount({
    key: new PublicKey(row.key),
    state: { deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: publicKeys(row.addresses) },
  }))
  const result = {
    ...simulation,
    fee: BigInt(simulation.fee),
    preBalances: simulation.preBalances.map(BigInt),
    postBalances: simulation.postBalances.map(BigInt),
    loadedAddresses: {
      writable: publicKeys(simulation.loadedAddresses.writable), readonly: publicKeys(simulation.loadedAddresses.readonly),
    },
    innerInstructions: simulation.innerInstructions.map(row => ({
      index: row.index, instructions: row.instructions.map(inner => ({ ...inner, programId: new PublicKey(inner.programId) })),
    })),
  }
  const usdcMintData = new Uint8Array(82)
  usdcMintData[44] = 6
  usdcMintData[45] = 1
  const connection = {
    getAccountInfo: async key => key.equals(new PublicKey(USDC_MINT))
      ? { owner: new PublicKey(CLASSIC_TOKEN_PROGRAM), data: usdcMintData, executable: false }
      : null,
    getAddressLookupTable: async key => ({ value: tables.find(table => table.key.equals(key)) }),
    getMinimumBalanceForRentExemption: async () => 2_039_280n,
    simulateTransaction: async (_tx, config) => {
      assert.equal(config.innerInstructions, true)
      assert.equal(config.sigVerify, false)
      assert.equal(config.replaceRecentBlockhash, undefined)
      return { value: result }
    },
  }
  const selection = { payer: order.taker, inputMint: order.inputMint, outputMint: order.outputMint,
    inputAmount: BigInt(order.inAmount), slippageBps: order.slippageBps }
  const intent = readJupiterIntent(order, selection, 100)
  const transaction = decodeJupiterTransaction(intent.transactionBase64)
  return { order, selection, intent, transaction, connection, result, tables }
}

for (const fixture of fixtures) {
  const params = replay(fixture)
  const reviewed = await inspectJupiterSwap(params)
  assert.match(reviewed.messageHash, /^[0-9a-f]{64}$/)
  assert.equal(reviewed.maxNetworkFee, params.result.fee)
  assert.equal(reviewed.maxAccountRent, 0n)
  const summary = describeInspectedQuote(params.intent, reviewed)
  assert.match(summary.reference, /^[0-9a-f-]{36}$/)
  assert.notEqual(summary.reference, describeInspectedQuote(params.intent, reviewed).reference)
  assert.deepEqual([summary.inputAmount, summary.estimatedOutput, summary.minimumOutput, summary.networkFeeCeilingSol],
    params.order.outputMint === USDC_MINT ? ['0.011000111', '0.774964', '0.772329', '0.000005918']
      : ['11.000111', '0.156069556', '0.155538919', '0.000041501'])
  assert.equal(summary.rentCeilingSol, '0')
  assert.equal(summary.feeMint, params.intent.feeMint)
  assert.equal(summary.expiresAt, params.intent.expiresAt)
  const question = quoteReviewQuestion(summary)
  assert(question.includes(`Minimum received: ${summary.minimumOutput}`))
  assert(question.includes(`Network fee ceiling: ${summary.networkFeeCeilingSol} SOL`))
  assert(![params.intent.payer, params.intent.requestId, params.intent.transactionBase64, reviewed.messageHash]
    .some(value => JSON.stringify(summary).includes(value) || question.includes(value)))
  assert(Object.isFrozen(params.intent))
  assertJupiterReviewCurrent(params.intent, params.selection, 100 + JUPITER_REVIEW_MS - 1)
  assert.throws(() => assertJupiterReviewCurrent(params.intent, params.selection, 100 + JUPITER_REVIEW_MS), /expired/)
  assert.throws(() => assertJupiterReviewCurrent(params.intent, { ...params.selection, payer: 'changed' }, 100), /changed/)
  const roundedProviderMinimum = BigInt(params.order.otherAmountThreshold) - 1n
  assert.equal(readJupiterIntent({ ...params.order, otherAmountThreshold: String(roundedProviderMinimum) }, params.selection, 100)
    .minimumOutput, params.intent.minimumOutput)
  const roundedUpIntent = readJupiterIntent({ ...params.order,
    otherAmountThreshold: String(params.intent.minimumOutput + 1n) }, params.selection, 100)
  assert.equal(roundedUpIntent.minimumOutput, params.intent.minimumOutput)
  await inspectJupiterSwap({ ...params, intent: roundedUpIntent })
  assert.throws(() => readJupiterIntent({ ...params.order,
    otherAmountThreshold: String(params.intent.quotedOutput + 1n) }, params.selection, 100), /above its quoted output/)
  assert.throws(() => readJupiterIntent({ ...params.order, swapMode: 'ExactOut' }, params.selection, 100), /ExactIn/)
  assert.throws(() => readJupiterIntent({ ...params.order, feeBps: 101 }, params.selection, 100), /swap fee/)
  const feeAccount = 'Vote111111111111111111111111111111111111111'
  const feeIntent = readJupiterIntent({ ...params.order, feeBps: 50, feeMint: params.selection.outputMint,
    feeAccount, platformFee: { feeBps: 50, feeMint: params.selection.outputMint } }, params.selection, 100)
  assert.equal(feeIntent.platformFeeBps, 50)
  assert.equal(feeIntent.feeAccount, feeAccount)
  assert.throws(() => readJupiterIntent({ ...params.order, feeBps: 50, feeMint: params.selection.outputMint,
    platformFee: { feeBps: 50, feeMint: params.selection.outputMint } }, params.selection, 100), /fee account/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...feeIntent, feeAccount: '11111111111111111111111111111111' } }),
    /configured treasury token account/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, inputAmount: params.intent.inputAmount - 1n } }), /Jupiter instruction amount|wraps more SOL/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, minimumOutput: params.intent.quotedOutput } }), /minimum output/)
  assert.throws(() => readJupiterIntent(params.order,
    { ...params.selection, outputMint: params.selection.inputMint }, 100), /two different tokens/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, maxPriorityFee: 0n } }), /compute fee/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, platformFeeBps: 0 } }), /platform fee/)
  params.result.postBalances[0] -= 1n
  await assert.rejects(inspectJupiterSwap(params), /Simulated wallet SOL/)
  params.result.postBalances[0] += 1n
  params.result.innerInstructions = null
  await assert.rejects(inspectJupiterSwap(params), /inner-instruction evidence/)
}

// The unsigned order must fail locally before simulation. Exercise all six
// structural diagnostics, including the one-based position shown to the user.
for (const [index, category, data] of [
  [0, 'compute-budget', []],
  [2, 'token-account-setup', [1]],
  [2, 'sol-wrapping', []],
  [3, 'token-sync', [17, 0]],
  [5, 'token-cleanup', [9, 0]],
  [3, 'token-operation', []],
]) {
  const params = replay(fixtures[0])
  const message = TransactionMessage.decompile(params.transaction.message, { addressLookupTableAccounts: params.tables })
  const instruction = message.instructions[index]
  if (category === 'token-account-setup') {
    instruction.programId = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
    instruction.keys = []
  }
  instruction.data = Buffer.from(data)
  params.transaction = new VersionedTransaction(message.compileToV0Message(params.tables))
  params.connection.simulateTransaction = () => assert.fail('Unverified instruction reached simulation')
  await assert.rejects(inspectJupiterSwap(params), error => {
    assert(error instanceof JupiterInstructionReviewError)
    assert.equal(error.category, category)
    assert.equal(error.instructionIndex, index)
    assert.equal(error.instructionNumber, index + 1)
    assert(error.message.includes(`instruction ${index + 1} (`))
    assert.match(error.message, /This swap was not submitted\. Get a fresh quote to review the same trade\./)
    return true
  })
}

// A rejected simulation may lack account evidence. Report its bounded error
// before reading lookup or balance evidence, and never let it produce a review.
{
  const params = replay(fixtures[0])
  const decoded = TransactionMessage.decompile(params.transaction.message, { addressLookupTableAccounts: params.tables })
  const route = decoded.instructions.findIndex(instruction => instruction.programId.toBase58() === JUPITER_SWAP_PROGRAM)
  assert(route >= 0)
  const jupiterFailed = `Program ${JUPITER_SWAP_PROGRAM} failed: custom program error: 0x1771`
  const venueFailed = `Program ${PublicKey.default.toBase58()} failed: custom program error: 0x1771`
  const verified = new RegExp(`below your minimum at ${params.intent.slippageBps / 100}% price tolerance \\(Jupiter 6001\\)`)
  const ambiguous = /program error 6001/
  const rejected = { InstructionError: [route, { Custom: 6001 }] }
  const failures = [
    [rejected, [jupiterFailed], verified, 'price-floor'],
    [{ InstructionError: [BigInt(route), { Custom: 6001n }] }, [jupiterFailed], verified, 'price-floor'],
    [rejected, [venueFailed, jupiterFailed], ambiguous],
    [rejected, [venueFailed], ambiguous],
    [rejected, [`Program log: ${jupiterFailed}`], ambiguous],
    [rejected, null, ambiguous],
    [{ InstructionError: [route + 1, { Custom: 6001 }] }, [jupiterFailed], ambiguous],
    [{ InstructionError: [route, { Custom: 6024 }] }, [jupiterFailed.replace('1771', '1788')], /insufficient funds.*6024/],
    ['BlockhashNotFound', null, /blockhash/],
    ['InsufficientFundsForFee', [], /too little SOL for the network fee/],
    [{ InsufficientFundsForRent: { account_index: 1 } }, null, /required SOL rent balance/],
    [{ InstructionError: [route, 'InsufficientFunds'] }, [], /insufficient funds/],
    [{ InstructionError: [route, 'raw node message'] }, ['raw node message'], /Solana rejected swap instruction/],
  ]
  const originalAddresses = params.result.loadedAddresses
  params.result.loadedAddresses = null
  for (const [err, logs, expected, kind = 'other'] of failures) {
    Object.assign(params.result, { err, logs })
    await assert.rejects(inspectJupiterSwap(params), reason => {
      assert(reason instanceof JupiterSimulationError)
      assert.equal(reason.kind, kind)
      assert.match(reason.message, expected)
      assert.match(reason.message, /This swap was not submitted\./)
      assert(!reason.message.includes('raw node message'))
      return true
    })
  }
  params.result.err = null
  await assert.rejects(inspectJupiterSwap(params), /lookup table accounts differ/)
  params.result.loadedAddresses = originalAddresses
  assert.match((await inspectJupiterSwap(params)).messageHash, /^[0-9a-f]{64}$/)
}

const sharedV2 = JSON.parse(readFileSync(new URL('./fixtures/jupiter-shared-v2-order.json', import.meta.url)))
// Unreferenced indexes were omitted from the capture.
sharedV2.lookupTables = sharedV2.lookupTables.map(({ key, entries, addresses }) => ({
  key, addresses: Array.from({ length: entries }, (_, i) => addresses[i] ?? PublicKey.default.toBase58()),
}))

// Split the captured 0.005 SOL order's loaded addresses across five distinct active tables. Keep
// their global writable/readonly order so the original Metis CPI and balance
// evidence remains exact, including when an address is at the last u8 index.
{
  const { transaction, order, selection, connection, result } = replay(sharedV2)
  const lookups = result.loadedAddresses
  const tables = Array.from({ length: 5 }, (_, i) => {
    const addresses = Array.from({ length: 256 }, () => PublicKey.default)
    const writable = i === 4 ? lookups.writable.slice(i) : lookups.writable.slice(i, i + 1)
    const readonly = i === 4 ? lookups.readonly.slice(i) : lookups.readonly.slice(i, i + 1)
    writable.forEach((key, n) => { addresses[n] = key })
    readonly.forEach((key, n) => { addresses[255 - n] = key })
    const key = new PublicKey(new Uint8Array(32).fill(150 + i))
    const state = { addresses, deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0 }
    return { account: new AddressLookupTableAccount({ key, state }), lookup: {
      accountKey: key, writableIndexes: writable.map((_, n) => n), readonlyIndexes: readonly.map((_, n) => 255 - n),
    } }
  })
  assert.equal(lookups.writable.length, 17)
  assert.equal(lookups.readonly.length, 14)
  transaction.message.addressTableLookups = tables.map(t => t.lookup)
  const built = { ...order, transaction: wire(transaction) }
  const intent = readJupiterIntent(built, selection, 100)
  const decoded = decodeJupiterTransaction(intent.transactionBase64)
  const reads = []
  const rpc = { ...connection, getAddressLookupTable: async (key, config) => {
    assert.equal(config.commitment, 'confirmed')
    reads.push(key.toBase58())
    return { value: tables.find(t => key.equals(t.lookup.accountKey))?.account ?? null }
  } }
  const inspect = (tx = decoded) => inspectJupiterSwap({ connection: rpc, transaction: tx, intent })
  const inspected = await inspect()
  assert.deepEqual(reads, tables.map(t => t.account.key.toBase58()))
  assert.equal(inspected.messageHash, await jupiterMessageHash(decoded))
  assert.equal(inspected.maxNetworkFee, result.fee)
  assert.deepEqual(inspected.writableAccounts.slice(-lookups.writable.length), lookups.writable.map(k => k.toBase58()))

  // The combined list of pubkeys stays identical when the role boundary moves.
  result.loadedAddresses = { writable: lookups.writable.slice(0, -1), readonly: [lookups.writable.at(-1), ...lookups.readonly] }
  await assert.rejects(inspect(), /Simulated address lookup table accounts differ/)
  result.loadedAddresses = lookups
  const last = tables.at(-1)
  const state = last.account.state
  last.account = null
  await assert.rejects(inspect(), /unavailable address lookup table/)
  last.account = new AddressLookupTableAccount({ key: last.lookup.accountKey, state: { ...state, deactivationSlot: 1n } })
  await assert.rejects(inspect(), /unavailable address lookup table/)
  last.account = new AddressLookupTableAccount({ key: last.lookup.accountKey, state })
  const finalAddresses = state.addresses
  state.addresses = finalAddresses.slice(0, 255)
  await assert.rejects(inspect(), /index 255/)
  state.addresses = [...finalAddresses]
  state.addresses[255] = decoded.message.staticAccountKeys[0]
  await assert.rejects(inspect(), /duplicate resolved account keys/)
  state.addresses = finalAddresses

  const beforeReads = reads.length
  const overLimit = decodeJupiterTransaction(intent.transactionBase64)
  const remaining = 64 - overLimit.message.staticAccountKeys.length - overLimit.message.numAccountKeysFromLookups
  overLimit.message.addressTableLookups[4].readonlyIndexes.push(...Array.from({ length: remaining + 1 }, (_, i) => i))
  await assert.rejects(inspect(overLimit), /64 account locks/)
  const extraSigner = decodeJupiterTransaction(intent.transactionBase64)
  extraSigner.message.header = { ...extraSigner.message.header, numRequiredSignatures: 2 }
  await assert.rejects(inspect(extraSigner), /one unsigned wallet/)
  assert.equal(reads.length, beforeReads)
}

// 1,232 and 1,233 raw bytes have the same base64 length.
{
  const { transaction } = replay(fixtures[0])
  const ix = transaction.message.compiledInstructions[0]
  ix.data = new Uint8Array(600)
  ix.data = new Uint8Array(600 + 1232 - transaction.serialize().length)
  assert.equal(decodeJupiterTransaction(wire(transaction)).serialize().length, 1232)
  ix.data = new Uint8Array(ix.data.length + 1)
  assert.equal(wire(transaction).length, 1644)
  assert.throws(() => decodeJupiterTransaction(wire(transaction)), /packet size/)
}

// Actual unsigned 0.005 SOL shared-accounts Metis order and successful mainnet
// simulation. Retain every referenced table entry; unused slots have no evidence.
{
  const { publicRead } = sharedV2
  const params = replay(sharedV2)
  const { message } = params.transaction
  assert.equal(createHash('sha256').update(params.transaction.serialize()).digest('hex'), publicRead.wireSha256)
  assert.equal(message.addressTableLookups.length, publicRead.tableCount)
  assert.equal(params.intent.inputAmount, 5_000_000n)
  assert.equal((await inspectJupiterSwap(params)).maxNetworkFee, params.result.fee)
  const program = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
  const route = message.compiledInstructions.find(ix => message.staticAccountKeys[ix.programIdIndex].toBase58() === program)
  assert.equal(Buffer.from(route.data.subarray(0, 8)).toString('hex'), 'd19853937cfed8e9')
  const original = route.data.slice()
  for (const [offset, error] of [[8, /route accounts/], [9, /amount/], [27, /platform fee/], [29, /surplus/]]) {
    route.data = original.slice()
    route.data[offset] ^= 1
    await assert.rejects(inspectJupiterSwap(params), error)
  }
  route.data = original
  const roles = route.accountKeyIndexes
  for (const index of [1, 3, 4, 5, 9]) {
    route.accountKeyIndexes = [...roles]
    route.accountKeyIndexes[index] = roles[10] // substitute the event authority for this fixed account
    await assert.rejects(inspectJupiterSwap(params), /route accounts/)
  }
}

// Recompile the captured route shapes with a fixture classic mint on both sides.
// Mint, lookup tables, and simulation responses are local fixture data.
const tokenMint = new PublicKey(Uint8Array.from({ length: 32 }, () => 43))
const classic = new PublicKey(CLASSIC_TOKEN_PROGRAM)
const ata = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const mintData = new Uint8Array(82)
mintData[44] = 8
mintData[45] = 1
const mintAccount = { owner: classic, data: mintData, executable: false }
const mintRpc = { getAccountInfo: async (address, commitment) => {
  assert(address.equals(tokenMint))
  assert.equal(commitment, 'confirmed')
  return mintAccount
} }
const token = await readJupiterSwapMint(mintRpc, tokenMint.toBase58())
assert.equal(token.decimals, 8)
await assert.rejects(readJupiterSwapMint({ getAccountInfo: async () => null }, token.mint), /not a classic SPL token mint/)
await assert.rejects(readJupiterSwapMint({ getAccountInfo: async () => ({ ...mintAccount, owner: ata }) }, token.mint), /not a classic SPL token mint/)
mintData[45] = 0
await assert.rejects(readJupiterSwapMint(mintRpc, token.mint), /uninitialized/)
mintData[45] = 1

// SPL encodes decimals as a u8. Both sizes must reach Ask intact, including
// the leading fractional zeroes for a mint at the upper end of that range.
mintData[44] = 255
const highPrecisionMint = await readJupiterSwapMint(mintRpc, token.mint)
mintData[44] = token.decimals
const maximumRawAmount = (1n << 64n) - 1n
for (const [inputMint, outputMint] of [[SOL_MINT, token.mint], [token.mint, SOL_MINT]]) {
  const summary = describeInspectedQuote({
    ...replay(fixtures[0]).intent, inputMint, outputMint, token: highPrecisionMint,
    inputAmount: maximumRawAmount, quotedOutput: maximumRawAmount, minimumOutput: maximumRawAmount - 1n,
  }, { maxNetworkFee: maximumRawAmount, maxAccountRent: maximumRawAmount })
  const question = quoteReviewQuestion(summary)
  assert(question.length <= 1200, 'A supported SPL amount must fit the public Ask request')
  assert(question.includes(summary.inputAmount) && question.includes(summary.minimumOutput))
  assert(question.includes(token.mint), 'The reviewed quote names the exact selected token mint')
}

async function inspectCounterMint(fixture, token, mintAccount) {
  const { selection, order, result, connection, transaction, tables } = replay(fixture)
  const payer = new PublicKey(selection.payer)
  const tokenProgram = mintAccount.owner
  const tokenMint = new PublicKey(token.mint)
  const deriveAta = async (mint, program = classic) => (await PublicKey.findProgramAddress(
    [payer.toBytes(), program.toBytes(), mint.toBytes()], ata,
  ))[0]
  const oldAccount = (await deriveAta(new PublicKey(USDC_MINT))).toBase58()
  const newAccount = await deriveAta(tokenMint, tokenProgram)
  const remap = key => key.toBase58() === USDC_MINT ? tokenMint : key.toBase58() === oldAccount ? newAccount : key
  const message = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: tables })
  for (const instruction of message.instructions) {
    instruction.keys = instruction.keys.map(key => ({ ...key, pubkey: remap(key.pubkey) }))
    if (instruction.programId.toBase58() === 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4') {
      const programIndex = selection.inputMint === SOL_MINT ? 6 : 5
      instruction.keys[programIndex] = { ...instruction.keys[programIndex], pubkey: tokenProgram }
    }
  }
  const customTables = tables.map(table => new AddressLookupTableAccount({
    key: table.key, state: { ...table.state, addresses: table.state.addresses.map(remap) },
  }))
  const customTx = new VersionedTransaction(message.compileToV0Message(customTables))
  const oldKeys = transaction.message.getAccountKeys({ addressLookupTableAccounts: tables })
  const newKeys = customTx.message.getAccountKeys({ addressLookupTableAccounts: customTables })
  const addresses = Array.from({ length: newKeys.length }, (_, index) => newKeys.get(index).toBase58())
  const indexes = Array.from({ length: oldKeys.length }, (_, index) => addresses.indexOf(remap(oldKeys.get(index)).toBase58()))
  assert(indexes.every(index => index >= 0))
  const balances = rows => {
    const mapped = Array(addresses.length).fill(0n)
    rows.forEach((value, index) => { mapped[indexes[index]] = value })
    return mapped
  }
  const tokenBalances = rows => rows.map(row => ({ ...row, accountIndex: indexes[row.accountIndex],
    ...(row.mint === USDC_MINT ? { mint: token.mint, programId: token.program,
      uiTokenAmount: { ...row.uiTokenAmount, decimals: token.decimals } } : {}),
  }))
  function remapTransfer(inner) {
    if (!inner.parsed) return inner
    const { type, info } = inner.parsed
    const mapped = Object.fromEntries(Object.entries(info)
      .map(([key, value]) => [key, value === oldAccount ? newAccount.toBase58() : value === USDC_MINT ? token.mint : value]))
    if (token.program === TOKEN_2022_PROGRAM && (info.source === oldAccount || info.destination === oldAccount)) {
      const { amount, ...accounts } = mapped
      assert.equal(type, 'transfer')
      return { ...inner, programId: tokenProgram, parsed: { type: 'transferChecked',
        info: { ...accounts, mint: token.mint, tokenAmount: { amount, decimals: BigInt(token.decimals) } } } }
    }
    return { ...inner, parsed: { type, info: mapped } }
  }
  const simulation = {
    ...result,
    loadedAddresses: {
      writable: newKeys.accountKeysFromLookups.writable, readonly: newKeys.accountKeysFromLookups.readonly,
    },
    preBalances: balances(result.preBalances), postBalances: balances(result.postBalances),
    preTokenBalances: tokenBalances(result.preTokenBalances), postTokenBalances: tokenBalances(result.postTokenBalances),
    innerInstructions: result.innerInstructions.map(group => ({ ...group, instructions: group.instructions.map(remapTransfer) })),
  }
  const rewrite = mint => mint === USDC_MINT ? token.mint : mint
  const customSelection = { ...selection, inputMint: rewrite(selection.inputMint), outputMint: rewrite(selection.outputMint), token }
  const customOrder = { ...order, inputMint: customSelection.inputMint, outputMint: customSelection.outputMint,
    feeMint: rewrite(order.feeMint), platformFee: { ...order.platformFee, feeMint: rewrite(order.platformFee.feeMint) },
    transaction: wire(customTx),
  }
  assert.throws(() => readJupiterIntent(customOrder, { ...customSelection, token: undefined }, 100), /Verify both selected SPL token mints/)
  const intent = readJupiterIntent(customOrder, customSelection, 100)
  const config = { transaction: customTx, intent, connection: {
    ...connection, getAddressLookupTable: async key => ({ value: customTables.find(table => table.key.equals(key)) }),
    getAccountInfo: async address => { assert(address.equals(tokenMint)); return mintAccount },
    simulateTransaction: async () => ({ value: simulation }),
  } }
  await inspectJupiterSwap(config)
  simulation.postTokenBalances.find(row => row.accountIndex === addresses.indexOf(newAccount.toBase58())).uiTokenAmount.decimals = token.decimals + 1
  await assert.rejects(inspectJupiterSwap(config), /mints/)
}

const pdaoFixture = JSON.parse(readFileSync(new URL('./fixtures/jupiter-pdao-metadata-buy.json', import.meta.url)))
const pdaoMint = pdaoFixture.order.outputMint
const published = pdaoFixture.rpc.getAccountInfo[pdaoMint].value
const pdaoAccount = { owner: new PublicKey(published.owner), data: Buffer.from(published.data[0], 'base64'), executable: false }
const pdaoToken = await readJupiterSwapMint({ getAccountInfo: async () => pdaoAccount }, pdaoMint)
for (const fixture of fixtures) {
  await inspectCounterMint(fixture, token, mintAccount)
  await inspectCounterMint(fixture, pdaoToken, pdaoAccount)
}

const sample = replay(fixtures[0])
const signer = await Keypair.generate()
// Local test-only signer. The message is never sent to any RPC.
const tx = new VersionedTransaction(new TransactionMessage({
  payerKey: signer.publicKey, recentBlockhash: sample.transaction.message.recentBlockhash, instructions: [],
}).compileToV0Message())
const signerIntent = { ...sample.intent, payer: signer.publicKey.toBase58() }
const hash = await jupiterMessageHash(tx)
await assert.rejects(verifySignedJupiterOrder(wire(tx), signerIntent, hash), /valid signature/)
await tx.sign([signer])
const signature = await verifySignedJupiterOrder(wire(tx), signerIntent, hash)
assert.equal(bs58.decode(signature).length, 64)
await assert.rejects(verifySignedJupiterOrder(wire(tx), signerIntent, '0'.repeat(64)), /reviewed order/)
const receipt = { signature, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: '100' }
let stored
saveJupiterReceipt({ setItem: (_key, value) => { stored = value } }, receipt)
assert.deepEqual(readJupiterReceipt({ getItem: () => stored }), receipt)
assert.equal(readJupiterReceipt({ getItem: () => '{' }), null)
assert.equal(readJupiterReceipt({ getItem: () => { throw new Error('Storage denied') } }), null)

let status = null, height = 100n, valid = true
const rpc = {
  getTransaction: async () => null,
  getGenesisHash: async () => '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  getSignatureStatuses: async (signatures, options) => {
    assert.deepEqual(signatures, [signature]); assert(options.searchTransactionHistory)
    return { value: [status] }
  },
  getBlockHeight: async () => height,
  isBlockhashValid: async () => ({ value: valid }),
}
const observe = () => readJupiterChainStatus(rpc, receipt)
assert.equal(await observe(), 'pending')
height++
assert.equal(await observe(), 'pending')
valid = false
assert.equal(await observe(), 'expired')
status = { confirmationStatus: 'processed', err: null }
assert.equal(await observe(), 'pending')
status.confirmationStatus = 'confirmed'
assert.equal(await observe(), 'confirmed')
status.confirmationStatus = 'finalized'
assert.equal(await observe(), 'finalized')
status.err = { InstructionError: [1, 'InvalidArgument'] }
assert.equal(await observe(), 'failed')
rpc.getSignatureStatuses = async () => { throw new Error('offline') }
assert.equal(await observe(), 'expired')
valid = true
assert.equal(await observe(), 'unavailable')

await import('./test-jupiter-metadata-mint.mjs')
console.log('Jupiter economic inspection, wallet signing boundary and chain receipt checks pass.')
