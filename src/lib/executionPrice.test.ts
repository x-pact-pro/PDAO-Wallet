import { expect, it } from 'vitest'
import { parseTradePriceReview, tradePriceSummary, verifiedFillPrice, type TradePriceReview, type VerifiedTradeFill } from './executionPrice'

const sol = 'So11111111111111111111111111111111111111112'
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const buy: TradePriceReview = { inputMint: sol, outputMint: usdc, inputDecimals: 9, outputDecimals: 6, inputLabel: 'SOL', outputLabel: 'USDC',
  inputUnits: '2000000000', expectedOutputUnits: '240000000', minimumOutputUnits: '238800000' }
const fill: VerifiedTradeFill = { inputMint: sol, outputMint: usdc, inputDecimals: 9, outputDecimals: 6, inputUnits: '2000000000', outputUnits: '240000000' }

it('preserves both quote and minimum in output units per one whole input, including the reverse direction', () => {
  expect(tradePriceSummary(buy)).toEqual({ direction: 'USDC per 1 SOL', quoted: '120', minimum: '119.4', realized: null, difference: null })
  const sell = { ...buy, inputMint: usdc, outputMint: sol, inputDecimals: 6, outputDecimals: 9, inputLabel: 'USDC', outputLabel: 'SOL',
    inputUnits: '240000000', expectedOutputUnits: '2000000000', minimumOutputUnits: '1980000000' }
  expect(tradePriceSummary(sell)).toMatchObject({ direction: 'SOL per 1 USDC', quoted: '≈ 0.008333333333', minimum: '0.00825' })
})

it('computes input-weighted total execution rate across fills even when the actual size differs from the reviewed size', () => {
  // 1 SOL at 100 plus 3 SOL at 130 gives 490 USDC / 4 SOL, independent of fill count.
  const actual = { ...fill, inputUnits: '4000000000', outputUnits: '490000000' }
  expect(tradePriceSummary(buy, actual)).toMatchObject({ realized: '122.5', difference: '≈ 208.3333333 bps favorable' })
  expect(tradePriceSummary(buy, { ...actual, outputUnits: '476400000' })).toMatchObject({ realized: '119.1', difference: '75 bps adverse' })
  expect(tradePriceSummary(buy, { ...actual, outputUnits: '480000000' }).difference).toBe('At reviewed rate')
})

it('computes sub-display drift using unrounded cross-products above the safe-integer range', () => {
  const huge = '18446744073709551614'
  const review = { ...buy, inputUnits: huge, expectedOutputUnits: huge, minimumOutputUnits: huge }
  expect(tradePriceSummary(review, { ...fill, inputUnits: huge, outputUnits: String(BigInt(huge) - 1n) })).toMatchObject({
    quoted: '1000', realized: '≈ 1000', difference: '≈ 5.421010862e-16 bps adverse',
  })
})

it.each([
  [0, 255, '1', '1', '1e-255'], [255, 0, '1', '1', '1e255'], [0, 0, '8', '1', '0.125'],
  [0, 0, '3', '2', '≈ 0.6666666667'], [0, 0, '10000000000', '99999999995', '≈ 10'],
  [0, 0, '10000000000', '12345678905', '≈ 1.234567891'], [0, 0, '1', '123450000000000', '1.2345e14'],
] as const)('formats %d→%d decimal principal %s→%s accurately', (inputDecimals, outputDecimals, inputUnits, outputUnits, expected) => {
  expect(verifiedFillPrice({ ...fill, inputDecimals, outputDecimals, inputUnits, outputUnits })).toBe(expected)
})

it('recovers only a complete valid snapshot, projects supported fields and keeps it immutable', () => {
  expect(parseTradePriceReview(undefined)).toBeNull()
  expect(parseTradePriceReview(null)).toBeNull()
  expect(parseTradePriceReview({ ...buy, extra: 'legacy' })).toEqual(buy)
  expect(Object.isFrozen(parseTradePriceReview(buy))).toBe(true)
  for (const invalid of [{ inputMint: 'unknown' }, { outputMint: sol }, { outputLabel: 'token\u202e' }, { inputLabel: '' },
    { inputDecimals: 256 }, { outputDecimals: -1 }, { outputDecimals: '6' }, { inputUnits: '0' }, { minimumOutputUnits: '0' },
    { inputUnits: 123 }, { inputUnits: '01' }, { expectedOutputUnits: '18446744073709551616' }, { minimumOutputUnits: '240000001' }]) {
    expect(parseTradePriceReview({ ...buy, ...invalid })).toBeNull()
  }
})

it('withholds comparisons for wrong assets or decimals and never substitutes a quote, one leg or a net wallet balance for a fill', () => {
  for (const incompatible of [null, { ...fill, inputMint: usdc }, { ...fill, outputMint: sol }, { ...fill, inputDecimals: 6 },
    { ...fill, outputDecimals: 0 }, { ...fill, inputUnits: '0' }, { ...fill, outputUnits: '0' }, { ...fill, outputUnits: '-1' },
    { ...fill, outputUnits: '18446744073709551616' }, { ...fill, inputUnits: '+1000' }]) {
    expect(tradePriceSummary(buy, incompatible)).toMatchObject({ realized: null, difference: null, quoted: '120', minimum: '119.4' })
  }
  expect(verifiedFillPrice(undefined)).toBeNull()
  expect(verifiedFillPrice(fill)).toBe('120')
})
