const LAMPORTS_PER_SOL = 1_000_000_000n

/** Render a Solana fee in SOL without exposing the internal lamport unit. */
export function solanaFeeLabel(lamports: number): string {
  if (!Number.isSafeInteger(lamports) || lamports < 0) throw new RangeError('Lamports must be a non-negative safe integer.')
  const units = BigInt(lamports)
  const whole = units / LAMPORTS_PER_SOL
  const fraction = (units % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, '')
  return `${whole}${fraction ? `.${fraction}` : ''} SOL`
}
