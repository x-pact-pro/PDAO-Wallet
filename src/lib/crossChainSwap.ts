import bs58 from 'bs58'
import { getAddress } from 'ethers/address'

export type SwapChain = 'ethereum' | 'solana'
export const nativeAsset = {
  ethereum: { id: 1, token: '0x0000000000000000000000000000000000000000', decimals: 18, symbol: 'ETH' },
  solana: { id: 7565164, token: '11111111111111111111111111111111', decimals: 9, symbol: 'SOL' },
} as const
const usdc = { ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', solana: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }
export const oppositeChain = (source: SwapChain): SwapChain => source === 'ethereum' ? 'solana' : 'ethereum'
export type SwapTerms = Readonly<{ source: SwapChain; input: string; recipient: string }>
export type SwapEstimate = SwapTerms & Readonly<{ output: string; fixedFee: string; costs: string[]; readAt: number; expiresAt: number }>
export type TrackedOrder = { id: string; source: SwapChain; recipient: string; sourceTx: string | null; destinationTx: string | null; state: string; readAt: number }
const estimateUrl = 'https://dln.debridge.finance/v1.0/dln/order/create-tx'
const trackingUrl = 'https://dln-api.debridge.finance/api/Orders/'
const lifetime = 30_000
function row(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function chain(value: unknown): value is SwapChain { return value === 'ethereum' || value === 'solana' }
function units(value: unknown): value is string { return typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 1n << 256n }
function positive(value: unknown): value is string { return units(value) && value !== '0' }
function error(message: string): never { throw new Error(message) }
function address(network: SwapChain, input: string) {
  if (typeof input === 'string') {
    const v = input.trim()
    if (network === 'ethereum' && /^0x[\da-f]{40}$/i.test(v)) { try { return getAddress(v) } catch { /* invalid checksum */ } }
    if (network === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) && bs58.decode(v).length === 32) return v
  }
  return error(`Enter a valid ${network === 'ethereum' ? 'Ethereum' : 'Solana'} recipient address.`)
}
export function displaySwapUnits(value: string, decimals: number) {
  const padded = value.padStart(decimals + 1, '0'), point = padded.length - decimals
  const fraction = padded.slice(point).replace(/0+$/, '')
  return padded.slice(0, point) + (fraction ? '.' + fraction : '')
}
export function makeSwapTerms(source: SwapChain, amount: string, receiver: string): SwapTerms {
  if (!chain(source)) return error('Unsupported source chain.')
  const digits = nativeAsset[source].decimals, dest = oppositeChain(source), recipient = address(dest, receiver)
  if (recipient === nativeAsset[dest].token) return error('Enter the receiving wallet address.')
  if (amount.length > 80 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount)) return error('Enter a positive decimal amount.')
  const [whole, fraction = ''] = amount.split('.')
  if (fraction.length > digits) return error(`Use at most ${digits} decimal places.`)
  const input = BigInt(whole + fraction.padEnd(digits, '0')).toString()
  if (!positive(input) || (source === 'solana' && BigInt(input) >= (1n << 64n))) return error('Amount is outside the native asset range.')
  return { source, recipient, input }
}
function verifiedTerms(terms: SwapTerms) {
  if (!chain(terms.source) || !positive(terms.input)) return error('Invalid swap terms.')
  return makeSwapTerms(terms.source, displaySwapUnits(terms.input, nativeAsset[terms.source].decimals), terms.recipient)
}
async function publicRead(url: URL, signal?: AbortSignal, request: typeof fetch = fetch) {
  const timeout = AbortSignal.timeout(12_000)
  const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', headers: { accept: 'application/json' } })
  if (!response.ok) return error(response.status === 404 ? 'deBridge has no record for this order yet.' : `deBridge could not return this read (HTTP ${response.status}).`)
  return response
}
const feeNames: Record<string, string> = { DlnProtocolFee: 'Protocol fee', EstimatedOperatingExpenses: 'Estimated operating expenses', TakerMargin: 'Solver margin',
  PreSwapEstimatedSlippage: 'Source swap slippage allowance', AfterSwapEstimatedSlippage: 'Destination swap slippage allowance' }
function feeLine(value: unknown) {
  const cost = row(value), payload = row(cost.payload)
  if (!units(payload.feeAmount) || typeof cost.type !== 'string') return null
  const network = cost.chain === '1' ? 'ethereum' : cost.chain === '7565164' ? 'solana' : null
  if (!network || typeof cost.tokenIn !== 'string' || cost.tokenIn !== cost.tokenOut) return null
  const asset = nativeAsset[network], token = network === 'ethereum' ? cost.tokenIn.toLowerCase() : cost.tokenIn
  const name = Object.hasOwn(feeNames, cost.type) ? feeNames[cost.type] : 'Other route fee'
  if (token === asset.token) return `${name} · ${displaySwapUnits(payload.feeAmount, asset.decimals)} ${asset.symbol}`
  if (token === usdc[network]) return `${name} · ${displaySwapUnits(payload.feeAmount, 6)} USDC (${network})`
  return `${name} · ${payload.feeAmount} atomic units (${network}, ${token.slice(0, 80)})`
}
export async function estimateCrossChain(input: SwapTerms, signal?: AbortSignal, request: typeof fetch = fetch): Promise<SwapEstimate> {
  const terms = verifiedTerms(input), from = nativeAsset[terms.source], to = nativeAsset[oppositeChain(terms.source)]
  const url = new URL(estimateUrl)
  url.search = new URLSearchParams({ srcChainId: String(from.id), srcChainTokenIn: from.token, srcChainTokenInAmount: terms.input,
    dstChainId: String(to.id), dstChainTokenOut: to.token, dstChainTokenOutAmount: 'auto', dstChainTokenOutRecipient: terms.recipient, prependOperatingExpenses: 'false' }).toString()
  const start = Date.now(), response = await publicRead(url, signal, request), body = row(await response.json())
  signal?.throwIfAborted()
  const served = response.headers.get('date'), age = response.headers.get('age'), now = Date.now()
  const at = Math.min(start, served === null ? start : Date.parse(served), now - Number(age ?? 0) * 1000)
  if (!Number.isFinite(at) || (age !== null && !/^\d{1,9}$/.test(age)) || now - at >= lifetime) return error('This estimate expired. Request a fresh estimate.')
  const estimation = row(body.estimation), give = row(estimation.srcChainTokenIn), take = row(estimation.dstChainTokenOut)
  if (give.chainId !== from.id || give.address !== from.token || give.decimals !== from.decimals || give.amount !== terms.input || give.mutatedWithOperatingExpense !== false ||
    take.chainId !== to.id || take.address !== to.token || take.decimals !== to.decimals || !positive(take.amount) || (to.id === 7565164 && BigInt(take.amount) >= (1n << 64n)) || !units(body.fixFee)) {
    return error('deBridge returned different or incomplete native swap terms.')
  }
  if (!Array.isArray(estimation.costsDetails) || estimation.costsDetails.length > 32) return error('The estimate did not include a valid fee breakdown.')
  const costs: string[] = []
  for (const item of estimation.costsDetails) {
    if (row(row(item).payload).feeAmount == null) continue
    const detail = feeLine(item)
    if (!detail) return error('A route cost could not be matched to its asset.')
    costs.push(detail)
  }
  const protocol = estimation.costsDetails.filter(item => row(item).type === 'DlnProtocolFee')
  if (!units(body.protocolFee) || (body.protocolFee !== '0' && (protocol.length !== 1 || row(row(protocol[0]).payload).feeAmount !== body.protocolFee || !feeLine(protocol[0])))) {
    return error('The estimate did not identify the protocol fee and its asset.')
  }
  return { ...terms, output: take.amount, fixedFee: body.fixFee, costs, readAt: at, expiresAt: at + lifetime }
}
export function deBridgeHandoff(estimate: SwapEstimate, now = Date.now()) {
  if (!Number.isSafeInteger(estimate.readAt) || now < estimate.readAt || estimate.expiresAt !== estimate.readAt + lifetime || now >= estimate.expiresAt) return error('This estimate expired. Request a fresh estimate.')
  const { source, input, recipient } = verifiedTerms(estimate), from = nativeAsset[source], to = nativeAsset[oppositeChain(source)]
  const url = new URL('https://app.debridge.com/deswap')
  url.search = new URLSearchParams({ inputChain: String(from.id), inputCurrency: from.token, outputChain: String(to.id), outputCurrency: to.token,
    address: recipient, amount: displaySwapUnits(input, from.decimals) }).toString()
  return url.href
}
const states: Record<string, string> = { Created: 'Order created', Fulfilled: 'Solver reported fulfillment', SentUnlock: 'Solver unlock sent', ClaimedUnlock: 'Solver unlock claimed',
  OrderCancelled: 'Cancellation started', SentOrderCancel: 'Cancellation sent', SentOrderCancelled: 'Cancellation sent', ClaimedOrderCancel: 'Cancellation claimed' }
const orderId = (v: unknown): v is string => typeof v === 'string' && /^0x[\da-f]{64}$/i.test(v)
function transaction(network: SwapChain, value: unknown) {
  if (typeof value !== 'string') return null
  if (network === 'ethereum') return orderId(value) ? value.toLowerCase() : null
  return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value) && bs58.decode(value).length === 64 ? value : null
}
export async function readCrossChainOrder(idInput: string, signal?: AbortSignal, request: typeof fetch = fetch): Promise<TrackedOrder> {
  const id = idInput.trim().toLowerCase()
  if (!orderId(id)) return error('Enter the 32-byte deBridge order ID, starting with 0x.')
  const response = await publicRead(new URL(trackingUrl + id), signal, request), body = row(await response.json())
  signal?.throwIfAborted()
  const give = row(row(body.giveOfferWithMetadata).chainId).stringValue, take = row(row(body.takeOfferWithMetadata).chainId).stringValue
  const source = give === '1' && take === '7565164' ? 'ethereum' : give === '7565164' && take === '1' ? 'solana' : null
  if (row(body.orderId).stringValue !== id || !source || typeof body.state !== 'string') return error('This is not a matching Ethereum–Solana order record.')
  const dest = oppositeChain(source), receiver = row(body.receiverDst).stringValue
  if (typeof receiver !== 'string') return error('deBridge did not identify the DLN receiving address.')
  return { id, source, recipient: address(dest, receiver), state: Object.hasOwn(states, body.state) ? states[body.state] : 'Unrecognized provider state',
    sourceTx: transaction(source, row(row(body.createdSrcEventMetadata).transactionHash).stringValue), destinationTx: transaction(dest, row(row(body.fulfilledDstEventMetadata).transactionHash).stringValue), readAt: Date.now() }
}

// Store public order IDs only. Status and recipients are re-read on demand from the exact ID.
export function trackedOrders(scope: string, storage?: Pick<Storage, 'getItem'>): string[] {
  if (!scope || (!storage && typeof window === 'undefined')) return []
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(`pdao-dln-orders-v1:${encodeURIComponent(scope)}`)
    if (!raw || raw.length > 2048) return []
    const ids: unknown = JSON.parse(raw)
    return Array.isArray(ids) ? [...new Set(ids.filter(orderId).map(id => id.toLowerCase()))].slice(0, 12) : []
  } catch { return [] }
}
export function saveTrackedOrder(scope: string, id: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
  if (!scope || !orderId(id)) return error('Valid account scope and deBridge order ID required.')
  const updated = [id.toLowerCase(), ...trackedOrders(scope, storage).filter(old => old !== id.toLowerCase())].slice(0, 12)
  storage.setItem(`pdao-dln-orders-v1:${encodeURIComponent(scope)}`, JSON.stringify(updated))
  return updated
}
