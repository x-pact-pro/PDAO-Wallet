export type EvmFeeReview =
  | Readonly<{ type: 0; gasPrice: bigint }>
  | Readonly<{ type: 2; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>

export type EvmFeeRpcRead = (method: string, params: unknown[]) => Promise<unknown>

export const ARC_MIN_MAX_FEE_PER_GAS = 20_000_000_000n

const maxUint256 = (1n << 256n) - 1n

function quantity(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || value.length > 66 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) {
    throw new Error(`The network returned an invalid ${label}.`)
  }
  const parsed = BigInt(value)
  if (parsed > maxUint256) throw new Error(`The network returned an out-of-range ${label}.`)
  return parsed
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The network returned an invalid fee block.')
  return value as Record<string, unknown>
}

function max(...values: bigint[]) {
  return values.reduce((highest, value) => value > highest ? value : highest, 0n)
}

export async function reviewEvmFees(network: string, read: EvmFeeRpcRead, forceEip1559 = false): Promise<EvmFeeReview> {
  if (network !== 'arc' && !forceEip1559) {
    const gasPrice = quantity(await read('eth_gasPrice', []), 'gas price')
    if (gasPrice === 0n) throw new Error('The source chain returned a zero gas price.')
    return Object.freeze({ type: 0, gasPrice })
  }

  const [blockResult, priorityResult, gasPriceResult] = await Promise.all([
    read('eth_getBlockByNumber', ['latest', false]),
    read('eth_maxPriorityFeePerGas', []),
    read('eth_gasPrice', []),
  ])
  const baseFeePerGas = quantity(record(blockResult).baseFeePerGas, 'base fee')
  const maxPriorityFeePerGas = quantity(priorityResult, 'priority fee')
  const suggestedGasPrice = quantity(gasPriceResult, 'gas price')
  if (maxPriorityFeePerGas === 0n) throw new Error('The network did not return a positive priority fee.')
  const recommendedMaxFee = baseFeePerGas * 2n + maxPriorityFeePerGas
  if (recommendedMaxFee > maxUint256) throw new Error('The network returned an out-of-range fee recommendation.')
  const networkFloor = network === 'arc' ? ARC_MIN_MAX_FEE_PER_GAS : 0n
  const maxFeePerGas = max(recommendedMaxFee, suggestedGasPrice, networkFloor)
  if (maxFeePerGas > maxUint256 || maxPriorityFeePerGas > maxFeePerGas) {
    throw new Error('The network returned an invalid EIP-1559 fee recommendation.')
  }
  return Object.freeze({ type: 2, maxFeePerGas, maxPriorityFeePerGas })
}

export function maxEvmFeePerGas(fee: EvmFeeReview): bigint {
  return fee.type === 2 ? fee.maxFeePerGas : fee.gasPrice
}

export function evmFeeRpcFields(fee: EvmFeeReview) {
  return fee.type === 2
    ? {
        type: '0x2' as const,
        maxFeePerGas: `0x${fee.maxFeePerGas.toString(16)}`,
        maxPriorityFeePerGas: `0x${fee.maxPriorityFeePerGas.toString(16)}`,
      }
    : { type: '0x0' as const, gasPrice: `0x${fee.gasPrice.toString(16)}` }
}

export function evmFeeTransactionFields(fee: EvmFeeReview) {
  return fee.type === 2
    ? { type: 2 as const, maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas }
    : { type: 0 as const, gasPrice: fee.gasPrice }
}
