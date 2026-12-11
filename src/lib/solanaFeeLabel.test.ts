import { describe, expect, it } from 'vitest'
import { solanaFeeLabel } from './solanaFeeLabel'

describe('solanaFeeLabel', () => {
  it('shows exact small transaction costs in SOL', () => {
    expect(solanaFeeLabel(5_000)).toBe('0.000005 SOL')
    expect(solanaFeeLabel(754_475)).toBe('0.000754475 SOL')
  })

  it('omits unnecessary zeroes and rejects invalid fees', () => {
    expect(solanaFeeLabel(1_000_000_000)).toBe('1 SOL')
    expect(() => solanaFeeLabel(-1)).toThrow(RangeError)
    expect(() => solanaFeeLabel(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError)
  })
})
