import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  assertJupiterReviewCurrent, decodeJupiterTransaction, jupiterMessageHash, JUPITER_REVIEW_MS,
  normalizeJupiterExecution, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt, saveJupiterReceipt, verifySignedJupiterOrder,
} from '../src/lib/jupiterOrder.ts'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'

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
  const selection = { payer: order.taker, inputMint: order.inputMint, outputMint: order.outputMint, inputAmount: BigInt(order.inAmount) }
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
  assert(Object.isFrozen(params.intent))
  assertJupiterReviewCurrent(params.intent, params.selection, 100 + JUPITER_REVIEW_MS - 1)
  assert.throws(() => assertJupiterReviewCurrent(params.intent, params.selection, 100 + JUPITER_REVIEW_MS), /expired/)
  assert.throws(() => assertJupiterReviewCurrent(params.intent, { ...params.selection, payer: 'changed' }, 100), /changed/)
  assert.throws(() => readJupiterIntent({ ...params.order, otherAmountThreshold: '1' }, params.selection, 100), /minimum output/)
  assert.throws(() => readJupiterIntent({ ...params.order, swapMode: 'ExactOut' }, params.selection, 100), /ExactIn/)
  assert.throws(() => readJupiterIntent({ ...params.order, feeBps: 101 }, params.selection, 100), /swap fee/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, inputAmount: params.intent.inputAmount - 1n } }), /Jupiter instruction amount|wraps more SOL/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, minimumOutput: params.intent.quotedOutput } }), /minimum output/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, outputMint: params.intent.inputMint } }), /mints or destination/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, maxPriorityFee: 0n } }), /compute fee/)
  await assert.rejects(inspectJupiterSwap({ ...params, intent: { ...params.intent, platformFeeBps: 0 } }), /platform fee/)
  params.result.postBalances[0] -= 1n
  await assert.rejects(inspectJupiterSwap(params), /Simulated wallet SOL/)
  params.result.postBalances[0] += 1n
  params.result.innerInstructions = null
  await assert.rejects(inspectJupiterSwap(params), /inner-instruction evidence/)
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
