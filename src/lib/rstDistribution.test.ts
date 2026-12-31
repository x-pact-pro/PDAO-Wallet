import { describe, expect, it } from 'vitest'
import { createRstDistributionRule, usdcBaseUnits } from './rstDistribution'

const payer = '11111111111111111111111111111111'
const recipient1 = 'Stake11111111111111111111111111111111111111'
const recipient2 = 'Vote111111111111111111111111111111111111111'

describe('RST distribution rule', () => {
  it('converts USDC exactly and creates the agreed 80/20 rule', () => {
    expect(usdcBaseUnits('100')).toBe('100000000')
    expect(usdcBaseUnits('1.000001')).toBe('1000001')
    const rule = createRstDistributionRule(payer, '100', recipient1, recipient2)
    expect(rule.input.amount).toBe('100000000')
    expect(rule.recipients[0].allocation).toEqual({ operator: 'scale', value: 8000 })
    expect(rule.recipients[1].allocation).toEqual({ operator: 'complement' })
    expect(rule.settlement).toEqual({ provider: 'PDAO_PrivatePay', mode: 'public_atomic', atomic: true })
    expect(rule.authorisation).toEqual({ required: true, signer: 'PDAO_WALLET' })
  })

  it('rejects rounded amounts and repeated participants before review', () => {
    expect(() => usdcBaseUnits('1.0000001')).toThrow(/six decimal/i)
    expect(() => createRstDistributionRule(payer, '10', recipient1, recipient1)).toThrow(/three different/i)
  })
})

