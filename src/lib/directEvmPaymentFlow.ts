import { Interface, ZeroAddress, formatEther, formatUnits, getAddress, getBytes, parseEther, parseUnits, sha256 } from 'ethers'
import type { EvmNetwork, NativePending, NativeReview, NativeRpc } from './nativeSend'
import { clearNativePending, nativeIntent, prepareNativeReview, readNativePending } from './nativeSend'

export const PDAO_EVM_DIRECT_PAYMENT_TREASURY = '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F'
export const DIRECT_EVM_NETWORKS = ['ethereum', 'base', 'arbitrum', 'robinhood', 'arc'] as const satisfies readonly EvmNetwork[]
export const DIRECT_EVM_FEE_BPS = 1_000n
export const directEvmPaymentPendingKey = 'pdao-direct-evm-payment-pending-v1'

export const DIRECT_EVM_ROUTER_ABI = [
  'function feeRecipient() view returns (address)',
  'function FEE_BPS() view returns (uint256)',
  'function paymentTokenCount() view returns (uint256)',
  'function paymentTokens(uint256) view returns (address)',
  'function isPaymentToken(address) view returns (bool)',
  'function payNative(address payable merchant,uint256 merchantPrincipal,bytes32 orderId,uint64 deadline) payable returns (uint256 pdaoFee)',
  'function payToken(address token,address merchant,uint256 merchantPrincipal,bytes32 orderId,uint64 deadline) returns (uint256 pdaoFee)',
  'event PaymentSettled(bytes32 indexed orderId,address indexed payer,address indexed merchant,address asset,uint256 merchantPrincipal,uint256 pdaoFee,uint64 deadline)',
] as const
const routerInterface = new Interface(DIRECT_EVM_ROUTER_ABI)
const erc20Interface = new Interface([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
])
const chainIds: Record<(typeof DIRECT_EVM_NETWORKS)[number], number> = { ethereum: 1, base: 8453, arbitrum: 42161, robinhood: 4663, arc: 5042 }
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

export type DirectEvmTokenPaymentInput = Readonly<{
  network: DirectEvmNetwork
  payer: string
  merchant: string
  amount: string
  tokenAddress: string
  orderId: string
  deadline: number
}>

export type DirectEvmTokenAction = 'reset-approval' | 'approve' | 'pay'
export type DirectEvmTokenPaymentReview = Readonly<{
  input: DirectEvmTokenPaymentInput
  router: string
  token: Readonly<{ symbol: string; address: string; decimals: number }>
  principal: bigint
  fee: bigint
  total: bigint
  allowance: bigint
  action: DirectEvmTokenAction
  nativeReview: Extract<NativeReview, { chain: 'evm' }>
}>

export type DirectEvmTokenPaymentStage = DirectEvmTokenAction | 'review' | 'payment-ready' | 'confirmed' | 'failed'
export type DirectEvmTokenPaymentPending = Readonly<{
  schema: 'pdao-direct-evm-token-payment-pending/v1'
  id: string
  nativePendingId: string | null
  transactionHash: string | null
  stage: DirectEvmTokenPaymentStage
  network: DirectEvmNetwork
  router: string
  payer: string
  merchant: string
  tokenAddress: string
  symbol: string
  decimals: number
  orderId: string
  deadline: number
  principal: string
  fee: string
  total: string
  createdAt: number
}>

export const directEvmTokenPaymentPendingKey = 'pdao-direct-evm-token-payment-pending-v1'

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
  if (payer === deployment.feeRecipient || merchant === payer || merchant === deployment.feeRecipient || merchant === deployment.router) {
    throw new Error('Choose a paying wallet and merchant address that are both different from the PDAO fee address and each other.')
  }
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

function decodeTokenSymbol(value: unknown): string {
  if (typeof value !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(value)) throw new Error('The payment token details could not be verified.')
  try {
    const decoded = erc20Interface.decodeFunctionResult('symbol', value)[0]
    if (typeof decoded === 'string' && decoded.trim()) return decoded.trim()
  } catch { /* Some legacy tokens encode symbol as bytes32. */ }
  if (!/^0x[\da-f]{64}$/i.test(value)) throw new Error('The payment token details could not be verified.')
  const bytes = getBytes(value)
  const end = bytes.indexOf(0)
  const symbol = new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(0, end < 0 ? bytes.length : end)).trim()
  if (!symbol || symbol.length > 12 || !/^[A-Z0-9]+$/.test(symbol)) throw new Error('The payment token details could not be verified.')
  return symbol
}

function parseDirectEvmTokenAmount(input: string, decimals: number): bigint {
  const value = input.trim()
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36 ||
      !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error('Enter a valid token amount.')
  const fraction = value.split('.')[1] ?? ''
  if (fraction.length > decimals) throw new Error(`Use no more than ${decimals} decimal places for this token.`)
  const units = parseUnits(value, decimals)
  if (units <= 0n || units > maxUint256) throw new Error('Enter a positive token amount within the network limit.')
  return units
}

export function formatDirectEvmTokenAmount(units: bigint, decimals: number): string {
  return formatUnits(units, decimals)
}

export function newDirectEvmTokenPaymentInput(
  network: DirectEvmNetwork, payer: string, merchant: string, amount: string, tokenAddress: string, now = Date.now(),
): DirectEvmTokenPaymentInput {
  const orderIdBytes = crypto.getRandomValues(new Uint8Array(32))
  const orderId = `0x${Array.from(orderIdBytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
  return Object.freeze({ network, payer: canonicalAddress(payer, 'payer'), merchant: merchant.trim(), amount: amount.trim(),
    tokenAddress: canonicalAddress(tokenAddress, 'token'), orderId, deadline: Math.floor(now / 1000) + 15 * 60 })
}

export function createDirectEvmTokenCall(input: DirectEvmTokenPaymentInput, deployment: DirectEvmDeployment,
  token: Readonly<{ symbol: string; address: string; decimals: number }>) {
  if (input.network !== deployment.network) throw new Error('The checkout deployment does not match the selected network.')
  if (!Number.isSafeInteger(input.deadline) || input.deadline <= Math.floor(Date.now() / 1000)) throw new Error('The checkout review expired. Review the payment again.')
  if (!/^0x[\da-f]{64}$/i.test(input.orderId) || /^0x0{64}$/i.test(input.orderId)) throw new Error('The payment order is invalid.')
  const payer = canonicalAddress(input.payer, 'payer')
  const merchant = canonicalAddress(input.merchant, 'merchant')
  const tokenAddress = canonicalAddress(input.tokenAddress, 'token')
  const configured = deployment.allowedTokens.find(row => row.address.toLowerCase() === tokenAddress.toLowerCase())
  if (!configured || configured.symbol !== token.symbol || token.address.toLowerCase() !== tokenAddress.toLowerCase()) {
    throw new Error('Choose a verified payment token for this network.')
  }
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) throw new Error('The payment token decimals could not be verified.')
  if (payer === deployment.feeRecipient || merchant === payer || merchant === deployment.feeRecipient || merchant === deployment.router) {
    throw new Error('Choose a paying wallet and merchant address that are both different from the PDAO fee address and each other.')
  }
  if (merchant === tokenAddress) throw new Error('Choose a merchant address different from the selected token contract.')
  const principal = parseDirectEvmTokenAmount(input.amount, token.decimals)
  const fee = directEvmFeeFor(principal)
  if (principal > maxUint256 - fee) throw new Error('The payment amount exceeds the network limit.')
  const total = principal + fee
  const data = routerInterface.encodeFunctionData('payToken', [tokenAddress, merchant, principal, input.orderId, input.deadline])
  return Object.freeze({ payer, merchant, tokenAddress, principal, fee, total, data, orderId: input.orderId.toLowerCase() })
}

export async function prepareDirectEvmTokenPayment(
  rpc: NativeRpc, input: DirectEvmTokenPaymentInput, deployment: DirectEvmDeployment,
): Promise<DirectEvmTokenPaymentReview> {
  await assertDirectEvmRouter(rpc, deployment)
  const configured = deployment.allowedTokens.find(row => row.address.toLowerCase() === input.tokenAddress.toLowerCase())
  if (!configured) throw new Error('Choose a verified payment token for this network.')
  const call = async (tokenAddress: string, signature: string, args: readonly unknown[] = []) => {
    const data = erc20Interface.encodeFunctionData(signature, [...args])
    return rpc.read('evm', 'eth_call', [{ to: tokenAddress, data }, 'latest'], value => {
      if (typeof value !== 'string' || !/^0x[\da-f]*$/i.test(value)) throw new Error('The payment token returned an invalid response.')
      return value
    }, false, false, deployment.network)
  }
  const [symbolData, decimalsData] = await Promise.all([
    call(configured.address, 'symbol'), call(configured.address, 'decimals'),
  ])
  const symbol = decodeTokenSymbol(symbolData)
  const decimalsResult = erc20Interface.decodeFunctionResult('decimals', decimalsData)[0]
  const decimals = Number(decimalsResult)
  if (symbol !== configured.symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('The token does not match the verified payment token list.')
  }
  const token = Object.freeze({ symbol, address: canonicalAddress(configured.address, 'token'), decimals })
  const core = createDirectEvmTokenCall(input, deployment, token)
  const [balance, allowance] = await Promise.all([
    call(token.address, 'balanceOf', [core.payer]).then(value => BigInt(erc20Interface.decodeFunctionResult('balanceOf', value)[0])),
    call(token.address, 'allowance', [core.payer, deployment.router]).then(value => BigInt(erc20Interface.decodeFunctionResult('allowance', value)[0])),
  ])
  if (balance < core.total) throw new Error(`Your ${symbol} balance does not cover the payment and its fee.`)
  let action: DirectEvmTokenAction
  let to: string
  let data: string
  if (allowance === core.total) {
    action = 'pay'; to = deployment.router; data = core.data
  } else if (allowance > 0n) {
    // Reset first so tokens such as USDT can safely accept the exact next allowance.
    action = 'reset-approval'; to = token.address
    data = erc20Interface.encodeFunctionData('approve', [deployment.router, 0n])
  } else {
    action = 'approve'; to = token.address
    data = erc20Interface.encodeFunctionData('approve', [deployment.router, core.total])
  }
  const intent = nativeIntent(`direct-token-payment:${input.orderId}:${action}`, 'evm', core.payer, to, '0', input.network, data)
  const nativeReview = await prepareNativeReview(rpc, intent)
  if (nativeReview.chain !== 'evm' || nativeReview.intent.units !== 0n || nativeReview.intent.to !== to || nativeReview.intent.data !== data) {
    throw new Error('The prepared token payment does not match the reviewed action.')
  }
  return Object.freeze({ input: Object.freeze({ ...input, payer: core.payer, merchant: core.merchant, amount: input.amount.trim(), tokenAddress: token.address }),
    router: deployment.router, token, principal: core.principal, fee: core.fee, total: core.total, allowance, action, nativeReview })
}

export async function verifyDirectEvmTokenApproval(
  rpc: NativeRpc, pending: Pick<DirectEvmTokenPaymentPending, 'network' | 'tokenAddress' | 'payer' | 'router'>,
  transactionHash: string, expectedAllowance: bigint,
): Promise<void> {
  const receipt = await rpc.read('evm', 'eth_getTransactionReceipt', [transactionHash], value => {
    if (value === null) return null
    const row = object(value)
    if (typeof row.status !== 'string' || !Array.isArray(row.logs)) throw new Error('The token approval receipt is incomplete.')
    return row
  }, false, false, pending.network)
  if (!receipt || quantity(receipt.status) !== 1n) throw new Error('The token approval has not been confirmed successfully.')
  const topic = erc20Interface.getEvent('Approval')!.topicHash.toLowerCase()
  const matches = receipt.logs.filter((raw: unknown) => {
    const log = object(raw)
    return typeof log.address === 'string' && log.address.toLowerCase() === pending.tokenAddress.toLowerCase() &&
      Array.isArray(log.topics) && String(log.topics[0]).toLowerCase() === topic
  })
  if (matches.length !== 1) throw new Error('The token receipt does not prove one exact wallet approval.')
  let parsed
  try { parsed = erc20Interface.parseLog({ topics: object(matches[0]).topics, data: object(matches[0]).data }) }
  catch { throw new Error('The token approval receipt is invalid.') }
  const args = parsed!.args
  if (canonicalAddress(args.owner, 'approval owner') !== pending.payer || canonicalAddress(args.spender, 'approval spender') !== pending.router || BigInt(args.value) !== expectedAllowance) {
    throw new Error('The token approval does not match this payment and its exact limit.')
  }
  const allowanceData = erc20Interface.encodeFunctionData('allowance', [pending.payer, pending.router])
  const allowanceResult = await rpc.read('evm', 'eth_call', [{ to: pending.tokenAddress, data: allowanceData }, 'latest'], value => {
    if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value)) throw new Error('The token allowance could not be verified.')
    return value
  }, false, false, pending.network)
  const allowance = BigInt(erc20Interface.decodeFunctionResult('allowance', allowanceResult)[0])
  if (allowance !== expectedAllowance) throw new Error('The current token approval does not match the verified amount.')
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

export function createDirectEvmTokenPending(
  input: DirectEvmTokenPaymentInput, deployment: DirectEvmDeployment, review: DirectEvmTokenPaymentReview, now = Date.now(),
): DirectEvmTokenPaymentPending {
  return Object.freeze({
    schema: 'pdao-direct-evm-token-payment-pending/v1', id: crypto.randomUUID(), nativePendingId: null, stage: 'review',
    transactionHash: null,
    network: input.network, router: deployment.router, payer: review.input.payer, merchant: review.input.merchant,
    tokenAddress: review.token.address, symbol: review.token.symbol, decimals: review.token.decimals,
    orderId: input.orderId.toLowerCase(), deadline: input.deadline, principal: review.principal.toString(),
    fee: review.fee.toString(), total: review.total.toString(), createdAt: now,
  })
}

export function matchesDirectEvmTokenNativePending(
  payment: DirectEvmTokenPaymentPending, native: NativePending,
): boolean {
  try {
    if (!['reset-approval', 'approve', 'pay'].includes(payment.stage) || native.chain !== 'evm' ||
        native.network !== payment.network || native.from.toLowerCase() !== payment.payer.toLowerCase() || native.units !== '0') return false
    const expectedTo = payment.stage === 'pay' ? payment.router : payment.tokenAddress
    const expectedData = payment.stage === 'pay'
      ? routerInterface.encodeFunctionData('payToken', [payment.tokenAddress, payment.merchant, BigInt(payment.principal), payment.orderId, payment.deadline])
      : erc20Interface.encodeFunctionData('approve', [payment.router, payment.stage === 'reset-approval' ? 0n : BigInt(payment.total)])
    return native.to.toLowerCase() === expectedTo.toLowerCase() && typeof native.data === 'string' &&
      native.data.toLowerCase() === expectedData.toLowerCase()
  } catch {
    return false
  }
}

export function updateDirectEvmTokenPending(
  pending: DirectEvmTokenPaymentPending, stage: DirectEvmTokenPaymentStage,
  nativePendingId = pending.nativePendingId, transactionHash = pending.transactionHash,
): DirectEvmTokenPaymentPending {
  if (!['reset-approval', 'approve', 'pay', 'review', 'payment-ready', 'confirmed', 'failed'].includes(stage) ||
      (nativePendingId !== null && (!nativePendingId || typeof nativePendingId !== 'string')) ||
      (transactionHash !== null && (typeof transactionHash !== 'string' || !/^0x[\da-f]{64}$/i.test(transactionHash)))) {
    throw new Error('The saved token payment recovery stage is invalid.')
  }
  return Object.freeze({ ...pending, stage, nativePendingId, transactionHash: transactionHash?.toLowerCase() ?? null })
}

export function readDirectEvmTokenPending(storage: DirectEvmStorage): DirectEvmTokenPaymentPending | null {
  const raw = storage.getItem(directEvmTokenPaymentPendingKey)
  if (raw === null) return null
  const row = object(JSON.parse(raw))
  const stages: DirectEvmTokenPaymentStage[] = ['reset-approval', 'approve', 'pay', 'review', 'payment-ready', 'confirmed', 'failed']
  const transactionHash = row.transactionHash ?? null
  if (row.schema !== 'pdao-direct-evm-token-payment-pending/v1' || typeof row.id !== 'string' || !row.id ||
      (row.nativePendingId !== null && (typeof row.nativePendingId !== 'string' || !row.nativePendingId)) ||
      (transactionHash !== null && (typeof transactionHash !== 'string' || !/^0x[\da-f]{64}$/i.test(transactionHash))) ||
      !stages.includes(row.stage) || !DIRECT_EVM_NETWORKS.includes(row.network) ||
      !Number.isSafeInteger(row.decimals) || row.decimals < 0 || row.decimals > 36 ||
      typeof row.symbol !== 'string' || !/^[A-Z0-9]{2,12}$/.test(row.symbol) ||
      typeof row.orderId !== 'string' || !/^0x[\da-f]{64}$/i.test(row.orderId) || /^0x0{64}$/i.test(row.orderId) ||
      !Number.isSafeInteger(row.deadline) || !Number.isSafeInteger(row.createdAt) || row.deadline <= 0 || row.createdAt <= 0 ||
      !['principal', 'fee', 'total'].every(key => typeof row[key] === 'string' && /^(?:0|[1-9]\d{0,77})$/.test(row[key])) ||
      BigInt(row.principal) <= 0n || BigInt(row.total) !== BigInt(row.principal) + BigInt(row.fee) ||
      BigInt(row.fee) !== directEvmFeeFor(BigInt(row.principal))) {
    throw new Error('The saved token payment could not be verified. Do not start another payment yet.')
  }
  const router = canonicalAddress(row.router, 'router')
  const payer = canonicalAddress(row.payer, 'payer')
  const merchant = canonicalAddress(row.merchant, 'merchant')
  const tokenAddress = canonicalAddress(row.tokenAddress, 'token')
  if (merchant === payer || merchant === router || merchant === getAddress(PDAO_EVM_DIRECT_PAYMENT_TREASURY) ||
      (row.stage === 'payment-ready' && row.nativePendingId !== null)) {
    throw new Error('The saved token payment recovery data is inconsistent. Do not start another payment yet.')
  }
  return Object.freeze({ schema: row.schema, id: row.id, nativePendingId: row.nativePendingId, stage: row.stage,
    transactionHash: transactionHash?.toLowerCase() ?? null,
    network: row.network, router, payer, merchant, tokenAddress, symbol: row.symbol, decimals: row.decimals,
    orderId: row.orderId.toLowerCase(), deadline: row.deadline, principal: row.principal, fee: row.fee,
    total: row.total, createdAt: row.createdAt })
}

export function saveDirectEvmTokenPending(storage: DirectEvmStorage, pending: DirectEvmTokenPaymentPending): void {
  storage.setItem(directEvmTokenPaymentPendingKey, JSON.stringify(pending))
}

/** Call while holding walletTransactionSubmitLockKey; terminal state is durable before native recovery is removed. */
export function finalizeDirectEvmTokenPending(
  storage: DirectEvmStorage, expected: DirectEvmTokenPaymentPending, nativePendingId: string,
  stage: 'confirmed' | 'failed', transactionHash: string | null,
): DirectEvmTokenPaymentPending {
  const current = readDirectEvmTokenPending(storage)
  const native = readNativePending(storage)
  if (!current || JSON.stringify(current) !== JSON.stringify(expected) || current.nativePendingId !== nativePendingId ||
      !native || native.id !== nativePendingId || !matchesDirectEvmTokenNativePending(current, native)) {
    throw new Error('The saved token payment changed. Check its current status before continuing.')
  }
  const terminal = updateDirectEvmTokenPending(current, stage, native.id, transactionHash)
  saveDirectEvmTokenPending(storage, terminal)
  clearNativePending(storage, native.id)
  const complete = updateDirectEvmTokenPending(terminal, stage, null, terminal.transactionHash)
  saveDirectEvmTokenPending(storage, complete)
  return complete
}

export function clearDirectEvmTokenPending(storage: DirectEvmStorage, id: string): void {
  if (readDirectEvmTokenPending(storage)?.id === id) storage.removeItem(directEvmTokenPaymentPendingKey)
}

export function directEvmTokenPaymentBlocksNewTransactions(storage: DirectEvmStorage): boolean {
  const pending = readDirectEvmTokenPending(storage)
  return Boolean(pending && pending.stage !== 'confirmed' && pending.stage !== 'failed')
}

export function attachNativePending(pending: DirectEvmPaymentPending, nativePendingId: string): DirectEvmPaymentPending {
  if (!nativePendingId) throw new Error('The wallet payment recovery record is invalid.')
  return Object.freeze({ ...pending, nativePendingId })
}

export async function verifyDirectEvmSettlement(
  rpc: NativeRpc, deployment: DirectEvmDeployment,
  pending: Pick<DirectEvmPaymentPending, 'network' | 'router' | 'orderId' | 'payer' | 'merchant' | 'principal' | 'fee' | 'deadline'>,
  transactionHash: string, expectedAsset = ZeroAddress,
): Promise<void> {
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
      canonicalAddress(args.merchant, 'merchant') !== pending.merchant || canonicalAddress(args.asset, 'asset') !== canonicalAddress(expectedAsset, 'payment asset') ||
      BigInt(args.merchantPrincipal) !== BigInt(pending.principal) || BigInt(args.pdaoFee) !== BigInt(pending.fee) ||
      BigInt(args.deadline) !== BigInt(pending.deadline)) {
    throw new Error('The payment receipt does not match the reviewed order, payer, merchant, amount, fee, and expiry.')
  }
}

export const formatDirectEvmAmount = (units: bigint) => formatEther(units)
