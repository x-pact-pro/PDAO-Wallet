import { parseUnits } from 'ethers'

export type DelegationAmountInputs = Readonly<{
  owner: string; agent: string; sourceAccount: string; direction: 'sol' | 'usdc'; strategy: 'momentum' | 'mean_reversion' | 'dca';
  maxOrderSpend: string; maxDailySpend: string; maxTotalSpend: string;
  maxOrderReserveSol: string; maxDailyReserveSol: string; maxTotalReserveSol: string;
  minOutputPerInput: string; maxOrders: string; lifetimeHours: string;
}>

function amountInBaseUnits(value: string, decimals: number, label: string) {
  let normalized = value.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) throw new Error(`Enter a valid ${label}.`)
  if (normalized.startsWith('.')) normalized = `0${normalized}`
  if (normalized.endsWith('.')) normalized = `${normalized}0`
  try { return parseUnits(normalized, decimals).toString() }
  catch { throw new Error(`Enter ${label} with up to ${decimals} decimal places.`) }
}

/** Convert readable SOL/USDC limits to the existing integer mandate wire format. */
export function delegationDraftFromAmounts(values: DelegationAmountInputs) {
  const inputDecimals = values.direction === 'sol' ? 9 : 6
  const outputDecimals = values.direction === 'sol' ? 6 : 9
  const inputSymbol = values.direction === 'sol' ? 'SOL' : 'USDC'
  const outputSymbol = values.direction === 'sol' ? 'USDC' : 'SOL'
  return {
    owner: values.owner, agent: values.agent, sourceAccount: values.sourceAccount,
    direction: values.direction, strategy: values.strategy,
    maxOrderUnits: amountInBaseUnits(values.maxOrderSpend, inputDecimals, `per-order ${inputSymbol} limit`),
    maxDailyUnits: amountInBaseUnits(values.maxDailySpend, inputDecimals, `daily ${inputSymbol} limit`),
    maxTotalUnits: amountInBaseUnits(values.maxTotalSpend, inputDecimals, `total ${inputSymbol} limit`),
    maxOrderFee: amountInBaseUnits(values.maxOrderReserveSol, 9, 'per-order SOL reserve'),
    maxDailyFee: amountInBaseUnits(values.maxDailyReserveSol, 9, 'daily SOL reserve'),
    maxTotalFee: amountInBaseUnits(values.maxTotalReserveSol, 9, 'total SOL reserve'),
    minRateNumerator: amountInBaseUnits(values.minOutputPerInput, outputDecimals, `minimum ${outputSymbol} received`),
    minRateDenominator: amountInBaseUnits('1', inputDecimals, inputSymbol),
    maxOrders: values.maxOrders, lifetimeHours: values.lifetimeHours,
  }
}
