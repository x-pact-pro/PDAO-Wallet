import { HDNodeWallet, TypedDataEncoder, verifyTypedData, Wallet } from 'ethers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConnectedExternalWallet } from './externalWallets'
import type { WalletRecord } from './walletVault'
import {
  confirmWalletConnectPay, localWalletConnectPaySigner, prepareWalletConnectPay, readWalletConnectPayOptions,
  readWalletConnectPayStatus, signWalletConnectPay, walletConnectPaySdkFetch,
} from './walletConnectPay'

const sdk = vi.hoisted(() => ({ getPaymentOptions: vi.fn(), getRequiredPaymentActions: vi.fn() }))
vi.mock('@walletconnect/pay', () => ({ WalletConnectPay: class {
  getPaymentOptions = sdk.getPaymentOptions
  getRequiredPaymentActions = sdk.getRequiredPaymentActions
} }))
const vault = vi.hoisted(() => ({ listWallets: vi.fn(), unlockWallet: vi.fn(), signNativeEvmTypedData: vi.fn() }))
vi.mock('./walletVault', () => vault)

const payer = Wallet.createRandom()
const recipient = '0x1111111111111111111111111111111111111111'
const token = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const tokenUnit = `caip19/eip155:8453/erc20:${token}`
const principal = payer.address.toLowerCase()
const passphrase = 'fixture vault passphrase'
const now = 1_797_000_000_000
const deadline = now / 1000 + 300
const txId = `0x${'ee'.repeat(32)}`
const appId = 'a'.repeat(32)
let id = 0
const network = vi.fn<typeof fetch>()

function payment(owner = principal) {
  const paymentId = `pay_fixture_${++id}`
  const types = {
    ReceiveWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    ],
  }
  const domain = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: token }
  const message = { from: owner, to: recipient, value: '1234567', validAfter: '0', validBefore: String(deadline - 1), nonce: `0x${'a1'.repeat(32)}` }
  const rpc = (payload: ReturnType<typeof TypedDataEncoder.getPayload>, method = 'eth_signTypedData_v4') => [{
    walletRpc: { chainId: 'eip155:8453', method, params: JSON.stringify([owner, JSON.stringify(payload)]) },
  }]
  const typed = TypedDataEncoder.getPayload(domain, types, message)
  const option = {
    id: 'opt_original', account: `eip155:8453:${owner}`,
    amount: { unit: tokenUnit, value: message.value, display: { assetSymbol: 'USDC', decimals: 6 } },
    actions: rpc(typed),
  }
  const response = {
    paymentId, info: { merchant: { name: 'Fixture merchant' }, status: 'requires_action', expiresAt: deadline,
      amount: { unit: 'iso4217/USD', value: '123', display: { assetSymbol: 'USD', decimals: 2 } } },
    options: [option],
  }
  sdk.getPaymentOptions.mockResolvedValue(response)
  sdk.getRequiredPaymentActions.mockResolvedValue(rpc(typed))
  return { paymentId, response, option, rpc, typed, domain, types, message }
}

function walletFixture() {
  const request = vi.fn(async ({ method, params }: { method: string; params?: unknown[] | object }) => {
    if (method === 'eth_accounts') return [principal]
    if (method === 'eth_chainId') return '0x2105'
    if (method !== 'eth_signTypedData_v4' || !Array.isArray(params)) throw new Error('Unexpected wallet RPC')
    const { domain, types: { EIP712Domain: _, ...types }, message } = JSON.parse(params[1])
    return payer.signTypedData(domain, types, message)
  })
  const wallet: ConnectedExternalWallet = { id: 'fixture', chain: 'evm', chainId: '0x2105',
    name: 'Fixture wallet', icon: '', address: principal, provider: { request } }
  return { wallet, request }
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const values = new Map<string, string>()
  vi.stubGlobal('window', { PDAO_CONFIG: { walletConnectPay: { appId } },
    localStorage: { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) } })
  vi.stubGlobal('fetch', network)
  sdk.getPaymentOptions.mockReset()
  sdk.getRequiredPaymentActions.mockReset()
  vault.listWallets.mockReset()
  vault.unlockWallet.mockReset()
  network.mockReset()
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('keeps review, exact local wallet approval, and one-shot submission separate on lost response', async () => {
  const { wallet, request } = walletFixture()
  const data = payment()
  const checkout = await readWalletConnectPayOptions(data.paymentId, wallet)
  expect(checkout).toMatchObject({ merchant: 'Fixture merchant', amount: { amount: '123', decimals: 2 } })
  expect(sdk.getPaymentOptions).toHaveBeenCalledWith({
    paymentLink: `https://pay.walletconnect.com/${data.paymentId}`, accounts: [data.option.account], includePaymentInfo: true,
  })
  const review = await prepareWalletConnectPay(checkout, data.option.id)
  expect(review).toMatchObject({ owner: principal, recipient, token, amount: data.message.value, expiresAt: (deadline - 1) * 1000 })
  expect(request.mock.calls.map(([args]) => args.method)).toEqual(['eth_accounts', 'eth_chainId'])
  const signed = await signWalletConnectPay(review, wallet)
  expect(network).not.toHaveBeenCalled()
  network.mockRejectedValueOnce(new Error('lost ACK'))
  const reserve = vi.fn(async () => { expect(network).not.toHaveBeenCalled() })
  expect(await confirmWalletConnectPay(signed, undefined, reserve)).toMatchObject({ status: 'unknown' })
  const [url, init] = network.mock.calls[0]
  const body = JSON.parse(String(init?.body))
  expect(url).toBe(`https://api.pay.walletconnect.com/v1/gateway/payment/${data.paymentId}/confirm`)
  expect(body.optionId).toBe(data.option.id)
  expect(body.results[0].type).toBe('walletRpc')
  expect(verifyTypedData(data.domain, data.types, data.message, body.results[0].data[0]).toLowerCase()).toBe(principal)
  await expect(confirmWalletConnectPay(signed)).rejects.toThrow()
  network.mockResolvedValueOnce(Response.json({ status: 'succeeded', isFinal: true, info: { txId } }))
  expect(await readWalletConnectPayStatus(data.paymentId)).toEqual({ paymentId: data.paymentId, status: 'succeeded', isFinal: true, txId })
  expect(network.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET'])
  expect(new Headers(network.mock.calls[1][1]?.headers).get('client-id')).toBe(new Headers(init?.headers).get('client-id'))
})

it('accepts final provider success without transaction info on confirm and original-ID recovery', async () => {
  const { wallet } = walletFixture()
  const data = payment()
  const checkout = await readWalletConnectPayOptions(data.paymentId, wallet)
  const review = await prepareWalletConnectPay(checkout, data.option.id)
  const signed = await signWalletConnectPay(review, wallet)
  const result = { paymentId: data.paymentId, status: 'succeeded', isFinal: true, txId: null }
  network.mockResolvedValueOnce(Response.json({ status: 'succeeded', isFinal: true, info: null, pollInMs: null }))
  expect(await confirmWalletConnectPay(signed)).toEqual(result)
  await expect(confirmWalletConnectPay(signed)).rejects.toThrow()
  network.mockResolvedValueOnce(Response.json({ status: 'succeeded', isFinal: true }))
  expect(await readWalletConnectPayStatus(data.paymentId)).toEqual(result)
  expect(network.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
    [`https://api.pay.walletconnect.com/v1/gateway/payment/${data.paymentId}/confirm`, 'POST'],
    [`https://api.pay.walletconnect.com/v1/gateway/payment/${data.paymentId}/status`, 'GET'],
  ])
})

it.each([
  { isFinal: false }, { paymentId: 'pay_other' }, { info: {} }, { info: { txId: null } }, { info: { txId: 'invalid' } },
])('rejects contradictory or malformed success evidence %j', async (fields) => {
  network.mockResolvedValueOnce(Response.json({ status: 'succeeded', isFinal: true, ...fields }))
  await expect(readWalletConnectPayStatus('pay_original')).rejects.toThrow(/status is unavailable/)
})

it.each(['method', 'amount', 'recipient', 'token', 'expiry', 'chain', 'extra', 'payer'] as const)(
  'rejects a changed %s before requesting a signature', async changed => {
    const { wallet, request } = walletFixture()
    const data = payment()
    const checkout = await readWalletConnectPayOptions(data.paymentId, wallet)
    const typed = structuredClone(data.typed)
    if (changed === 'amount') typed.message.value = '1234568'
    if (changed === 'recipient') typed.message.to = '0x2222222222222222222222222222222222222222'
    if (changed === 'token') typed.domain.verifyingContract = recipient
    if (changed === 'expiry') typed.message.validBefore = String(deadline + 1)
    if (changed === 'chain') typed.domain.chainId = '1'
    if (changed === 'extra') typed.message.extra = 'surprise'
    if (changed === 'payer') typed.message.from = recipient
    sdk.getRequiredPaymentActions.mockResolvedValue(data.rpc(typed, changed === 'method' ? 'eth_sendTransaction' : undefined))
    await expect(prepareWalletConnectPay(checkout, data.option.id)).rejects.toThrow(/supported, verifiable/)
    expect(request).toHaveBeenCalledTimes(2)
    expect(network).not.toHaveBeenCalled()
  },
)

it('binds an encrypted local signer without exposing the passphrase or phrase', async () => {
  const phrase = HDNodeWallet.createRandom().mnemonic!.phrase
  const signer = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0")
  let unlocked = false
  const owner = signer.address.toLowerCase()
  const record: WalletRecord = { id: 'fixture-local', evmAddress: owner, format: 1, createdAt: now,
    solanaAddress: '', ciphertext: 'cipher', salt: 'salt', iv: 'iv' }
  vault.listWallets.mockResolvedValue([record])
  vault.signNativeEvmTypedData.mockImplementation(async (_record, unlockPassphrase, domain, types, message) => {
    if (unlockPassphrase) {
      expect(unlockPassphrase).toBe(passphrase)
      unlocked = true
    }
    if (!unlocked) throw new Error('Unlock this wallet once before approving its next signature.')
    return signer.signTypedData(domain, types, message)
  })
  const local = localWalletConnectPaySigner(record, 8453)
  const data = payment(owner)
  const checkout = await readWalletConnectPayOptions(data.paymentId, local)
  const review = await prepareWalletConnectPay(checkout, data.option.id)
  await expect(signWalletConnectPay(review, local)).rejects.toThrow(/Unlock this wallet once/)
  const signed = await signWalletConnectPay(review, localWalletConnectPaySigner(record, 8453), undefined, passphrase)
  expect(vault.signNativeEvmTypedData).toHaveBeenLastCalledWith(record, passphrase, data.domain,
    expect.objectContaining({ ReceiveWithAuthorization: expect.any(Array) }), data.message)
  const nextPayment = payment(owner)
  const nextCheckout = await readWalletConnectPayOptions(nextPayment.paymentId, local)
  const nextReview = await prepareWalletConnectPay(nextCheckout, nextPayment.option.id)
  const nextSigned = await signWalletConnectPay(nextReview, local, undefined)
  expect(vault.signNativeEvmTypedData).toHaveBeenLastCalledWith(record, undefined, nextPayment.domain,
    expect.objectContaining({ ReceiveWithAuthorization: expect.any(Array) }), nextPayment.message)
  expect(network).not.toHaveBeenCalled()
  vault.listWallets.mockResolvedValue([])
  const reserve = vi.fn()
  await expect(confirmWalletConnectPay(signed, undefined, reserve)).rejects.toThrow(/no longer available/)
  expect(reserve).not.toHaveBeenCalled()
  vault.listWallets.mockResolvedValue([record])
  network.mockResolvedValueOnce(Response.json({ status: 'processing', isFinal: false }))
  expect(await confirmWalletConnectPay(signed, undefined, reserve)).toMatchObject({ status: 'processing' })
  // A second authorization can use the same already-unlocked local vault session.
  vault.listWallets.mockResolvedValue([record])
  network.mockResolvedValueOnce(Response.json({ status: 'processing', isFinal: false }))
  expect(await confirmWalletConnectPay(nextSigned, undefined, reserve)).toMatchObject({ status: 'processing' })
  const wire = String(network.mock.calls[0][1]?.body)
  expect(wire).not.toContain(phrase)
  expect(wire).not.toContain(passphrase)
  const signature = JSON.parse(wire).results[0].data[0]
  expect(verifyTypedData(data.domain, data.types, data.message, signature).toLowerCase()).toBe(owner)
})

it('blocks SDK telemetry and access to write or foreign URLs at its browser boundary', async () => {
  const telemetry = await walletConnectPaySdkFetch(new Request('https://pulse.walletconnect.org/e', { method: 'POST' }))
  expect(telemetry.status).toBe(204)
  await expect(walletConnectPaySdkFetch(new Request('https://pay-walletconnect.example/v1/gateway/payment/pay_test/options', { method: 'POST' }))).rejects.toThrow()
  await expect(walletConnectPaySdkFetch(new Request('https://api.pay.walletconnect.com/v1/gateway/payment/pay_test/confirm', { method: 'POST' }))).rejects.toThrow()
  expect(network).not.toHaveBeenCalled()
})
