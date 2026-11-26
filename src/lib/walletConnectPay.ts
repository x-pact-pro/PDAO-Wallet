import { getAddress, HDNodeWallet, Signature, TypedDataEncoder, verifyTypedData } from 'ethers'
import type { WalletConnectPay } from '@walletconnect/pay'
import type { ConnectedExternalWallet } from './externalWallets'
import { isWalletConnectSigner } from './walletConnectSigner'
import { listWallets, unlockWallet, type WalletRecord } from './walletVault'
import { walletConnectPayIdPattern as PAYMENT_ID } from './paymentEntryIntent'

const API_ORIGIN = 'https://api.pay.walletconnect.com'
const SDK_API_VERSION = '2026-02-19.preview'
const PAYMENT_LINK_ORIGIN = 'https://pay.walletconnect.com'
const OPTION_ID = /^[\da-z._:/+-]{1,192}$/i
const NONCE = /^0x[\da-f]{64}$/i
const APP_ID = /^[\da-f]{32}$/i
const CLIENT_STORAGE_KEY = 'pdao.walletconnect-pay.client-id.v1'
const UINT256 = (1n << 256n) - 1n
const ZERO = '0x0000000000000000000000000000000000000000'
const USDC = new Map<number, string>([
  [1, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'],
  [8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'],
])
const DOMAIN = [
  { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
]
const AUTHORIZATION = [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
]
const PRIMARY = 'ReceiveWithAuthorization'
const KNOWN_STATUS = ['requires_action', 'processing', 'succeeded', 'failed', 'expired', 'cancelled'] as const
type Status = typeof KNOWN_STATUS[number]
type EvmWallet = Extract<ConnectedExternalWallet, { chain: 'evm' }>
type LocalSigner = Readonly<{ kind: 'local'; id: string; address: string; chainId: 1 | 8453 }>
export type WalletConnectPaySigner = EvmWallet | LocalSigner
type DisplayAmount = Readonly<{ amount: string; decimals: number; symbol: string }>
type PayOption = DisplayAmount & Readonly<{ id: string; chainId: number; token: string; expiresAt: number }>
type Checkout = Readonly<{
  paymentId: string; merchant: string; owner: string; amount: DisplayAmount; expiresAt: number
  status: Status; options: readonly PayOption[]
}>
type Review = PayOption & Readonly<{
  paymentId: string; merchant: string; owner: string; recipient: string; validAfter: number; nonce: string
}>
type Signed = Readonly<{ paymentId: string; optionId: string }>
export type WalletConnectPayStatus = Readonly<{
  paymentId: string; status: Status | 'unknown'; isFinal: boolean; txId: string | null
}>

const localSigners = new WeakMap<LocalSigner, WalletRecord>()
const checkoutSessions = new WeakMap<Checkout, { wallet: WalletConnectPaySigner; inlineActions: Map<string, unknown> }>()
type Authorization = ReturnType<typeof inspectAction>
const reviews = new WeakMap<Review, { wallet: WalletConnectPaySigner; authorization: Authorization }>()
const signatures = new WeakMap<Signed, { review: Review; wallet: WalletConnectPaySigner; signature: string }>()
const signing = new Set<string>()
const attempted = new Set<string>()
const confirming = new Set<string>()
let initialized: { appId: string; clientId: string; client?: Promise<InstanceType<typeof WalletConnectPay>> } | undefined

function unsupported(): never {
  throw new Error('This WalletConnect Pay option does not match a supported, verifiable USDC payment.')
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) unsupported()
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) unsupported()
}

function ethereumAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value) || value.toLowerCase() === ZERO) unsupported()
  try { return getAddress(value).toLowerCase() } catch { return unsupported() }
}

function uint(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,77}|0x[\da-f]{1,64})$/i.test(value)) unsupported()
  const result = BigInt(value)
  if (result > UINT256) unsupported()
  return result
}

function timestamp(value: unknown): number {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) unsupported()
  const seconds = uint(typeof value === 'number' ? String(value) : value)
  if (seconds > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))) unsupported()
  return Number(seconds) * 1000
}

function paymentIdFromLink(input: string) {
  const cleaned = input.trim()
  if (PAYMENT_ID.test(cleaned)) return cleaned
  let link: URL
  try { link = new URL(cleaned) } catch { throw new Error('Enter an official WalletConnect Pay payment link or ID.') }
  const id = link.pathname.slice(1)
  if (link.origin !== PAYMENT_LINK_ORIGIN || link.username || link.password || link.search || link.hash || !PAYMENT_ID.test(id)) {
    throw new Error('Enter an official WalletConnect Pay payment link or ID.')
  }
  return id
}

function publicAppId(): string | null {
  const id = typeof window === 'undefined' ? undefined : window.PDAO_CONFIG?.walletConnectPay?.appId
  return typeof id === 'string' && APP_ID.test(id) ? id : null
}

export function walletConnectPayConfigured() { return publicAppId() !== null }

function settings() {
  const appId = publicAppId()
  if (!appId) throw new Error('WalletConnect Pay is unavailable in this build.')
  if (initialized?.appId === appId) return initialized
  let clientId: string
  try {
    const saved = window.localStorage.getItem(CLIENT_STORAGE_KEY)
    clientId = saved && /^[\da-f-]{36}$/i.test(saved) ? saved : crypto.randomUUID()
    if (clientId !== saved) window.localStorage.setItem(CLIENT_STORAGE_KEY, clientId)
  } catch { throw new Error('WalletConnect Pay needs browser storage to recover a payment by its original ID.') }
  return initialized = { appId, clientId }
}

function gatewayHeaders(appId: string, clientId: string) {
  return { 'App-Id': appId, 'Client-Id': clientId, 'Api-Version': SDK_API_VERSION, 'WCP-Version': SDK_API_VERSION }
}

async function sdk(signal?: AbortSignal) {
  signal?.throwIfAborted()
  const active = settings()
  active.client ??= import('@walletconnect/pay').then(({ WalletConnectPay }) =>
    new WalletConnectPay({ appId: active.appId, clientId: active.clientId, baseUrl: API_ORIGIN, logger: 'silent' }))
  const client = await active.client
  signal?.throwIfAborted()
  return client
}

export function matchesWalletConnectPaySigner(wallet: ConnectedExternalWallet): wallet is EvmWallet {
  if (wallet.chain !== 'evm' || isWalletConnectSigner(wallet.provider) || typeof wallet.provider?.request !== 'function') return false
  try {
    ethereumAddress(wallet.address)
    return USDC.has(Number(uint(wallet.chainId)))
  } catch { return false }
}

export function localWalletConnectPaySigner(record: WalletRecord, chainId: 1 | 8453): LocalSigner {
  if (!USDC.has(chainId) || record.format !== 1 || !record.id) unsupported()
  const signer = Object.freeze({ kind: 'local' as const, id: record.id, address: ethereumAddress(record.evmAddress), chainId })
  localSigners.set(signer, { ...record })
  return signer
}

function isLocal(wallet: ConnectedExternalWallet | WalletConnectPaySigner): wallet is LocalSigner {
  return 'kind' in wallet && wallet.kind === 'local'
}

function sameSigner(original: WalletConnectPaySigner, selected: WalletConnectPaySigner) {
  if (isLocal(original) && isLocal(selected)) {
    const first = localSigners.get(original), second = localSigners.get(selected)
    return first && second && original.chainId === selected.chainId && original.address === selected.address &&
      first.id === second.id && first.ciphertext === second.ciphertext && first.iv === second.iv && first.salt === second.salt
  }
  return !isLocal(original) && !isLocal(selected) && original.provider === selected.provider
}

async function assertSigner(wallet: WalletConnectPaySigner, owner: string, chainId: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (isLocal(wallet)) {
    const original = localSigners.get(wallet)
    if (!original || wallet.address !== owner || wallet.chainId !== chainId) unsupported()
    const rows = await listWallets().catch(() => { throw new Error('The local wallet vault is unavailable.') })
    signal?.throwIfAborted()
    const record = rows.find(row => row.id === original.id && row.format === original.format && row.evmAddress === original.evmAddress &&
      row.ciphertext === original.ciphertext && row.iv === original.iv && row.salt === original.salt)
    if (!record) throw new Error('The selected local wallet is no longer available. Review the payment again.')
    return record
  }
  if (!matchesWalletConnectPaySigner(wallet) || ethereumAddress(wallet.address) !== owner || uint(wallet.chainId) !== BigInt(chainId)) {
    throw new Error('Select the Ethereum or Base wallet from the original payment review.')
  }
  signal?.throwIfAborted()
  const [accounts, chain] = await Promise.all([
    wallet.provider.request({ method: 'eth_accounts' }),
    wallet.provider.request({ method: 'eth_chainId' }),
  ]).catch(() => { throw new Error('Could not verify the connected wallet and network.') })
  signal?.throwIfAborted()
  if (!Array.isArray(accounts) || ethereumAddress(accounts[0]) !== owner || uint(chain) !== BigInt(chainId)) {
    throw new Error('The connected wallet or active network changed. Review the payment again.')
  }
}

function displayAmount(value: unknown): DisplayAmount {
  const { value: raw, display } = record(value)
  const { decimals, assetSymbol } = record(display)
  if (typeof raw !== 'string' || !/^[1-9]\d{0,77}$/.test(raw) || uint(raw) === 0n ||
      typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18 ||
      typeof assetSymbol !== 'string' || !/^[A-Z0-9]{1,12}$/.test(assetSymbol)) unsupported()
  return Object.freeze({ amount: raw, decimals, symbol: assetSymbol })
}

function statusValue(value: unknown): Status {
  const status = KNOWN_STATUS.find(status => value === status)
  if (!status) unsupported()
  return status
}

function isFinal(status: Status) { return ['succeeded', 'failed', 'expired', 'cancelled'].includes(status) }

function statusResponse(paymentId: string, value: unknown): WalletConnectPayStatus {
  const result = record(value)
  const status = statusValue(result.status)
  if (result.isFinal !== isFinal(status) || (result.paymentId !== undefined && result.paymentId !== paymentId)) unsupported()
  const info = result.info == null ? null : record(result.info)
  let txId: string | null = null
  if (status === 'succeeded' && info !== null) {
    if (typeof info.txId !== 'string' || !NONCE.test(info.txId)) unsupported()
    txId = info.txId
  }
  return { paymentId, status, isFinal: isFinal(status), txId }
}

// The pinned SDK's WASM transport retries and emits telemetry. Limit its browser
// transport to the two read-only gateway methods. Submit is a separate single fetch.
export function walletConnectPaySdkFetch(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.origin === 'https://ingest.walletconnect.org' || url.origin === 'https://pulse.walletconnect.org') {
    const response = new Response(null, { status: 204 })
    Object.defineProperty(response, 'url', { value: url.href })
    return Promise.resolve(response)
  }
  const [, root, gateway, payment, id, action, extra] = url.pathname.split('/')
  if (url.origin !== API_ORIGIN || root !== 'v1' || gateway !== 'gateway' || payment !== 'payment' ||
      !PAYMENT_ID.test(id) || (action !== 'options' && action !== 'fetch') || extra !== undefined || request.method !== 'POST') {
    return Promise.reject(new Error('Unexpected WalletConnect Pay SDK request.'))
  }
  return fetch(request, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
  })
}

export async function readWalletConnectPayOptions(link: string, wallet: ConnectedExternalWallet | LocalSigner, signal?: AbortSignal): Promise<Checkout> {
  if (!isLocal(wallet) && !matchesWalletConnectPaySigner(wallet)) throw new Error('Select a supported Ethereum or Base wallet.')
  const paymentId = paymentIdFromLink(link)
  const owner = ethereumAddress(wallet.address)
  const chainId = isLocal(wallet) ? wallet.chainId : Number(uint(wallet.chainId))
  await assertSigner(wallet, owner, chainId, signal)
  const account = `eip155:${chainId}:${owner}`
  const client = await sdk(signal)
  const data = await client.getPaymentOptions({
    paymentLink: `${PAYMENT_LINK_ORIGIN}/${paymentId}`, accounts: [account], includePaymentInfo: true,
  }).catch(() => { throw new Error('WalletConnect Pay could not load this payment.') })
  signal?.throwIfAborted()
  const response = record(data)
  if (response.paymentId !== paymentId || !Array.isArray(response.options) || response.options.length > 32) unsupported()
  const info = record(response.info)
  const status = statusValue(info.status)
  const merchant = record(info.merchant).name
  if (typeof merchant !== 'string' || !merchant.trim() || merchant.length > 128 || /[\p{Cc}\p{Bidi_Control}]/u.test(merchant)) unsupported()
  const expiresAt = timestamp(info.expiresAt)
  const purchase = displayAmount(info.amount)
  const inlineActions = new Map<string, unknown>()
  const options: PayOption[] = []
  if (status === 'requires_action' && Date.now() >= expiresAt) throw new Error('This WalletConnect Pay request expired.')
  if (status === 'requires_action' && response.collectData != null) throw new Error('This payment requires additional customer information, which is unsupported.')
  if (status === 'requires_action') for (const raw of response.options) {
    const row = record(raw)
    if (typeof row.account !== 'string' || row.account.toLowerCase() !== account || row.collectData != null) continue
    const source = record(row.amount)
    const token = USDC.get(chainId)!
    if (typeof source.unit !== 'string' || source.unit.toLowerCase() !== `caip19/eip155:${chainId}/erc20:${token}`) continue
    const amount = displayAmount(source)
    const id = row.id
    if (amount.decimals !== 6 || amount.symbol !== 'USDC' || typeof id !== 'string' || !OPTION_ID.test(id) || inlineActions.has(id)) unsupported()
    const deadline = row.expiresAt == null ? expiresAt : Math.min(timestamp(row.expiresAt), expiresAt)
    if (deadline <= Date.now()) continue
    options.push(Object.freeze({ ...amount, id, chainId, token, expiresAt: deadline }))
    inlineActions.set(id, row.actions)
  }
  const checkout = Object.freeze({ paymentId, merchant, owner, status, amount: purchase, expiresAt, options: Object.freeze(options) })
  checkoutSessions.set(checkout, { wallet, inlineActions })
  return checkout
}

function matchesFields(value: unknown, fields: typeof DOMAIN) {
  return Array.isArray(value) && value.length === fields.length && value.every((raw, i) => {
    const field = record(raw)
    exactKeys(field, ['name', 'type'])
    return field.name === fields[i].name && field.type === fields[i].type
  })
}

function json(text: unknown, limit: number): unknown {
  if (typeof text !== 'string' || text.length > limit) unsupported()
  try { return JSON.parse(text) } catch { return unsupported() }
}

function inspectAction(actions: unknown, option: PayOption, checkout: Checkout) {
  if (!Array.isArray(actions) || actions.length !== 1) unsupported()
  const action = record(actions[0])
  if (action.type !== undefined && action.type !== 'walletRpc') unsupported()
  if (Object.keys(action).some(key => key !== 'type' && key !== 'walletRpc')) unsupported()
  const rpc = record(action.walletRpc)
  exactKeys(rpc, ['chainId', 'method', 'params'])
  if (rpc.chainId !== `eip155:${option.chainId}` || rpc.method !== 'eth_signTypedData_v4') unsupported()
  const params = json(rpc.params, 12_288)
  if (!Array.isArray(params) || params.length !== 2 || ethereumAddress(params[0]) !== checkout.owner) unsupported()
  const request = record(json(params[1], 10_240))
  exactKeys(request, ['domain', 'types', 'primaryType', 'message'])
  if (request.primaryType !== PRIMARY) unsupported()
  const types = record(request.types)
  exactKeys(types, ['EIP712Domain', PRIMARY])
  if (!matchesFields(types.EIP712Domain, DOMAIN) || !matchesFields(types[PRIMARY], AUTHORIZATION)) unsupported()
  const rawDomain = record(request.domain)
  exactKeys(rawDomain, DOMAIN.map(field => field.name))
  if (rawDomain.name !== 'USD Coin' || rawDomain.version !== '2' ||
      uint(rawDomain.chainId) !== BigInt(option.chainId) || ethereumAddress(rawDomain.verifyingContract) !== option.token) unsupported()
  const body = record(request.message)
  exactKeys(body, AUTHORIZATION.map(field => field.name))
  const from = ethereumAddress(body.from), to = ethereumAddress(body.to)
  const value = uint(body.value).toString()
  const validAfter = timestamp(body.validAfter), validBefore = timestamp(body.validBefore)
  if (from !== checkout.owner || to === from || value !== option.amount || validAfter >= Date.now() ||
      validBefore <= Date.now() || validBefore > checkout.expiresAt || validAfter >= validBefore ||
      typeof body.nonce !== 'string' || !NONCE.test(body.nonce) || /^0x0{64}$/i.test(body.nonce)) unsupported()
  const nonce = body.nonce.toLowerCase()
  const domain = { name: 'USD Coin', version: '2', chainId: option.chainId, verifyingContract: option.token }
  const message = { from, to, value, validAfter: String(validAfter / 1000), validBefore: String(validBefore / 1000), nonce }
  const authorizationTypes = { [PRIMARY]: AUTHORIZATION }
  return { domain, types: authorizationTypes, message, validAfter, validBefore,
    digest: TypedDataEncoder.hash(domain, authorizationTypes, message) }
}

export async function prepareWalletConnectPay(checkout: Checkout, optionId: string, signal?: AbortSignal): Promise<Review> {
  const session = checkoutSessions.get(checkout)
  const option = checkout.options.find(option => option.id === optionId)
  if (!session || !option || checkout.status !== 'requires_action') unsupported()
  if (attempted.has(checkout.paymentId)) throw new Error('This payment was already submitted. Check its original status.')
  if (Date.now() >= option.expiresAt) throw new Error('This payment quote expired. Load a new review.')
  const inline = inspectAction(session.inlineActions.get(optionId), option, checkout)
  const client = await sdk(signal)
  const actions = await client.getRequiredPaymentActions({ paymentId: checkout.paymentId, optionId }).catch(() => {
    throw new Error('WalletConnect Pay could not load the required payment action.')
  })
  signal?.throwIfAborted()
  const authorization = inspectAction(actions, option, checkout)
  if (inline.digest !== authorization.digest) unsupported()
  const review = Object.freeze({
    ...option, paymentId: checkout.paymentId, merchant: checkout.merchant, owner: checkout.owner,
    recipient: authorization.message.to, validAfter: authorization.validAfter, nonce: authorization.message.nonce,
    expiresAt: Math.min(option.expiresAt, authorization.validBefore),
  })
  assertCurrent(review)
  reviews.set(review, { wallet: session.wallet, authorization })
  return review
}

function assertCurrent(review: Review) {
  if (attempted.has(review.paymentId)) throw new Error('This payment was already submitted. Check its original status.')
  if (Date.now() >= review.expiresAt) throw new Error('This payment review expired. Load a new review.')
}

export async function signWalletConnectPay(review: Review, wallet: ConnectedExternalWallet | LocalSigner,
  signal?: AbortSignal, passphrase?: string): Promise<Signed> {
  const state = reviews.get(review)
  if (!state || (!isLocal(wallet) && !matchesWalletConnectPaySigner(wallet)) || !sameSigner(state.wallet, wallet)) unsupported()
  assertCurrent(review)
  if (signing.has(review.paymentId)) throw new Error('A signing request for this payment is already open.')
  signing.add(review.paymentId)
  try {
    const record = await assertSigner(wallet, review.owner, review.chainId, signal)
    assertCurrent(review)
    const { domain, types, message } = state.authorization
    let result: unknown
    if (isLocal(wallet)) {
      if (!record || !passphrase) throw new Error('Enter the local wallet passphrase to approve the reviewed payment.')
      const phrase = await unlockWallet(record, passphrase)
      signal?.throwIfAborted()
      assertCurrent(review)
      const payer = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0")
      if (payer.address.toLowerCase() !== review.owner) unsupported()
      result = await payer.signTypedData(domain, types, message)
    } else {
      const payload = JSON.stringify(TypedDataEncoder.getPayload(domain, types, message))
      result = await wallet.provider.request({ method: 'eth_signTypedData_v4', params: [review.owner, payload] }).catch(() => {
        throw new Error('The wallet did not approve this payment signature.')
      })
    }
    signal?.throwIfAborted()
    assertCurrent(review)
    if (typeof result !== 'string' || !/^0x[\da-f]{130}$/i.test(result)) unsupported()
    let signature: string
    try {
      signature = Signature.from(result).serialized
      if (verifyTypedData(domain, types, message, signature).toLowerCase() !== review.owner) unsupported()
    } catch { return unsupported() }
    await assertSigner(wallet, review.owner, review.chainId, signal)
    assertCurrent(review)
    reviews.delete(review)
    const signed = Object.freeze({ paymentId: review.paymentId, optionId: review.id })
    signatures.set(signed, { review, wallet, signature })
    return signed
  } finally { signing.delete(review.paymentId) }
}

export async function confirmWalletConnectPay(signed: Signed, signal?: AbortSignal,
  reserveBeforeDispatch?: () => Promise<void>): Promise<WalletConnectPayStatus> {
  const state = signatures.get(signed)
  if (!state) throw new Error('This payment needs its original in-memory wallet approval.')
  assertCurrent(state.review)
  if (confirming.has(signed.paymentId)) throw new Error('This payment already has a submission in progress.')
  confirming.add(signed.paymentId)
  try {
    const { appId, clientId } = settings()
    await assertSigner(state.wallet, state.review.owner, state.review.chainId, signal)
    assertCurrent(state.review)
    await reserveBeforeDispatch?.()
    signal?.throwIfAborted()
    assertCurrent(state.review)
    attempted.add(signed.paymentId)
    signatures.delete(signed)
    try {
      const response = await fetch(`${API_ORIGIN}/v1/gateway/payment/${signed.paymentId}/confirm`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...gatewayHeaders(appId, clientId) },
        body: JSON.stringify({ optionId: signed.optionId, results: [{ type: 'walletRpc', data: [state.signature] }] }),
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw new Error()
      return statusResponse(signed.paymentId, await response.json())
    } catch {
      return { paymentId: signed.paymentId, status: 'unknown', isFinal: false, txId: null }
    }
  } finally { confirming.delete(signed.paymentId) }
}

export async function readWalletConnectPayStatus(paymentId: string, signal?: AbortSignal): Promise<WalletConnectPayStatus> {
  if (!PAYMENT_ID.test(paymentId)) throw new Error('Enter the original WalletConnect Pay payment ID.')
  const { appId, clientId } = settings()
  const timeout = AbortSignal.timeout(12_000)
  const url = `${API_ORIGIN}/v1/gateway/payment/${paymentId}/status`
  try {
    const response = await fetch(url, { method: 'GET', headers: gatewayHeaders(appId, clientId),
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) throw new Error()
    return statusResponse(paymentId, await response.json())
  } catch {
    signal?.throwIfAborted()
    throw new Error('The original WalletConnect Pay status is unavailable. Check it again later.')
  }
}
