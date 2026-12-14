import { Interface, ZeroAddress, getBytes, parseUnits, sha256 } from 'ethers'
import { describe, expect, it } from 'vitest'
import {
  DIRECT_EVM_ROUTER_ABI, PDAO_EVM_DIRECT_PAYMENT_TREASURY, createDirectEvmTokenCall,
  createDirectEvmTokenPending, directEvmTokenPaymentBlocksNewTransactions,
  directEvmTokenPaymentPendingKey, formatDirectEvmTokenAmount, newDirectEvmTokenPaymentInput,
  prepareDirectEvmTokenPayment, readDirectEvmTokenPending, saveDirectEvmTokenPending,
  updateDirectEvmTokenPending, verifyDirectEvmSettlement, verifyDirectEvmTokenApproval,
  type DirectEvmDeployment,
} from './directEvmPaymentFlow'
import { createNativeRpc } from './nativeSend'

const payer = '0x1111111111111111111111111111111111111111'
const merchant = '0x2222222222222222222222222222222222222222'
const router = '0x3333333333333333333333333333333333333333'
const token = '0x4444444444444444444444444444444444444444'
const orderId = `0x${'ab'.repeat(32)}`
const routerInterface = new Interface(DIRECT_EVM_ROUTER_ABI)
const tokenInterface = new Interface([
  'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
])
const code = '0x60006000'
const base: DirectEvmDeployment = Object.freeze({
  schema: 'pdao-direct-payment-router-deployment/v1', verification: 'verified', network: 'base', chainId: 8453,
  router, feeRecipient: PDAO_EVM_DIRECT_PAYMENT_TREASURY, feeBps: 1000,
  runtimeBytecodeSha256: sha256(getBytes(code)).slice(2), allowedTokens: [{ symbol: 'USDC', address: token }],
})

function fixture(overrides: { allowance?: bigint; balance?: bigint; symbol?: string; decimals?: number } = {}) {
  let allowance = overrides.allowance ?? 0n
  let balance = overrides.balance ?? 10_000_000n
  let symbol = overrides.symbol ?? 'USDC'
  let decimals = overrides.decimals ?? 6
  let receipt: unknown = null
  const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { method: string; params: any[] }
    let result: unknown
    if (request.method === 'eth_chainId') result = '0x2105'
    else if (request.method === 'eth_getCode') result = code
    else if (request.method === 'eth_getTransactionReceipt') result = receipt
    else if (request.method === 'eth_estimateGas') result = '0x5208'
    else if (request.method === 'eth_gasPrice') result = '0x2'
    else if (request.method === 'eth_getBalance') result = '0x100000000000'
    else if (request.method === 'eth_getTransactionCount') result = '0x4'
    else if (request.method === 'eth_call') {
      const target = String(request.params[0].to).toLowerCase()
      const data = String(request.params[0].data)
      if (target === router.toLowerCase()) {
        const fragment = routerInterface.getFunction(data.slice(0, 10))!
        const outputs: Record<string, unknown[]> = {
          feeRecipient: [PDAO_EVM_DIRECT_PAYMENT_TREASURY], FEE_BPS: [1000n], paymentTokenCount: [1n],
          paymentTokens: [token], isPaymentToken: [true],
        }
        result = routerInterface.encodeFunctionResult(fragment, outputs[fragment.name] ?? [])
      } else {
        const fragment = tokenInterface.getFunction(data.slice(0, 10))!
        const args = tokenInterface.decodeFunctionData(fragment, data)
        const outputs: Record<string, unknown[]> = {
          symbol: [symbol], decimals: [decimals], balanceOf: [balance], allowance: [allowance],
        }
        if (fragment.name === 'allowance' && String(args[0]).toLowerCase() !== payer.toLowerCase()) throw new Error('Wrong allowance owner')
        if (fragment.name === 'allowance' && String(args[1]).toLowerCase() !== router.toLowerCase()) throw new Error('Wrong allowance spender')
        result = tokenInterface.encodeFunctionResult(fragment, outputs[fragment.name] ?? [])
      }
    } else throw new Error(`Unexpected RPC ${request.method}`)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
  }) as typeof fetch
  const rpc = createNativeRpc({ solana: [], evm: [], evmByNetwork: { base: ['https://base.fixture'] } }, fetcher)
  return {
    rpc,
    setAllowance(value: bigint) { allowance = value },
    setBalance(value: bigint) { balance = value },
    setSymbol(value: string) { symbol = value },
    setReceipt(value: unknown) { receipt = value },
  }
}

function storage() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}

describe('direct EVM token checkout', () => {
  it('uses the verified token decimals and rounds the 10% fee up in token units', () => {
    expect(formatDirectEvmTokenAmount(parseUnits('1.25', 6), 6)).toBe('1.25')
    const input = { network: 'base' as const, payer, merchant, amount: '1', tokenAddress: token, orderId,
      deadline: Math.floor(Date.now() / 1000) + 600 }
    const call = createDirectEvmTokenCall(input, base, { symbol: 'USDC', address: token, decimals: 6 })
    expect(call.principal).toBe(1_000_000n)
    expect(call.fee).toBe(100_000n)
    expect(call.total).toBe(1_100_000n)
    const [asset, to, principal, order, deadline] = routerInterface.decodeFunctionData('payToken', call.data)
    expect([asset, to, principal, order, deadline]).toEqual([token, merchant, 1_000_000n, orderId, BigInt(input.deadline)])
    expect(() => createDirectEvmTokenCall({ ...input, amount: '0.0000001' }, base, { symbol: 'USDC', address: token, decimals: 6 })).toThrow(/6 decimal places/)
    expect(() => createDirectEvmTokenCall(input, base, { symbol: 'USDC', address: token, decimals: 37 })).toThrow(/decimals/)
    expect(() => createDirectEvmTokenCall({ ...input, payer: PDAO_EVM_DIRECT_PAYMENT_TREASURY }, base, { symbol: 'USDC', address: token, decimals: 6 }))
      .toThrow(/PDAO fee address/)
  })

  it('prepares exact approval before payment and resets a nonzero allowance first', async () => {
    const input = newDirectEvmTokenPaymentInput('base', payer, merchant, '1', token)
    const f = fixture()
    const review = await prepareDirectEvmTokenPayment(f.rpc, input, base)
    expect(review).toMatchObject({ token: { symbol: 'USDC', decimals: 6 }, action: 'approve', allowance: 0n, total: 1_100_000n })
    let [spender, approved] = tokenInterface.decodeFunctionData('approve', review.nativeReview.intent.data!)
    expect([spender, approved]).toEqual([router, 1_100_000n])

    f.setAllowance(7_000_000n)
    const reset = await prepareDirectEvmTokenPayment(f.rpc, input, base)
    expect(reset.action).toBe('reset-approval')
    ;[spender, approved] = tokenInterface.decodeFunctionData('approve', reset.nativeReview.intent.data!)
    expect([spender, approved]).toEqual([router, 0n])

    f.setAllowance(1_100_000n)
    const pay = await prepareDirectEvmTokenPayment(f.rpc, input, base)
    expect(pay.action).toBe('pay')
    expect(pay.nativeReview.intent.to).toBe(router)
    expect(pay.nativeReview.intent.units).toBe(0n)
    expect(routerInterface.decodeFunctionData('payToken', pay.nativeReview.intent.data!)[2]).toBe(1_000_000n)
  })

  it('fails closed on mismatched token metadata and insufficient token balance', async () => {
    const input = newDirectEvmTokenPaymentInput('base', payer, merchant, '1', token)
    const wrongSymbol = fixture({ symbol: 'FAKE' })
    await expect(prepareDirectEvmTokenPayment(wrongSymbol.rpc, input, base)).rejects.toThrow(/does not match/)
    const lowBalance = fixture({ balance: 1_099_999n })
    await expect(prepareDirectEvmTokenPayment(lowBalance.rpc, input, base)).rejects.toThrow(/balance does not cover/)
  })

  it('verifies the exact approval event and fresh allowance, not only a successful status', async () => {
    const f = fixture({ allowance: 1_100_000n })
    const hash = `0x${'cd'.repeat(32)}`
    const iface = new Interface(['event Approval(address indexed owner,address indexed spender,uint256 value)'])
    const encoded = iface.encodeEventLog(iface.getEvent('Approval')!, [payer, router, 1_100_000n])
    const pending = { network: 'base' as const, tokenAddress: token, payer, router }
    f.setReceipt({ status: '0x1', logs: [{ address: token, topics: encoded.topics, data: encoded.data }] })
    await expect(verifyDirectEvmTokenApproval(f.rpc, pending, hash, 1_100_000n)).resolves.toBeUndefined()
    await expect(verifyDirectEvmTokenApproval(f.rpc, pending, hash, 0n)).rejects.toThrow(/exact limit/)
    f.setAllowance(0n)
    await expect(verifyDirectEvmTokenApproval(f.rpc, pending, hash, 1_100_000n)).rejects.toThrow(/current token approval/)
  })

  it('persists recovery state and requires the token address in settlement evidence', async () => {
    const f = fixture({ allowance: 1_100_000n })
    const input = newDirectEvmTokenPaymentInput('base', payer, merchant, '1', token)
    const review = await prepareDirectEvmTokenPayment(f.rpc, input, base)
    const payment = createDirectEvmTokenPending(input, base, review)
    const state = storage()
    saveDirectEvmTokenPending(state, payment)
    expect(readDirectEvmTokenPending(state)).toMatchObject({ stage: 'review', tokenAddress: token, symbol: 'USDC', total: '1100000' })
    expect(directEvmTokenPaymentBlocksNewTransactions(state)).toBe(true)
    const complete = updateDirectEvmTokenPending(payment, 'confirmed')
    saveDirectEvmTokenPending(state, complete)
    expect(directEvmTokenPaymentBlocksNewTransactions(state)).toBe(false)
    state.setItem(directEvmTokenPaymentPendingKey, JSON.stringify({ ...payment, total: '1200000' }))
    expect(() => readDirectEvmTokenPending(state)).toThrow(/saved token payment/)

    const deployment = { ...base, allowedTokens: [{ symbol: 'USDC', address: token }] }
    const settlement = new Interface(DIRECT_EVM_ROUTER_ABI)
    const event = settlement.encodeEventLog(settlement.getEvent('PaymentSettled')!, [
      payment.orderId, payment.payer, payment.merchant, token, BigInt(payment.principal), BigInt(payment.fee), payment.deadline,
    ])
    const settleFixture = fixture({ allowance: 0n })
    const settlementHash = `0x${'ef'.repeat(32)}`
    settleFixture.setReceipt({ status: '0x1', logs: [{ address: router, topics: event.topics, data: event.data }] })
    // The helper checks the event asset against the expected token after revalidating router settings.
    await expect(verifyDirectEvmSettlement(settleFixture.rpc, deployment, payment, settlementHash, token)).resolves.toBeUndefined()
    await expect(verifyDirectEvmSettlement(settleFixture.rpc, deployment, payment, settlementHash, ZeroAddress)).rejects.toThrow(/does not match/)
  })
})
