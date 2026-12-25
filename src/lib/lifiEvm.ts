import { createClient, getChains, getTokens } from '@lifi/sdk'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'
import { pdaoLifiSpotFeeBpsAt, PDAO_SWAP_OFFER_ENDS_AT } from './pdaoSwapFeePolicy'

const client = createClient({ integrator: 'pdao-wallet' })
const SUPPORTED_EVM_MAINNETS = new Set([1, 8453, 42161, 4663, 5042])
type WalletApiTokenGetter = (options: BillingTokenOptions) => Promise<string | undefined>
type WalletApiOptions = {
  getToken: WalletApiTokenGetter
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  headers?: Record<string, string>
}

type LifiRouteStatus = {
  txHash: string
  fromChainId: number
  toChainId: number
  status: string
  substatus?: string
  substatusMessage?: string
  sending?: { txHash: string; from?: string; to?: string; amount?: string; tokenSymbol?: string }
  receiving?: { txHash?: string; to?: string; amount?: string; tokenSymbol?: string }
}

export type LifiEvmChain = {
  id: number
  key: string
  name: string
  chainType: string
  mainnet: boolean
  diamondAddress: string
  permit2?: string
  permit2Proxy?: string
  nativeToken: LifiEvmToken
  metamask: {
    chainId: string
    chainName: string
    nativeCurrency: { name: string; symbol: string; decimals: number }
    rpcUrls: string[]
    blockExplorerUrls: string[]
  }
}

export type LifiEvmToken = {
  chainId: number
  address: string
  symbol: string
  name: string
  decimals: number
  priceUSD?: string
  logoURI?: string
  verificationStatus?: 'verified' | 'unverified' | 'flagged'
  tags?: string[]
}

export type LifiEvmQuote = {
  id: string
  type: string
  tool: string
  action: {
    fromChainId: number
    toChainId: number
    fromAmount: string
    fromAddress?: string
    toAddress?: string
    fromToken: LifiEvmToken
    toToken: LifiEvmToken
  }
  estimate: {
    fromAmount: string
    toAmount: string
    toAmountMin: string
    approvalAddress: string
    feeCosts?: Array<{ name: string; amount: string; amountUSD?: string; token: LifiEvmToken; included: boolean }>
    gasCosts?: Array<{ amount: string; amountUSD?: string; token: LifiEvmToken; type: string }>
  }
  pdaoFeeBps?: number
  pdaoChristmasOfferApplied?: boolean
  pdaoPromotionEndsAt?: string
  transactionRequest?: {
    from?: string
    to?: string
    value?: string
    data?: string
    chainId?: number
    gasLimit?: string
    gasPrice?: string
    maxFeePerGas?: string
    maxPriorityFeePerGas?: string
    nonce?: number
    type?: number
  }
}

type LifiQuoteValidation = {
  fromChainId: number
  toChainId: number
  fromToken: LifiEvmToken
  toToken: LifiEvmToken
  fromAmount: string
  owner: string
  trustedExecutionTargets: string[]
  trustedApprovalSpenders: string[]
}

export async function loadLifiEvmChains(signal?: AbortSignal): Promise<LifiEvmChain[]> {
  const rows = await getChains(client, undefined, { signal })
  return rows.filter((row) => SUPPORTED_EVM_MAINNETS.has(row.id) && row.chainType === 'EVM' && row.mainnet &&
    Number.isSafeInteger(row.id) && row.metamask?.rpcUrls?.length > 0 &&
    Number.isInteger(row.metamask.nativeCurrency?.decimals) && row.metamask.nativeCurrency.decimals >= 0 &&
    row.metamask.nativeCurrency.decimals <= 36 &&
    row.nativeToken?.chainId === row.id && row.metamask.chainId.toLowerCase() === `0x${row.id.toString(16)}` &&
    /^0x[0-9a-fA-F]{40}$/.test(row.diamondAddress ?? ''))
    .map((row) => row as unknown as LifiEvmChain)
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function loadLifiEvmTokens(chainIds: number[], signal?: AbortSignal): Promise<Record<number, LifiEvmToken[]>> {
  const result = await getTokens(client, { chains: chainIds, extended: true }, { signal })
  const tokens: Record<number, LifiEvmToken[]> = {}
  for (const chainId of chainIds) {
    const rows = result.tokens[chainId] ?? []
    tokens[chainId] = rows.filter((token) => token.chainId === chainId && token.verificationStatus !== 'flagged' &&
      /^0x[0-9a-fA-F]{40}$/.test(token.address) && Number.isInteger(token.decimals) &&
      token.decimals >= 0 && token.decimals <= 36 && /^[\x20-\x7e]{1,32}$/.test(token.symbol) &&
      /^[\x20-\x7e]{1,80}$/.test(token.name))
      .map((token) => token as LifiEvmToken)
      .sort((a, b) => {
        const verified = Number(b.verificationStatus === 'verified') - Number(a.verificationStatus === 'verified')
        if (verified) return verified
        const value = Number(b.priceUSD ?? 0) - Number(a.priceUSD ?? 0)
        return Number.isFinite(value) && value !== 0 ? value : a.symbol.localeCompare(b.symbol)
      })
  }
  return tokens
}

export function validateLifiEvmQuote(quote: unknown, input: LifiQuoteValidation): LifiEvmQuote {
  const value = quote as LifiEvmQuote | null
  if (!value || typeof value !== 'object' || !value.estimate || !value.transactionRequest || !value.action)
    throw new Error('The quote could not be verified. Request a new route before signing.')
  const route = value
  if (route.action.fromChainId !== input.fromChainId || route.action.toChainId !== input.toChainId ||
      route.action.fromAmount !== input.fromAmount || route.action.fromAddress?.toLowerCase() !== input.owner.toLowerCase() ||
      route.action.toAddress?.toLowerCase() !== input.owner.toLowerCase() ||
      route.action.fromToken.chainId !== input.fromChainId ||
      route.action.fromToken.address.toLowerCase() !== input.fromToken.address.toLowerCase() ||
      route.action.toToken.chainId !== input.toChainId ||
      route.action.toToken.address.toLowerCase() !== input.toToken.address.toLowerCase() ||
      !/^[1-9]\d*$/.test(route.estimate.fromAmount) || route.estimate.fromAmount !== input.fromAmount ||
      !/^[1-9]\d*$/.test(route.estimate.toAmount) || !/^[1-9]\d*$/.test(route.estimate.toAmountMin) ||
      BigInt(route.estimate.toAmountMin) > BigInt(route.estimate.toAmount))
    throw new Error('This quote does not match your selected wallet, networks or tokens. Request a new quote.')
  const tx = route.transactionRequest!
  if (!tx.from || tx.from.toLowerCase() !== input.owner.toLowerCase() ||
      tx.chainId !== input.fromChainId || !tx.to || !/^0x[0-9a-fA-F]{40}$/.test(tx.to) ||
      typeof tx.data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(tx.data) || tx.data.length > 262_146)
    throw new Error('This quote does not match your wallet and sending network. No transaction was sent.')
  if (!input.trustedExecutionTargets.some(address => /^0x[0-9a-fA-F]{40}$/.test(address) && address.toLowerCase() === tx.to!.toLowerCase()))
    throw new Error('This route could not be verified for safe execution. No transaction was sent.')
  const nativeInput = input.fromToken.address.toLowerCase() === '0x0000000000000000000000000000000000000000'
  if (tx.value !== undefined && (typeof tx.value !== 'string' || !/^(?:0x(?:0|[1-9a-f][0-9a-f]*)|0|[1-9]\d*)$/i.test(tx.value)))
    throw new Error('This quote contains an invalid payment amount.')
  const transactionValue = tx.value === undefined ? 0n : BigInt(tx.value)
  if ((nativeInput && transactionValue !== BigInt(input.fromAmount)) || (!nativeInput && transactionValue !== 0n))
    throw new Error('This quote requests a different payment amount than you entered.')
  if (route.estimate.approvalAddress !== '0x0000000000000000000000000000000000000000' &&
      (!/^0x[0-9a-fA-F]{40}$/.test(route.estimate.approvalAddress) ||
        !input.trustedApprovalSpenders.some(address => address.toLowerCase() === route.estimate.approvalAddress.toLowerCase())))
    throw new Error('The token approval in this quote could not be verified. No transaction was sent.')
  return route
}

async function walletApiRequest(
  path: string,
  body: unknown,
  { getToken, signal, fetchImpl = fetch, headers: extraHeaders = {} }: WalletApiOptions,
) {
  if (!['/v1/trade/lifi/quote', '/v1/trade/lifi/status', '/v1/trade/evm-rpc'].includes(path))
    throw new Error('This trading action is not available.')
  if (globalThis.window?.PDAO_CONFIG?.walletApi?.origin !== BILLING_API_ORIGIN)
    throw new Error('Trading is temporarily unavailable in this release.')
  if (path === '/v1/trade/evm-rpc' && globalThis.window?.PDAO_CONFIG?.walletApi?.alchemyEvmTradeRpc !== true)
    throw new Error('EVM trading is temporarily unavailable in this release.')
  const timeout = AbortSignal.timeout(15_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let token: string | undefined
  try {
    token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), requestSignal)
  } catch (error) {
    requestSignal.throwIfAborted()
    const code = error && typeof error === 'object' && 'error' in error ? String(error.error) : ''
    if (['login_required', 'consent_required', 'interaction_required', 'missing_refresh_token'].includes(code))
      throw new Error('Sign in again to continue with this trade.')
    throw new Error('Sign in again to continue with this trade.')
  }
  if (typeof token !== 'string' || !token || /\s/.test(token))
    throw new Error('Sign in again to continue with this trade.')

  const response = await fetchImpl(`${BILLING_API_ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      ...extraHeaders,
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: requestSignal,
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
  if (response.status === 401 || response.status === 403)
    throw new Error('Sign in again to continue with this trade.')
  const length = Number(response.headers.get('content-length') ?? 0)
  if (response.status === 409) throw new Error('The PDAO fee changed. Request a fresh route before continuing.')
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json') ||
      (Number.isFinite(length) && length > 512_000))
    throw new Error('Could not complete the trade request. Refresh the quote and try again.')
  let result: unknown
  try {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > 512_000) throw new Error()
    result = JSON.parse(text)
  } catch {
    throw new Error('Could not verify the response for this trade.')
  }
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw new Error('Could not verify the response for this trade.')
  return result as Record<string, unknown>
}

const ALCHEMY_EVM_TRADE_CHAINS = new Set([1, 8453, 42161, 4663, 5042])
const ALCHEMY_EVM_TRADE_METHODS = new Set([
  'eth_chainId', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas',
  'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionCount', 'eth_getBalance', 'eth_sendRawTransaction',
  'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_blockNumber',
])

export async function requestAlchemyEvmRpc(
  chainId: number,
  method: string,
  params: unknown[],
  options: WalletApiOptions,
): Promise<unknown> {
  if (!ALCHEMY_EVM_TRADE_CHAINS.has(chainId) || !ALCHEMY_EVM_TRADE_METHODS.has(method) ||
      !Array.isArray(params) || params.length > 8) {
    throw new Error('Could not prepare the network request for this trade.')
  }
  const result = await walletApiRequest('/v1/trade/evm-rpc', {
    jsonrpc: '2.0',
    id: 1,
    method,
    params,
  }, { ...options, headers: { ...options.headers, 'x-pdao-chain-id': String(chainId) } })
  if (result.jsonrpc !== '2.0' || result.id !== 1 ||
      Object.hasOwn(result, 'result') === Object.hasOwn(result, 'error')) {
    throw new Error('Could not verify the network response for this trade.')
  }
  if (Object.hasOwn(result, 'error')) throw new Error('The selected network could not complete this trade request.')
  return result.result
}

export async function requestLifiEvmQuote(
  input: LifiQuoteValidation & { slippage: number; signal?: AbortSignal },
  options: WalletApiOptions,
): Promise<LifiEvmQuote> {
  const result = await walletApiRequest('/v1/trade/lifi/quote', {
    fromChainId: input.fromChainId,
    toChainId: input.toChainId,
    fromToken: input.fromToken.address,
    toToken: input.toToken.address,
    fromAddress: input.owner,
    toAddress: input.owner,
    fromAmount: input.fromAmount,
    slippage: input.slippage,
  }, { ...options, signal: options.signal ?? input.signal })
  if (result.provider !== 'lifi' || result.preparedForUserSigning !== true || result.simulationRequired !== true)
    throw new Error('A verified quote is unavailable right now. Try again shortly.')
  const policy = result.pdaoFeePolicy
  if (!policy || typeof policy !== 'object' || Array.isArray(policy))
    throw new Error('The PDAO fee policy could not be verified. Request a fresh route.')
  const record = policy as Record<string, unknown>
  const capturedAt = typeof record.capturedAt === 'string' ? Date.parse(record.capturedAt) : Number.NaN
  const expectedFeeBps = pdaoLifiSpotFeeBpsAt(capturedAt, input.fromChainId === input.toChainId)
  if (!Number.isFinite(capturedAt) || new Date(capturedAt).toISOString() !== record.capturedAt ||
      record.promotionEndsAt !== PDAO_SWAP_OFFER_ENDS_AT || record.platformFeeBps !== expectedFeeBps ||
      record.christmasOfferApplied !== (expectedFeeBps === 0))
    throw new Error('The PDAO fee policy could not be verified. Request a fresh route.')
  return { ...validateLifiEvmQuote(result.quote, input), pdaoFeeBps: expectedFeeBps,
    pdaoChristmasOfferApplied: expectedFeeBps === 0, pdaoPromotionEndsAt: PDAO_SWAP_OFFER_ENDS_AT }
}

export async function readLifiEvmStatus(input: {
  txHash: string
  fromChainId: number
  toChainId: number
  signal?: AbortSignal
}, options: WalletApiOptions): Promise<LifiRouteStatus> {
  if (!/^0x[0-9a-f]{64}$/i.test(input.txHash)) throw new Error('Enter the original EVM transaction hash.')
  const result = await walletApiRequest('/v1/trade/lifi/status', {
    txHash: input.txHash,
    fromChainId: input.fromChainId,
    toChainId: input.toChainId,
  }, { ...options, signal: options.signal ?? input.signal })
  const status = result as unknown as LifiRouteStatus & { provider?: unknown }
  if ((status.provider !== undefined && status.provider !== 'lifi') ||
      status.txHash?.toLowerCase() !== input.txHash.toLowerCase() ||
      status.fromChainId !== input.fromChainId || status.toChainId !== input.toChainId ||
      status.sending?.txHash?.toLowerCase() !== input.txHash.toLowerCase())
    throw new Error('The route status does not match the transaction you entered.')
  return status
}
