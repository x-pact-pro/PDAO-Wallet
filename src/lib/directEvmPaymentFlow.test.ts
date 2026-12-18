import { Interface, ZeroAddress, getBytes, parseEther, sha256 } from 'ethers'
import { describe, expect, it } from 'vitest'
import {
  DIRECT_EVM_NETWORKS, DIRECT_EVM_ROUTER_ABI, PDAO_EVM_DIRECT_PAYMENT_TREASURY, attachNativePending,
  createDirectEvmCall, createDirectEvmTokenCall, directEvmAvailableNetworks, directEvmFeeFor, directEvmRouterConfig, newDirectEvmPaymentInput,
  parseDirectEvmAmount, readDirectEvmPending, saveDirectEvmPending, createDirectEvmPending,
  verifyDirectEvmSettlement, type DirectEvmDeployment, type DirectEvmPaymentReview,
} from './directEvmPaymentFlow'
import { createNativeRpc } from './nativeSend'

const payer = '0x1111111111111111111111111111111111111111'
const merchant = '0x2222222222222222222222222222222222222222'
const router = '0x3333333333333333333333333333333333333333'
const orderId = `0x${'ab'.repeat(32)}`
const deployment: DirectEvmDeployment = Object.freeze({
  schema: 'pdao-direct-payment-router-deployment/v1', verification: 'verified', network: 'base', chainId: 8453,
  router, feeRecipient: PDAO_EVM_DIRECT_PAYMENT_TREASURY, feeBps: 1000, runtimeBytecodeSha256: 'cd'.repeat(32), allowedTokens: [],
})

function review(input: ReturnType<typeof newDirectEvmPaymentInput>): DirectEvmPaymentReview {
  const call = createDirectEvmCall(input, deployment)
  return {
    input, router, principal: call.principal, fee: call.fee, total: call.total,
    nativeReview: {
      chain: 'evm',
      intent: { accountId: 'direct-payment', chain: 'evm', network: 'base', from: payer, to: router, units: call.total, data: call.data },
      feeUnits: 21_000n, gas: 21_000n, fee: { type: 0, gasPrice: 1n }, nonce: 4,
    },
  }
}

function memoryStorage() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}

function settlementFixture(deployment: DirectEvmDeployment, pending: ReturnType<typeof createDirectEvmPending>) {
  const iface = new Interface(DIRECT_EVM_ROUTER_ABI)
  const code = '0x60006000'
  const configured = { ...deployment, runtimeBytecodeSha256: sha256(getBytes(code)).slice(2) }
  const callValues: Record<string, unknown[]> = {
    feeRecipient: [deployment.feeRecipient], FEE_BPS: [1000n], paymentTokenCount: [BigInt(deployment.allowedTokens.length)],
    ...Object.fromEntries(deployment.allowedTokens.map((token, index) => [`paymentTokens:${index}`, [token.address]])),
    ...Object.fromEntries(deployment.allowedTokens.map(token => [`isPaymentToken:${token.address.toLowerCase()}`, [true]])),
  }
  const event = iface.encodeEventLog(iface.getEvent('PaymentSettled')!, [
    pending.orderId, pending.payer, pending.merchant, ZeroAddress, BigInt(pending.principal), BigInt(pending.fee), pending.deadline,
  ])
  let receipt: unknown = {
    transactionHash: `0x${'ef'.repeat(32)}`, status: '0x1', logs: [{ address: deployment.router, topics: event.topics, data: event.data }],
  }
  const request = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: any[] }
    let result: unknown
    if (method === 'eth_chainId') result = `0x${deployment.chainId.toString(16)}`
    else if (method === 'eth_getCode') result = code
    else if (method === 'eth_getTransactionReceipt') result = receipt
    else if (method === 'eth_call') {
      const data = String(params[0].data)
      const fragment = iface.getFunction(data.slice(0, 10))!
      const args = iface.decodeFunctionData(fragment, data)
      const key = fragment.name === 'paymentTokens' ? `paymentTokens:${String(args[0])}`
        : fragment.name === 'isPaymentToken' ? `isPaymentToken:${String(args[0]).toLowerCase()}` : fragment.name
      result = iface.encodeFunctionResult(fragment, callValues[key] ?? [])
    } else throw new Error(`Unexpected fixture call ${method}`)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
  }) as typeof fetch
  const rpc = createNativeRpc({ solana: [], evm: [], evmByNetwork: { [deployment.network]: ['https://base.fixture'] } }, request)
  return { rpc, deployment: configured, setReceipt: (value: unknown) => { receipt = value } }
}

describe('direct EVM merchant payments', () => {
  it('uses exact 18-decimal amounts and rounds the 10% fee up to one wei', () => {
    expect(parseDirectEvmAmount('1.25')).toBe(parseEther('1.25'))
    expect(directEvmFeeFor(1n)).toBe(1n)
    expect(directEvmFeeFor(parseEther('1'))).toBe(parseEther('0.1'))
    for (const input of ['0', '-1', '01', '1.', '1e-9', '0.0000000000000000001', '1'.repeat(80)]) {
      expect(() => parseDirectEvmAmount(input)).toThrow()
    }
  })

  it('encodes the reviewed merchant, principal, order, deadline and exact total value', () => {
    const input = { network: 'base' as const, payer, merchant, amount: '1', orderId, deadline: Math.floor(Date.now() / 1000) + 600 }
    const call = createDirectEvmCall(input, deployment)
    const iface = new Interface(DIRECT_EVM_ROUTER_ABI)
    const [to, principal, order, deadline] = iface.decodeFunctionData('payNative', call.data)
    expect(to).toBe(merchant)
    expect(principal).toBe(parseEther('1'))
    expect(order).toBe(orderId)
    expect(deadline).toBe(BigInt(input.deadline))
    expect(call.fee).toBe(parseEther('0.1'))
    expect(call.value).toBe(parseEther('1.1'))
  })

  it('rejects self-payments, payer-to-treasury and router payments, wrong networks and expired orders', () => {
    const input = { network: 'base' as const, payer, merchant, amount: '0.1', orderId, deadline: Math.floor(Date.now() / 1000) + 600 }
    expect(() => createDirectEvmCall({ ...input, merchant: payer }, deployment)).toThrow('must differ')
    expect(() => createDirectEvmCall({ ...input, payer: PDAO_EVM_DIRECT_PAYMENT_TREASURY }, deployment)).toThrow('PDAO treasury')
    expect(() => createDirectEvmCall({ ...input, merchant: router }, deployment)).toThrow('must differ')
    expect(() => createDirectEvmCall({ ...input, network: 'ethereum' }, deployment)).toThrow('does not match')
    expect(() => createDirectEvmCall({ ...input, deadline: 1 }, deployment)).toThrow('expired')
  })

  it('allows the PDAO treasury as merchant and encodes the reviewed gross payment', () => {
    const input = { network: 'base' as const, payer, merchant: PDAO_EVM_DIRECT_PAYMENT_TREASURY,
      amount: '1', orderId, deadline: Math.floor(Date.now() / 1000) + 600 }
    const call = createDirectEvmCall(input, deployment)
    const [to, principal] = new Interface(DIRECT_EVM_ROUTER_ABI).decodeFunctionData('payNative', call.data)
    expect(to).toBe(PDAO_EVM_DIRECT_PAYMENT_TREASURY)
    expect(principal).toBe(parseEther('1'))
    expect(call.value).toBe(parseEther('1.1'))
  })

  it('allows PDAO treasury ERC-20 merchant checkout and records the combined total', () => {
    const tokenAddress = '0x4444444444444444444444444444444444444444'
    const token = { symbol: 'USDC', address: tokenAddress, decimals: 6 }
    const configured = { ...deployment, allowedTokens: [token] }
    const input = { network: 'base' as const, payer, merchant: PDAO_EVM_DIRECT_PAYMENT_TREASURY,
      amount: '1', tokenAddress, orderId, deadline: Math.floor(Date.now() / 1000) + 600 }
    const call = createDirectEvmTokenCall(input, configured, token)
    const [asset, recipient, principal] = new Interface(DIRECT_EVM_ROUTER_ABI).decodeFunctionData('payToken', call.data)
    expect(asset).toBe(tokenAddress)
    expect(recipient).toBe(PDAO_EVM_DIRECT_PAYMENT_TREASURY)
    expect(principal).toBe(1_000_000n)
    expect(call.total).toBe(1_100_000n)
  })

  it('rejects a token contract as the merchant address before building ERC-20 calldata', () => {
    const tokenAddress = '0x4444444444444444444444444444444444444444'
    const token = { symbol: 'USDC', address: tokenAddress, decimals: 6 }
    const configured = { ...deployment, allowedTokens: [token] }
    const input = { network: 'base' as const, payer, merchant: tokenAddress, amount: '1', tokenAddress,
      orderId, deadline: Math.floor(Date.now() / 1000) + 600 }
    expect(() => createDirectEvmTokenCall(input, configured, token)).toThrow('different from the selected token contract')
  })

  it('exposes only receipt-shaped configs for the exact chain and shared treasury', () => {
    const config = { ...deployment, allowedTokens: [] }
    const arcConfig = { ...config, network: 'arc' as const, chainId: 5042 }
    expect(DIRECT_EVM_NETWORKS).toEqual(['ethereum', 'base', 'arbitrum', 'robinhood', 'arc'])
    expect(directEvmRouterConfig('base', config)).toMatchObject({ router, network: 'base', chainId: 8453 })
    expect(directEvmRouterConfig('arc', arcConfig)).toMatchObject({ router, network: 'arc', chainId: 5042 })
    expect(directEvmRouterConfig('arc', { ...arcConfig, chainId: 4663 })).toBeNull()
    expect(directEvmRouterConfig('ethereum', config)).toBeNull()
    expect(directEvmRouterConfig('base', { ...config, feeRecipient: payer })).toBeNull()
    expect(directEvmRouterConfig('base', { ...config, verification: 'pending' })).toBeNull()
    expect(directEvmRouterConfig('base', { ...config, runtimeBytecodeSha256: 'not-a-hash' })).toBeNull()
    expect(directEvmAvailableNetworks({ evm: { base: config, arc: arcConfig } })).toEqual(['base', 'arc'])
    expect(directEvmAvailableNetworks({ evm: { arc: null } })).toEqual([])
    expect(directEvmAvailableNetworks({ evm: {} })).toEqual([])
  })

  it('persists one exact payment intent and rejects tampered recovery amounts', () => {
    const input = newDirectEvmPaymentInput('base', payer, merchant, '1')
    const pending = createDirectEvmPending(input, deployment, review(input))
    const storage = memoryStorage()
    saveDirectEvmPending(storage, pending)
    expect(readDirectEvmPending(storage)).toMatchObject({ network: 'base', router, payer, merchant, principal: parseEther('1').toString(), fee: parseEther('0.1').toString(), total: parseEther('1.1').toString() })
    storage.setItem('pdao-direct-evm-payment-pending-v1', JSON.stringify({ ...pending, total: parseEther('1.2').toString() }))
    expect(() => readDirectEvmPending(storage)).toThrow('saved direct payment')
  })

  it('round-trips a pending payment whose merchant and PDAO fee recipient are the same', () => {
    const input = newDirectEvmPaymentInput('base', payer, PDAO_EVM_DIRECT_PAYMENT_TREASURY, '1')
    const pending = createDirectEvmPending(input, deployment, review(input))
    const storage = memoryStorage()
    saveDirectEvmPending(storage, pending)
    expect(readDirectEvmPending(storage)).toMatchObject({ merchant: PDAO_EVM_DIRECT_PAYMENT_TREASURY, payer })
  })

  it('requires the verified live router and exactly matching PaymentSettled receipt evidence', async () => {
    const input = newDirectEvmPaymentInput('base', payer, merchant, '1')
    const pending = attachNativePending(createDirectEvmPending(input, deployment, review(input)), 'native-pending-1')
    const fixture = settlementFixture(deployment, pending)
    const hash = `0x${'ef'.repeat(32)}`
    await expect(verifyDirectEvmSettlement(fixture.rpc, fixture.deployment, pending, hash)).resolves.toBeUndefined()
    const iface = new Interface(DIRECT_EVM_ROUTER_ABI)
    const incorrect = iface.encodeEventLog(iface.getEvent('PaymentSettled')!, [
      pending.orderId, pending.payer, payer, ZeroAddress, BigInt(pending.principal), BigInt(pending.fee), pending.deadline,
    ])
    fixture.setReceipt({ transactionHash: hash, status: '0x1', logs: [{ address: deployment.router, topics: incorrect.topics, data: incorrect.data }] })
    await expect(verifyDirectEvmSettlement(fixture.rpc, fixture.deployment, pending, hash)).rejects.toThrow('does not match')
    await expect(verifyDirectEvmSettlement(fixture.rpc, { ...fixture.deployment, runtimeBytecodeSha256: '00'.repeat(32) }, pending, hash)).rejects.toThrow('does not match its verified deployment receipt')
  })
})
