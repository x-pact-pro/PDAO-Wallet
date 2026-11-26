import { createClient, getChains, getQuote, getStatus, getTokens } from '@lifi/sdk'

const client = createClient({ integrator: 'pdao-wallet' })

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
  return rows.filter((row) => row.chainType === 'EVM' && row.mainnet && row.id > 0 &&
    Number.isSafeInteger(row.id) && row.metamask?.rpcUrls?.length > 0 &&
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

export async function requestLifiEvmQuote(input: LifiQuoteValidation & {
  slippage: number
  signal?: AbortSignal
}): Promise<LifiEvmQuote> {
  const quote = await getQuote(client, {
    fromChain: input.fromChainId,
    fromToken: input.fromToken.address,
    fromAmount: input.fromAmount,
    fromAddress: input.owner,
    toChain: input.toChainId,
    toToken: input.toToken.address,
    toAddress: input.owner,
    slippage: input.slippage,
    skipSimulation: false,
    executionType: 'transaction',
    gasless: false,
    allowDestinationCall: false,
  }, { signal: input.signal })
  return validateLifiEvmQuote(quote, input)
}

export async function readLifiEvmStatus(input: {
  txHash: string
  fromChainId: number
  toChainId: number
  signal?: AbortSignal
}) {
  if (!/^0x[0-9a-f]{64}$/i.test(input.txHash)) throw new Error('Enter the original EVM transaction hash.')
  const status = await getStatus(client, {
    txHash: input.txHash,
    fromChain: input.fromChainId,
    toChain: input.toChainId,
  }, { signal: input.signal })
  if (status.sending?.txHash?.toLowerCase() !== input.txHash.toLowerCase())
    throw new Error('LI.FI status does not match the original source transaction.')
  return status
}
