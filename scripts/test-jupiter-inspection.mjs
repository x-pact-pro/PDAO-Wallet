import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  assertJupiterReviewCurrent, decodeJupiterTransaction, jupiterMessageHash, JUPITER_REVIEW_MS,
  CLASSIC_TOKEN_PROGRAM, normalizeJupiterExecution, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt,
  readJupiterSwapMint, saveJupiterReceipt, SOL_MINT, USDC_MINT, verifySignedJupiterOrder,
} from '../src/lib/jupiterOrder.ts'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'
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
  const connection = {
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
  assert.throws(() => readJupiterIntent({ ...params.order, otherAmountThreshold: '1' }, params.selection, 100), /minimum output/)
  assert.throws(() => readJupiterIntent({ ...params.order, swapMode: 'ExactOut' }, params.selection, 100), /ExactIn/)
  assert.throws(() => readJupiterIntent({ ...params.order, feeBps: 101 }, params.selection, 100), /swap fee/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, inputAmount: params.intent.inputAmount - 1n } }), /Jupiter instruction amount|wraps more SOL/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, minimumOutput: params.intent.quotedOutput } }), /minimum output/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, outputMint: params.intent.inputMint } }), /verified classic SPL mint/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, maxPriorityFee: 0n } }), /compute fee/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, platformFeeBps: 0 } }), /platform fee/)
  params.result.postBalances[0] -= 1n
  await assert.rejects(inspectJupiterSwap(params), /Simulated wallet SOL/)
  params.result.postBalances[0] += 1n
  params.result.innerInstructions = null
  await assert.rejects(inspectJupiterSwap(params), /inner-instruction evidence/)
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
  assert.equal(question.split(token.mint).length, 2)
}

for (const fixture of fixtures) {
  const { selection, order, result, connection, transaction, tables } = replay(fixture)
  const payer = new PublicKey(selection.payer)
  const deriveAta = async mint => (await PublicKey.findProgramAddress(
    [payer.toBytes(), classic.toBytes(), mint.toBytes()], ata,
  ))[0]
  const oldAccount = (await deriveAta(new PublicKey(USDC_MINT))).toBase58()
  const newAccount = await deriveAta(tokenMint)
  const remap = key => key.toBase58() === USDC_MINT ? tokenMint : key.toBase58() === oldAccount ? newAccount : key
  const message = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: tables })
  for (const instruction of message.instructions) {
    instruction.keys = instruction.keys.map(key => ({ ...key, pubkey: remap(key.pubkey) }))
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
    const mapped = []
    rows.forEach((value, index) => { mapped[indexes[index]] = value })
    return mapped
  }
  const tokenBalances = rows => rows.map(row => ({ ...row, accountIndex: indexes[row.accountIndex],
    ...(row.mint === USDC_MINT ? { mint: token.mint, uiTokenAmount: { ...row.uiTokenAmount, decimals: token.decimals } } : {}),
  }))
  const simulation = {
    ...result,
    loadedAddresses: {
      writable: newKeys.accountKeysFromLookups.writable, readonly: newKeys.accountKeysFromLookups.readonly,
    },
    preBalances: balances(result.preBalances), postBalances: balances(result.postBalances),
    preTokenBalances: tokenBalances(result.preTokenBalances), postTokenBalances: tokenBalances(result.postTokenBalances),
    innerInstructions: result.innerInstructions.map(group => ({ ...group, instructions: group.instructions.map(inner => ({
      ...inner, parsed: inner.parsed ? { ...inner.parsed, info: Object.fromEntries(Object.entries(inner.parsed.info)
        .map(([key, value]) => [key, value === oldAccount ? newAccount.toBase58() : value === USDC_MINT ? token.mint : value])) } : inner.parsed,
    })) })),
  }
  const rewrite = mint => mint === USDC_MINT ? token.mint : mint
  const customSelection = { ...selection, inputMint: rewrite(selection.inputMint), outputMint: rewrite(selection.outputMint), token }
  const customOrder = { ...order, inputMint: customSelection.inputMint, outputMint: customSelection.outputMint,
    feeMint: rewrite(order.feeMint), platformFee: { ...order.platformFee, feeMint: rewrite(order.platformFee.feeMint) },
    transaction: wire(customTx),
  }
  assert.throws(() => readJupiterIntent(customOrder, { ...customSelection, token: undefined }, 100), /verified classic SPL mint/)
  const intent = readJupiterIntent(customOrder, customSelection, 100)
  const config = { transaction: customTx, intent, connection: {
    ...connection, getAddressLookupTable: async key => ({ value: customTables.find(table => table.key.equals(key)) }),
    simulateTransaction: async () => ({ value: simulation }),
  } }
  await inspectJupiterSwap(config)
  simulation.postTokenBalances.find(row => row.accountIndex === addresses.indexOf(newAccount.toBase58())).uiTokenAmount.decimals = 6
  await assert.rejects(inspectJupiterSwap(config), /mints/)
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

assert.equal(normalizeJupiterExecution({ status: 'Success', code: 0, signature }, true, signature).state, 'accepted')
assert.equal(normalizeJupiterExecution({ status: 'Success', code: -1001, signature }, true, signature).state, 'failed')
assert.equal(normalizeJupiterExecution({ status: 'Success', code: 0, signature: 'other' }, true, signature).state, 'unknown')
assert.equal(normalizeJupiterExecution({ status: 'Success', code: 0 }, true, signature).state, 'unknown')
assert.equal(normalizeJupiterExecution({ status: 'Success', code: 0, signature }, false, signature).state, 'unknown')

let status = null, height = 100n, valid = true
const rpc = {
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
assert.equal(await observe(), 'unavailable')

console.log('Jupiter economic inspection, wallet signing boundary and chain receipt checks pass.')
