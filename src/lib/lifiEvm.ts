import { createClient, getChains, getTokens } from '@lifi/sdk'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'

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
    throw new Error('LI.FI did not return a simulated EVM transaction for this route.')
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
    throw new Error('LI.FI returned route terms that differ from the selected wallet, networks or tokens.')
  const tx = route.transactionRequest!
  if (!tx.from || tx.from.toLowerCase() !== input.owner.toLowerCase() ||
      tx.chainId !== input.fromChainId || !tx.to || !/^0x[0-9a-fA-F]{40}$/.test(tx.to) ||
      typeof tx.data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(tx.data) || tx.data.length > 262_146)
    throw new Error('LI.FI returned a transaction for a different account or source network.')
  if (!input.trustedExecutionTargets.some(address => /^0x[0-9a-fA-F]{40}$/.test(address) && address.toLowerCase() === tx.to!.toLowerCase()))
    throw new Error('LI.FI returned an execution contract that is not in its trusted source-chain registry.')
  const nativeInput = input.fromToken.address.toLowerCase() === '0x0000000000000000000000000000000000000000'
  if (tx.value !== undefined && (typeof tx.value !== 'string' || !/^(?:0x(?:0|[1-9a-f][0-9a-f]*)|0|[1-9]\d*)$/i.test(tx.value)))
    throw new Error('LI.FI returned an invalid native-asset value.')
  const transactionValue = tx.value === undefined ? 0n : BigInt(tx.value)
  if ((nativeInput && transactionValue !== BigInt(input.fromAmount)) || (!nativeInput && transactionValue !== 0n))
    throw new Error('LI.FI returned a source transaction with an unexpected native-asset value.')
  if (route.estimate.approvalAddress !== '0x0000000000000000000000000000000000000000' &&
      (!/^0x[0-9a-fA-F]{40}$/.test(route.estimate.approvalAddress) ||
        !input.trustedApprovalSpenders.some(address => address.toLowerCase() === route.estimate.approvalAddress.toLowerCase())))
    throw new Error('LI.FI returned an invalid token approval address.')
  return route
}

async function walletApiRequest(
  path: string,
  body: unknown,
  { getToken, signal, fetchImpl = fetch, headers: extraHeaders = {} }: WalletApiOptions,
) {
  if (!['/v1/trade/lifi/quote', '/v1/trade/lifi/status', '/v1/trade/evm-rpc'].includes(path))
    throw new Error('Unknown Wallet Trade API route.')
  if (globalThis.window?.PDAO_CONFIG?.walletApi?.origin !== BILLING_API_ORIGIN)
    throw new Error('The protected Wallet Trade API is not configured for this release.')
  if (path === '/v1/trade/evm-rpc' && globalThis.window?.PDAO_CONFIG?.walletApi?.alchemyEvmTradeRpc !== true)
    throw new Error('The protected Alchemy EVM Trade RPC is not configured for this release.')
  const timeout = AbortSignal.timeout(15_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let token: string | undefined
  try {
    token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), requestSignal)
  } catch (error) {
    requestSignal.throwIfAborted()
    const code = error && typeof error === 'object' && 'error' in error ? String(error.error) : ''
    if (['login_required', 'consent_required', 'interaction_required', 'missing_refresh_token'].includes(code))
      throw new Error('Sign in again to authorize protected Wallet Trade requests.')
    throw new Error('Wallet Trade API authorization is unavailable.')
  }
  if (typeof token !== 'string' || !token || /\s/.test(token))
    throw new Error('Wallet Trade API authorization is unavailable.')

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
    throw new Error('Sign in again to authorize protected Wallet Trade requests.')
  const length = Number(response.headers.get('content-length') ?? 0)
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json') ||
      (Number.isFinite(length) && length > 512_000))
    throw new Error('The protected Wallet Trade request is unavailable.')
  let result: unknown
  try {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > 512_000) throw new Error()
    result = JSON.parse(text)
  } catch {
    throw new Error('The protected Wallet Trade API returned an invalid response.')
  }
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw new Error('The protected Wallet Trade API returned an invalid response.')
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
    throw new Error('Invalid Alchemy EVM Trade RPC request.')
  }
  const result = await walletApiRequest('/v1/trade/evm-rpc', {
    jsonrpc: '2.0',
    id: 1,
    method,
    params,
  }, { ...options, headers: { ...options.headers, 'x-pdao-chain-id': String(chainId) } })
  if (result.jsonrpc !== '2.0' || result.id !== 1 ||
      Object.hasOwn(result, 'result') === Object.hasOwn(result, 'error')) {
    throw new Error('The protected Alchemy EVM Trade RPC returned an invalid response.')
  }
  if (Object.hasOwn(result, 'error')) throw new Error(`Alchemy could not complete ${method} on the selected network.`)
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
    throw new Error('The Wallet API did not return a protected, user-reviewed LI.FI quote.')
  return validateLifiEvmQuote(result.quote, input)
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
    throw new Error('LI.FI status does not match the original source transaction.')
  return status
}
