import { Interface, ZeroAddress, formatEther, getAddress, getBytes, parseEther, sha256 } from 'ethers'
import type { EvmNetwork, NativeReview, NativeRpc } from './nativeSend'
import { nativeIntent, prepareNativeReview } from './nativeSend'

export const PDAO_EVM_DIRECT_PAYMENT_TREASURY = '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F'
export const DIRECT_EVM_NETWORKS = ['ethereum', 'base', 'arbitrum', 'robinhood'] as const satisfies readonly EvmNetwork[]
export const DIRECT_EVM_FEE_BPS = 1_000n
export const directEvmPaymentPendingKey = 'pdao-direct-evm-payment-pending-v1'

export const DIRECT_EVM_ROUTER_ABI = [
  'function feeRecipient() view returns (address)',
  'function FEE_BPS() view returns (uint256)',
  'function paymentTokenCount() view returns (uint256)',
  'function paymentTokens(uint256) view returns (address)',
  'function isPaymentToken(address) view returns (bool)',
  'function payNative(address payable merchant,uint256 merchantPrincipal,bytes32 orderId,uint64 deadline) payable returns (uint256 pdaoFee)',
  'event PaymentSettled(bytes32 indexed orderId,address indexed payer,address indexed merchant,address asset,uint256 merchantPrincipal,uint256 pdaoFee,uint64 deadline)',
] as const
const routerInterface = new Interface(DIRECT_EVM_ROUTER_ABI)
const chainIds: Record<(typeof DIRECT_EVM_NETWORKS)[number], number> = { ethereum: 1, base: 8453, arbitrum: 42161, robinhood: 4663 }
const maxUint256 = (1n << 256n) - 1n
export type DirectEvmNetwork = (typeof DIRECT_EVM_NETWORKS)[number]

export type DirectEvmDeployment = Readonly<{
  schema: 'pdao-direct-payment-router-deployment/v1'
  verification: 'verified'
  network: DirectEvmNetwork
  chainId: number
  router: string
  feeRecipient: string
  feeBps: 1_000
  runtimeBytecodeSha256: string
  allowedTokens: readonly Readonly<{ symbol: string; address: string }>[]
}>

export type DirectEvmPaymentInput = Readonly<{
  network: DirectEvmNetwork
  payer: string
  merchant: string
  amount: string
  orderId: string
  deadline: number
}>

export type DirectEvmPaymentReview = Readonly<{
  input: DirectEvmPaymentInput
  router: string
  principal: bigint
  fee: bigint
  total: bigint
  nativeReview: Extract<NativeReview, { chain: 'evm' }>
}>

export type DirectEvmPaymentPending = Readonly<{
  schema: 'pdao-direct-evm-payment-pending/v1'
  id: string
  nativePendingId: string | null
  network: DirectEvmNetwork
  router: string
  payer: string
  merchant: string
  orderId: string
  deadline: number
  principal: string
  fee: string
  total: string
  createdAt: number
}>

export type DirectEvmObservation = Readonly<{
  pending: DirectEvmPaymentPending
  status: 'pending' | 'confirmed' | 'failed' | 'expired-unverified'
  transactionHash?: string
  actualFee?: bigint
  inclusionHeight?: string
}>
export type DirectEvmStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The network returned an invalid payment response.')
  return value as Record<string, any>
}

function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || value.length > 66 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) throw new Error('The network returned an invalid payment receipt.')
  return BigInt(value)
}

function canonicalAddress(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value)) throw new Error(`The ${label} address is invalid.`)
  return getAddress(value)
}

export function directEvmRouterConfig(network: DirectEvmNetwork, configInput?: unknown): DirectEvmDeployment | null {
  const candidate = configInput === undefined ? globalThis.window?.PDAO_CONFIG?.directPayment?.evm?.[network] : configInput
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  try {
    const config = candidate as Record<string, any>
    if (config.schema !== 'pdao-direct-payment-router-deployment/v1' || config.verification !== 'verified' || config.network !== network ||
        config.chainId !== chainIds[network] || config.feeBps !== Number(DIRECT_EVM_FEE_BPS) ||
        typeof config.runtimeBytecodeSha256 !== 'string' || !/^[\da-f]{64}$/i.test(config.runtimeBytecodeSha256) ||
        !Array.isArray(config.allowedTokens) || config.allowedTokens.length > 32) return null
    const feeRecipient = canonicalAddress(config.feeRecipient, 'PDAO fee recipient')
    if (feeRecipient !== getAddress(PDAO_EVM_DIRECT_PAYMENT_TREASURY)) return null
    const allowedTokens = config.allowedTokens.map((row: unknown) => {
      const token = object(row)
      if (typeof token.symbol !== 'string' || !/^[A-Z0-9]{2,12}$/.test(token.symbol)) throw new Error('Invalid token symbol.')
      return Object.freeze({ symbol: token.symbol, address: canonicalAddress(token.address, 'token') })
    })
    if (new Set(allowedTokens.map((token: { address: string }) => token.address.toLowerCase())).size !== allowedTokens.length) return null
    return Object.freeze({
      schema: config.schema, verification: config.verification, network, chainId: config.chainId,
      router: canonicalAddress(config.router, 'router'), feeRecipient, feeBps: config.feeBps,
      runtimeBytecodeSha256: config.runtimeBytecodeSha256.toLowerCase(), allowedTokens: Object.freeze(allowedTokens),
    })
  } catch { return null }
}

export function directEvmAvailableNetworks(config?: Window['PDAO_CONFIG']['directPayment']) {
  return DIRECT_EVM_NETWORKS.filter(network => directEvmRouterConfig(network, config === undefined ? undefined : config.evm?.[network]))
}

export async function assertDirectEvmRouter(rpc: NativeRpc, deployment: DirectEvmDeployment): Promise<void> {
  const read = <T>(method: string, params: unknown[], decode: (value: unknown) => T) => rpc.read('evm', method, params, decode, false, false, deployment.network)
  const code = await read('eth_getCode', [deployment.router, 'latest'], value => {
    if (typeof value !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(value)) throw new Error('The checkout router is not deployed on this network.')
    return value
  })
  if (sha256(getBytes(code)).slice(2).toLowerCase() !== deployment.runtimeBytecodeSha256) throw new Error('The checkout router does not match its verified deployment receipt.')

  const call = async <T>(signature: string, args: unknown[], decode: (value: readonly unknown[]) => T) => {
    const data = routerInterface.encodeFunctionData(signature, args)
    const result = await read('eth_call', [{ to: deployment.router, data }, 'latest'], value => {
      if (typeof value !== 'string' || !/^0x[\da-f]*$/i.test(value)) throw new Error('The checkout router returned an invalid setting.')
      return value
    })
    return decode(Array.from(routerInterface.decodeFunctionResult(signature, result)))
  }
  const recipient = await call('feeRecipient', [], result => canonicalAddress(result[0], 'PDAO fee recipient'))
  const feeBps = await call('FEE_BPS', [], result => BigInt(String(result[0])))
  const count = await call('paymentTokenCount', [], result => BigInt(String(result[0])))
  if (recipient !== deployment.feeRecipient || feeBps !== DIRECT_EVM_FEE_BPS || count !== BigInt(deployment.allowedTokens.length)) {
    throw new Error('The live checkout router settings do not match its verified deployment receipt.')
  }
  for (let index = 0; index < deployment.allowedTokens.length; index += 1) {
    const expected = deployment.allowedTokens[index].address
    const [configured, enabled] = await Promise.all([
      call('paymentTokens', [index], result => canonicalAddress(result[0], 'payment token')),
      call('isPaymentToken', [expected], result => result[0] === true),
    ])
    if (configured !== expected || !enabled) throw new Error('The live checkout token settings do not match the verified deployment receipt.')
  }
}

export function parseDirectEvmAmount(input: string): bigint {
  const value = input.trim()
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(value)) throw new Error('Enter a valid positive amount with up to 18 decimal places.')
  const units = parseEther(value)
  if (units <= 0n) throw new Error('Enter a positive amount.')
  if (units > maxUint256) throw new Error('The payment amount exceeds the network limit.')
  return units
}

export function directEvmFeeFor(principal: bigint): bigint {
  if (principal <= 0n) throw new Error('Enter a positive amount.')
  return (principal * DIRECT_EVM_FEE_BPS + 9_999n) / 10_000n
}

export function createDirectEvmCall(input: DirectEvmPaymentInput, deployment: DirectEvmDeployment) {
  if (input.network !== deployment.network) throw new Error('The checkout deployment does not match the selected network.')
  if (!Number.isSafeInteger(input.deadline) || input.deadline <= Math.floor(Date.now() / 1000)) throw new Error('The checkout review expired. Review the payment again.')
  if (!/^0x[\da-f]{64}$/i.test(input.orderId) || /^0x0{64}$/i.test(input.orderId)) throw new Error('The payment order is invalid.')
  const payer = canonicalAddress(input.payer, 'payer')
  const merchant = canonicalAddress(input.merchant, 'merchant')
  if (merchant === payer || merchant === deployment.feeRecipient || merchant === deployment.router) throw new Error('Choose a merchant address different from the paying wallet and PDAO fee address.')
  const principal = parseDirectEvmAmount(input.amount)
  const fee = directEvmFeeFor(principal)
  const total = principal + fee
  const data = routerInterface.encodeFunctionData('payNative', [merchant, principal, input.orderId, input.deadline])
  return Object.freeze({ payer, merchant, principal, fee, total, value: total, data, orderId: input.orderId.toLowerCase() })
}

export async function prepareDirectEvmPayment(rpc: NativeRpc, input: DirectEvmPaymentInput, deployment: DirectEvmDeployment): Promise<DirectEvmPaymentReview> {
  await assertDirectEvmRouter(rpc, deployment)
  const call = createDirectEvmCall(input, deployment)
  const intent = nativeIntent(`direct-payment:${input.orderId}`, 'evm', call.payer, deployment.router, formatEther(call.total), input.network, call.data)
  const nativeReview = await prepareNativeReview(rpc, intent)
  if (nativeReview.chain !== 'evm' || nativeReview.intent.units !== call.total || nativeReview.intent.to !== deployment.router || nativeReview.intent.data !== call.data) {
    throw new Error('The prepared checkout does not match the reviewed payment.')
  }
  return Object.freeze({ input: Object.freeze({ ...input, payer: call.payer, merchant: call.merchant, amount: input.amount.trim() }), router: deployment.router, principal: call.principal, fee: call.fee, total: call.total, nativeReview })
}

export function newDirectEvmPaymentInput(network: (typeof DIRECT_EVM_NETWORKS)[number], payer: string, merchant: string, amount: string, now = Date.now()): DirectEvmPaymentInput {
  const orderIdBytes = crypto.getRandomValues(new Uint8Array(32))
  const orderId = `0x${Array.from(orderIdBytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
  return Object.freeze({ network, payer: canonicalAddress(payer, 'payer'), merchant: merchant.trim(), amount: amount.trim(), orderId, deadline: Math.floor(now / 1000) + 15 * 60 })
}

export function createDirectEvmPending(input: DirectEvmPaymentInput, deployment: DirectEvmDeployment, review: DirectEvmPaymentReview, now = Date.now()): DirectEvmPaymentPending {
  return Object.freeze({
    schema: 'pdao-direct-evm-payment-pending/v1', id: crypto.randomUUID(), nativePendingId: null,
    network: input.network, router: deployment.router, payer: review.input.payer, merchant: review.input.merchant,
    orderId: input.orderId.toLowerCase(), deadline: input.deadline, principal: review.principal.toString(), fee: review.fee.toString(),
    total: review.total.toString(), createdAt: now,
  })
}

export function readDirectEvmPending(storage: DirectEvmStorage): DirectEvmPaymentPending | null {
  const raw = storage.getItem(directEvmPaymentPendingKey)
  if (raw === null) return null
  const row = object(JSON.parse(raw))
  if (row.schema !== 'pdao-direct-evm-payment-pending/v1' || typeof row.id !== 'string' || !row.id ||
      (row.nativePendingId !== null && (typeof row.nativePendingId !== 'string' || !row.nativePendingId)) ||
      !DIRECT_EVM_NETWORKS.includes(row.network) || typeof row.orderId !== 'string' || !/^0x[\da-f]{64}$/i.test(row.orderId) || /^0x0{64}$/i.test(row.orderId) ||
      !Number.isSafeInteger(row.deadline) || !Number.isSafeInteger(row.createdAt) || row.deadline <= 0 || row.createdAt <= 0 ||
      !['principal', 'fee', 'total'].every(key => typeof row[key] === 'string' && /^(?:0|[1-9]\d{0,77})$/.test(row[key])) ||
      BigInt(row.total) !== BigInt(row.principal) + BigInt(row.fee) || BigInt(row.fee) !== directEvmFeeFor(BigInt(row.principal))) {
    throw new Error('The saved direct payment could not be verified. Do not submit another payment yet.')
  }
  const router = canonicalAddress(row.router, 'router')
  const payer = canonicalAddress(row.payer, 'payer')
  const merchant = canonicalAddress(row.merchant, 'merchant')
  if (payer === merchant || merchant === router || merchant === getAddress(PDAO_EVM_DIRECT_PAYMENT_TREASURY)) {
    throw new Error('The saved payment contains an invalid merchant address. Do not submit another payment yet.')
  }
  return Object.freeze({
    schema: row.schema, id: row.id, nativePendingId: row.nativePendingId, network: row.network,
    router, payer, merchant,
    orderId: row.orderId.toLowerCase(), deadline: row.deadline, principal: row.principal, fee: row.fee, total: row.total, createdAt: row.createdAt,
  })
}

export function saveDirectEvmPending(storage: DirectEvmStorage, pending: DirectEvmPaymentPending): void {
  storage.setItem(directEvmPaymentPendingKey, JSON.stringify(pending))
}

export function clearDirectEvmPending(storage: DirectEvmStorage, id: string): void {
  if (readDirectEvmPending(storage)?.id === id) storage.removeItem(directEvmPaymentPendingKey)
}

export function attachNativePending(pending: DirectEvmPaymentPending, nativePendingId: string): DirectEvmPaymentPending {
  if (!nativePendingId) throw new Error('The wallet payment recovery record is invalid.')
  return Object.freeze({ ...pending, nativePendingId })
}

export async function verifyDirectEvmSettlement(rpc: NativeRpc, deployment: DirectEvmDeployment, pending: DirectEvmPaymentPending, transactionHash: string): Promise<void> {
  await assertDirectEvmRouter(rpc, deployment)
  const receipt = await rpc.read('evm', 'eth_getTransactionReceipt', [transactionHash], value => {
    if (value === null) return null
    const row = object(value)
    if (typeof row.status !== 'string' || quantity(row.status) > 1n || !Array.isArray(row.logs)) throw new Error('The payment receipt is incomplete.')
    return row
  }, false, false, pending.network)
  if (!receipt || quantity(receipt.status) !== 1n) throw new Error('The successful transaction receipt is not available yet.')
  const matches = receipt.logs.filter((raw: unknown) => {
    const log = object(raw)
    return typeof log.address === 'string' && log.address.toLowerCase() === pending.router.toLowerCase() &&
      Array.isArray(log.topics) && String(log.topics[0]).toLowerCase() === routerInterface.getEvent('PaymentSettled')!.topicHash.toLowerCase()
  })
  if (matches.length !== 1) throw new Error('The transaction succeeded but does not prove exactly one payment split to the reviewed merchant and PDAO fee recipient.')
  let parsed
  try { parsed = routerInterface.parseLog({ topics: object(matches[0]).topics, data: object(matches[0]).data }) }
  catch { throw new Error('The payment receipt event is invalid.') }
  const args = parsed!.args
  if (String(args.orderId).toLowerCase() !== pending.orderId || canonicalAddress(args.payer, 'payer') !== pending.payer ||
      canonicalAddress(args.merchant, 'merchant') !== pending.merchant || canonicalAddress(args.asset, 'asset') !== ZeroAddress ||
      BigInt(args.merchantPrincipal) !== BigInt(pending.principal) || BigInt(args.pdaoFee) !== BigInt(pending.fee) ||
      BigInt(args.deadline) !== BigInt(pending.deadline)) {
    throw new Error('The payment receipt does not match the reviewed order, payer, merchant, amount, fee, and expiry.')
  }
}

export const formatDirectEvmAmount = (units: bigint) => formatEther(units)
