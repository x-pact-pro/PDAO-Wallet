export const JUPITER_SWAP_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'

function unsignedInteger(value: unknown, max: number) {
  if (typeof value !== 'bigint' && typeof value !== 'number') return undefined
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n <= max ? n : undefined
}

function rejectionReason(err: unknown, logs: readonly string[] | null, routeIndex: number, slippageBps: number): {
  message: string; kind?: 'price-floor'
} {
  if (err === 'BlockhashNotFound') return { message: 'Solana could not use this quote’s blockhash. Get a fresh quote.' }
  if (err === 'InsufficientFundsForFee') return { message: 'The payer has too little SOL for the network fee.' }
  if (err && typeof err === 'object' && 'InsufficientFundsForRent' in err)
    return { message: 'This swap would leave an account below its required SOL rent balance.' }

  const instruction = err && typeof err === 'object' && 'InstructionError' in err ? err.InstructionError : undefined
  if (!Array.isArray(instruction) || instruction.length !== 2)
    return { message: 'Solana could not simulate this swap successfully. Get a fresh quote.' }
  const [rawIndex, detail] = instruction
  const index = unsignedInteger(rawIndex, 255)
  if (index === undefined) return { message: 'Solana returned an incomplete simulation error. Get a fresh quote.' }
  if (detail === 'InsufficientFunds') return { message: `An account has insufficient funds for swap instruction ${index + 1}.` }
  const code = detail && typeof detail === 'object' ? unsignedInteger(detail.Custom, 0xffffffff) : undefined
  if (code === undefined) return { message: `Solana rejected swap instruction ${index + 1}. Get a fresh quote.` }

  // Programs can propagate errors from a venue with the same numeric code.
  // Attribute a Jupiter error only when the runtime and the inspected instruction agree.
  const failures = logs?.filter(line => /^Program [1-9A-HJ-NP-Za-km-z]{32,44} failed: /.test(line))
  if (index === routeIndex && failures?.length === 1 &&
      failures[0] === `Program ${JUPITER_SWAP_PROGRAM} failed: custom program error: 0x${code.toString(16)}`) {
    if (code === 6001) return {
      kind: 'price-floor',
      message: `The simulated output fell below your minimum at ${slippageBps / 100}% price tolerance (Jupiter 6001). Get a fresh quote.`,
    }
    if (code === 6024) return { message: 'Jupiter reported insufficient funds for the swap amount, fees or account setup (6024).' }
  }
  return { message: `Solana rejected swap instruction ${index + 1} (program error ${code}). Get a fresh quote.` }
}

export class JupiterSimulationError extends Error {
  readonly kind: 'price-floor' | 'other'

  constructor(err: unknown, logs: readonly string[] | null, routeIndex: number, slippageBps: number) {
    const reason = rejectionReason(err, logs, routeIndex, slippageBps)
    super(`${reason.message} This swap was not submitted.`)
    this.name = 'JupiterSimulationError'
    this.kind = reason.kind ?? 'other'
  }
}
