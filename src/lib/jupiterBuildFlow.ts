import { PublicKey } from '@solana/web3.js'
import { PDAO_JUPITER_FEE_BPS, pdaoJupiterFeeAccount } from './jupiterPlatformFee.ts'
import { pdaoJupiterSpotFeeBpsAt } from './pdaoSwapFeePolicy.ts'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint.ts'

export const JUPITER_RTSE = 'rtse'

export type AdaptiveSlippageMode = 'auto' | 'manual'
export type AdaptiveSwapApi = {
  build(params: URLSearchParams, signal?: AbortSignal): Promise<Response>
}

export class AdaptiveSwapApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'AdaptiveSwapApiError'
    this.status = status
  }
}

/** Validates the signed-route inputs and RTSE value returned by Jupiter Build. */
export function readJupiterBuildDetails(body: unknown, expected: {
  inputMint: string; outputMint: string; units: string; mode: AdaptiveSlippageMode; manualSlippageBps: number
}): { slippageBps: number } {
  const row = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  if (row.inputMint !== expected.inputMint || row.outputMint !== expected.outputMint || row.inAmount !== expected.units ||
      row.swapMode !== 'ExactIn' || typeof row.outAmount !== 'string' || !/^[1-9]\d{0,19}$/.test(row.outAmount) ||
      BigInt(row.outAmount) > 0xffffffffffffffffn || !Array.isArray(row.routePlan) || row.routePlan.length === 0 ||
      row.routePlan.length > 16 || !row.swapInstruction || typeof row.swapInstruction !== 'object' ||
      !row.blockhashWithMetadata || typeof row.blockhashWithMetadata !== 'object')
    throw new Error('Jupiter returned a build that does not match this swap. Request a fresh quote.')
  const slippageBps = row.slippageBps
  if (typeof slippageBps !== 'number' || !Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > 9990)
    throw new Error('Jupiter did not return a valid slippage limit. Request a fresh quote.')
  if (expected.mode === 'manual' && slippageBps !== expected.manualSlippageBps)
    throw new Error('Jupiter returned a different slippage limit. Request a fresh quote.')
  return { slippageBps }
}

/** Build with Jupiter RTSE or the user's exact manual limit; signing stays in the wallet. */
export async function prepareAdaptiveJupiterBuild(input: {
  api: AdaptiveSwapApi
  signal: AbortSignal
  inputMint: string
  outputMint: string
  units: string
  payer: string
  feeAccount?: string
  feeTokenProgram?: string
  requestedAt?: number
  christmasOffer?: boolean
  mode: AdaptiveSlippageMode
  manualSlippageBps: number
  excludePumpAmm?: boolean
  pumpAmmDexLabel?: string
}): Promise<{ providerBody: unknown; slippageBps: number; requestedAt: number; platformFeeBps: number }> {
  const { api, signal, inputMint, outputMint, units, payer, feeAccount, feeTokenProgram = CLASSIC_TOKEN_PROGRAM,
    requestedAt = Date.now(), christmasOffer = false, mode, manualSlippageBps, excludePumpAmm,
    pumpAmmDexLabel = 'PumpAmm' } = input
  let platformFeeBps = christmasOffer ? pdaoJupiterSpotFeeBpsAt(requestedAt) : PDAO_JUPITER_FEE_BPS
  let effectiveRequestedAt = requestedAt
  if (platformFeeBps !== 0 && platformFeeBps !== PDAO_JUPITER_FEE_BPS) throw new Error('The PDAO swap-fee policy is invalid.')
  let canonicalFeeAccount: string | undefined
  if (platformFeeBps > 0) {
    try { canonicalFeeAccount = new PublicKey(feeAccount!).toBase58(); if (canonicalFeeAccount !== feeAccount) throw Error() }
    catch { throw new Error('The PDAO swap-fee account is invalid.') }
  }
  const params = new URLSearchParams({ inputMint, outputMint, amount: units, taker: payer,
    slippageBps: mode === 'auto' ? JUPITER_RTSE : String(manualSlippageBps), computeUnitPricePercentile: 'medium',
    platformFeeBps: String(platformFeeBps),
  })
  if (canonicalFeeAccount) params.set('feeAccount', canonicalFeeAccount)
  if (christmasOffer) params.set('pdaoChristmasOffer', '1')
  if (excludePumpAmm) params.set('excludeDexes', pumpAmmDexLabel)
  let response = await api.build(params, signal)
  if (christmasOffer && response.status === 409) {
    const policy = await response.clone().json().catch(() => null) as unknown
    const row = policy && typeof policy === 'object' && !Array.isArray(policy) ? policy as Record<string, unknown> : {}
    if (row.error === 'jupiter_fee_policy_refresh_quote' && [0, PDAO_JUPITER_FEE_BPS].includes(row.platformFeeBps as number)) {
      platformFeeBps = row.platformFeeBps as number
      if (platformFeeBps === 0) { canonicalFeeAccount = undefined; params.delete('feeAccount') }
      else if (!canonicalFeeAccount) {
        canonicalFeeAccount = (await pdaoJupiterFeeAccount(outputMint, feeTokenProgram)).address
        params.set('feeAccount', canonicalFeeAccount)
      }
      params.set('platformFeeBps', String(platformFeeBps))
      response = await api.build(params, signal)
      effectiveRequestedAt = Date.now()
    }
  }
  if (response.status === 401) throw new AdaptiveSwapApiError(401, 'Sign in to use secure swap and token services.')
  if (!response.ok) throw new AdaptiveSwapApiError(response.status, response.status === 409
    ? 'The PDAO fee changed while preparing this swap. Request a fresh quote.'
    : 'Could not prepare the swap. Refresh the quote and try again.')
  const providerBody: unknown = await response.json()
  const { slippageBps } = readJupiterBuildDetails(providerBody, { inputMint, outputMint, units, mode, manualSlippageBps })
  return { providerBody, slippageBps, requestedAt: effectiveRequestedAt, platformFeeBps }
}
