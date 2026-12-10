export const DEFAULT_SWAP_SLIPPAGE_BPS = 50
// Keep automatic tolerance changes out of signed orders. Users may choose a
// per-swap limit up to the provider-supported range, excluding 100% because
// that would allow a zero-output order.
export const MAX_SWAP_SLIPPAGE_BPS = 9_990

export function parseTokenAmount(value: string, decimals: number): string {
  if (!/^\d+(\.\d*)?$/.test(value.trim())) throw new Error('Enter a valid positive amount.')
  const [whole, fraction = ''] = value.trim().split('.')
  if (fraction.length > decimals) throw new Error(`This asset supports up to ${decimals} decimal places.`)
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals) || '0')
  if (units <= 0n) throw new Error('Enter a positive amount.')
  return units.toString()
}

export function swapDisplayUnits(value: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals)
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return (value / scale).toString() + (fraction ? `.${fraction}` : '')
}
