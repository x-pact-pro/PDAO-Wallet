import { expect, it } from 'vitest'
import { delegationDraftFromAmounts } from './delegationAmounts'

const values = (direction: 'sol' | 'usdc' = 'sol') => ({
  owner: 'owner', agent: 'agent', sourceAccount: 'source', direction, strategy: 'momentum' as const,
  maxOrderSpend: direction === 'sol' ? '1.25' : '12.34', maxDailySpend: '4', maxTotalSpend: '8',
  maxOrderReserveSol: '0.01', maxDailyReserveSol: '0.04', maxTotalReserveSol: '0.08',
  minOutputPerInput: direction === 'sol' ? '4.5' : '0.000000123', maxOrders: '10', lifetimeHours: '1',
})

it('converts readable SOL limits to the existing integer mandate units', () => {
  expect(delegationDraftFromAmounts(values('sol'))).toMatchObject({
    maxOrderUnits: '1250000000', maxDailyUnits: '4000000000', maxTotalUnits: '8000000000',
    maxOrderFee: '10000000', maxDailyFee: '40000000', maxTotalFee: '80000000',
    minRateNumerator: '4500000', minRateDenominator: '1000000000',
  })
})

it('converts USDC input and SOL output using each token precision', () => {
  expect(delegationDraftFromAmounts(values('usdc'))).toMatchObject({
    maxOrderUnits: '12340000', minRateNumerator: '123', minRateDenominator: '1000000',
  })
})

it('accepts common decimal entry shortcuts without changing their value', () => {
  expect(delegationDraftFromAmounts({ ...values('sol'), maxOrderSpend: '.5' }).maxOrderUnits).toBe('500000000')
  expect(delegationDraftFromAmounts({ ...values('sol'), maxOrderSpend: '01.25' }).maxOrderUnits).toBe('1250000000')
})

it('rejects invalid amounts and precision beyond token support', () => {
  expect(() => delegationDraftFromAmounts({ ...values('usdc'), maxDailySpend: '0.0000001' })).toThrow(/decimal places/)
  expect(() => delegationDraftFromAmounts({ ...values('sol'), maxOrderSpend: '1e3' })).toThrow(/valid/)
})
