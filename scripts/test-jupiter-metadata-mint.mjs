import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Connection } from '@solana/web3.js'
import { decodeJupiterTransaction, readJupiterIntent, readJupiterSwapMint, USDC_MINT } from '../src/lib/jupiterOrder.ts'
import { CLOSE_PUMP_VOLUME, pumpAmmInRoutePlan, UnsupportedJupiterRouteShape } from '../src/lib/jupiterTransit.ts'
import { inspectJupiterSwap } from '../src/lib/solanaTransactionSecurity.ts'
import { TOKEN_2022_PROGRAM } from '../src/lib/swapMint.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/jupiter-pdao-metadata-buy.json', import.meta.url)))

async function inspect(change, excludePumpAmm = false) {
  const { order, rpc } = structuredClone(fixture)
  const bank = rpc.simulateTransaction.original.value
  const instructions = bank.innerInstructions.at(-1).instructions
  change?.({ bank, instructions, rent: rpc.getMinimumBalanceForRentExemption, rpc })
  const connection = new Connection('http://127.0.0.1', {
    commitment: 'confirmed',
    fetch: async (_url, init) => {
      const { id, method, params } = JSON.parse(init.body)
      assert(['getAccountInfo', 'getMinimumBalanceForRentExemption', 'simulateTransaction'].includes(method))
      if (method === 'simulateTransaction') {
        assert.equal(params[0], order.transaction)
        assert.equal(params[1].innerInstructions, true)
        assert.notEqual(params[1].sigVerify, true)
      }
      const result = rpc[method][method === 'simulateTransaction' ? 'original' : params[0]]
      assert(result, `Missing recorded ${method}`)
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }))
    },
  })
  const token = await readJupiterSwapMint(connection, order.outputMint)
  const selection = { payer: order.taker, inputMint: order.inputMint, outputMint: order.outputMint,
    inputAmount: BigInt(order.inAmount), slippageBps: order.slippageBps, token }
  const intent = readJupiterIntent(order, selection, Date.now())
  const transaction = decodeJupiterTransaction(intent.transactionBase64)
  assert.equal(transaction.signatures.length, 1)
  assert(transaction.signatures[0].every(byte => byte === 0))
  return inspectJupiterSwap({ connection, transaction, intent: excludePumpAmm ? { ...intent, excludePumpAmm: true } : intent })
}

const inspected = await inspect()
assert.equal(inspected.messageHash, fixture.messageHash)
assert.equal(inspected.maxAccountRent, 2_860_040n)

// Preserve the original signed message bytes while withholding or changing one
// piece of bank evidence. All reads run through the installed SDK's RPC parser.
const walletUsdc = bank => bank.postTokenBalances.find(row => row.owner === fixture.order.taker && row.mint === USDC_MINT)
await assert.rejects(inspect(({ rpc }) => {
  rpc.getAccountInfo[fixture.order.outputMint].value.executable = true
}), /not a classic SPL token mint/)
await assert.rejects(inspect(({ bank }) => { walletUsdc(bank).uiTokenAmount.amount = '769' }), /intermediate balance/)
await assert.rejects(inspect(({ bank }) => { walletUsdc(bank).programId = TOKEN_2022_PROGRAM }), /intermediate token account/)
await assert.rejects(inspect(({ instructions }) => {
  const receipt = instructions.find(ix => ix.parsed?.type === 'transfer' && ix.parsed.info.authority !== fixture.order.taker)
  receipt.parsed.info.amount = '1'
}), /exceeds route proceeds/)
await assert.rejects(inspect(({ instructions }) => {
  const credit = instructions.find(ix => ix.programId === TOKEN_2022_PROGRAM && ix.parsed?.type === 'transferChecked')
  credit.parsed.info.tokenAmount.decimals = 9
}), /program or mint/)
await assert.rejects(inspect(({ instructions }) => {
  const close = instructions.find(ix => ix.data === CLOSE_PUMP_VOLUME)
  close.accounts[0] = close.accounts[1]
}), /close an unreviewed/)
await assert.rejects(inspect(({ instructions }) => {
  instructions.splice(instructions.findIndex(ix => ix.data === CLOSE_PUMP_VOLUME), 1)
}), /rent or refund/)
await assert.rejects(inspect(({ rent }) => { rent['137'] += 1 }), /unexpected operation/)

assert.equal(pumpAmmInRoutePlan(fixture.order), true)
for (const label of ['Pump.fun Amm', 'Raydium CLMM'])
  assert.equal(pumpAmmInRoutePlan({ router: 'metis', routePlan: [{ swapInfo: { label } }] }), label === 'Pump.fun Amm')
for (const plan of [[], [null], [{ swapInfo: { label: '' } }], [fixture.order.routePlan.at(-1), {}]])
  assert.equal(pumpAmmInRoutePlan({ router: 'metis', routePlan: plan }), undefined)
assert.equal(pumpAmmInRoutePlan({ ...fixture.order, router: 'jupiterz' }), undefined)
await assert.rejects(inspect(undefined, true), /alternate transaction still includes Pump AMM/)
await assert.rejects(inspect(({ bank, instructions }) => {
  instructions.splice(instructions.findIndex(ix => ix.parsed?.type === 'createAccount'), 1)
  bank.preBalances[4] = 1_346_200
}), UnsupportedJupiterRouteShape)
