import bs58 from 'bs58'

export type TradePriceReview = Readonly<{
  inputMint: string
  outputMint: string
  inputDecimals: number
  outputDecimals: number
  inputLabel: string
  outputLabel: string
  inputUnits: string
  expectedOutputUnits: string
  minimumOutputUnits: string
}>

/** Finalized principal totals, independently attributed to both legs of the same swap. */
export type VerifiedTradeFill = Readonly<{
  inputMint: string
  outputMint: string
  inputDecimals: number
  outputDecimals: number
  inputUnits: string
  outputUnits: string
}>

function mint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false
  try { return bs58.decode(value).length === 32 } catch { return false }
}
function decimals(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255
}
function units(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) < (1n << 64n)
}
function label(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(value) && value.trim() === value
}

/** Optional local receipt metadata. A missing or malformed snapshot does not invalidate its signature. */
export function parseTradePriceReview(value: unknown): TradePriceReview | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { inputMint, outputMint, inputDecimals, outputDecimals, inputLabel, outputLabel, inputUnits,
    expectedOutputUnits, minimumOutputUnits } = value as Record<string, unknown>
  if (!mint(inputMint) || !mint(outputMint) || inputMint === outputMint || !decimals(inputDecimals) || !decimals(outputDecimals) ||
      !label(inputLabel) || !label(outputLabel) || !units(inputUnits) || !units(expectedOutputUnits) || !units(minimumOutputUnits) ||
      BigInt(minimumOutputUnits) > BigInt(expectedOutputUnits)) return null
  return Object.freeze({ inputMint, outputMint, inputDecimals, outputDecimals, inputLabel, outputLabel, inputUnits, expectedOutputUnits, minimumOutputUnits })
}

// Round once, half up, to ten significant digits. Keep tiny positive rates visible and mark every inexact display.
function formatRatio(numerator: bigint, denominator: bigint): string {
  if (numerator === 0n) return '0'
  let exponent = numerator.toString().length - denominator.toString().length
  const belowPower = exponent >= 0 ? numerator < denominator * 10n ** BigInt(exponent) : numerator * 10n ** BigInt(-exponent) < denominator
  if (belowPower) exponent--
  const places = 9 - exponent
  const n = places > 0 ? numerator * 10n ** BigInt(places) : numerator
  const d = places < 0 ? denominator * 10n ** BigInt(-places) : denominator
  let digits = ((n + d / 2n) / d).toString()
  if (digits.length > 10) { digits = digits.slice(0, 10); exponent++ }
  digits = digits.replace(/0+$/, '')
  let text: string
  if (exponent < -6 || exponent >= 12) {
    text = `${digits[0]}${digits.length > 1 ? '.' + digits.slice(1) : ''}e${exponent}`
  } else if (exponent < 0) {
    text = `0.${'0'.repeat(-1 - exponent)}${digits}`
  } else {
    const integer = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0')
    const fraction = digits.slice(exponent + 1)
    text = integer + (fraction ? '.' + fraction : '')
  }
  return n % d === 0n ? text : `≈ ${text}`
}

function verifiedUnits(fill: VerifiedTradeFill | null | undefined) {
  return fill && mint(fill.inputMint) && mint(fill.outputMint) && fill.inputMint !== fill.outputMint &&
    decimals(fill.inputDecimals) && decimals(fill.outputDecimals) && units(fill.inputUnits) && units(fill.outputUnits)
}
function unitPrice(input: string, output: string, inputDecimals: number, outputDecimals: number) {
  return formatRatio(BigInt(output) * 10n ** BigInt(inputDecimals), BigInt(input) * 10n ** BigInt(outputDecimals))
}

export function verifiedFillPrice(fill: VerifiedTradeFill | null | undefined): string | null {
  return fill && verifiedUnits(fill) ? unitPrice(fill.inputUnits, fill.outputUnits, fill.inputDecimals, fill.outputDecimals) : null
}

export function tradePriceSummary(review: TradePriceReview, fill?: VerifiedTradeFill | null) {
  const direction = `${review.outputLabel} per 1 ${review.inputLabel}`
  const quoted = unitPrice(review.inputUnits, review.expectedOutputUnits, review.inputDecimals, review.outputDecimals)
  const minimum = unitPrice(review.inputUnits, review.minimumOutputUnits, review.inputDecimals, review.outputDecimals)
  let realized: string | null = null, difference: string | null = null
  if (fill && fill.inputMint === review.inputMint && fill.outputMint === review.outputMint &&
      fill.inputDecimals === review.inputDecimals && fill.outputDecimals === review.outputDecimals) {
    realized = verifiedFillPrice(fill)
    if (realized !== null) {
      // Compare rational rates before display rounding. This supports multi-fill totals and differing actual size.
      const reference = BigInt(review.expectedOutputUnits) * BigInt(fill.inputUnits)
      const delta = BigInt(fill.outputUnits) * BigInt(review.inputUnits) - reference
      difference = delta === 0n ? 'At reviewed rate' : `${formatRatio((delta < 0n ? -delta : delta) * 10_000n, reference)} bps ${delta > 0n ? 'favorable' : 'adverse'}`
    }
  }
  return { direction, quoted, minimum, realized, difference }
}
