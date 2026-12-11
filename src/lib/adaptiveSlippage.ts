export const JUPITER_AUTO_MIN_SLIPPAGE_BPS = 50
export const JUPITER_AUTO_MAX_SLIPPAGE_BPS = 300
export const JUPITER_AUTO_MAX_PRICE_IMPACT_BPS = 250
const PUMP_AMM_EXTRA_BPS = 50

export type AdaptiveSlippageMode = 'auto' | 'manual'
export type AdaptiveSwapApi = {
  order(params: URLSearchParams, signal?: AbortSignal): Promise<Response>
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

type AlchemyRouteDetails = Readonly<{ priceImpactPct: string | number; routePlan: readonly unknown[] }>

/** Validates Alchemy's live route response before its impact is used for Auto protection. */
export function readAlchemyRouteDetails(body: unknown, expected: { inputMint: string; outputMint: string; units: string; signable?: boolean }): AlchemyRouteDetails {
  const row = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  if (row.inputMint !== expected.inputMint || row.outputMint !== expected.outputMint || row.inAmount !== expected.units ||
      row.swapMode !== 'ExactIn' || typeof row.outAmount !== 'string' || !/^[1-9]\d{0,19}$/.test(row.outAmount) ||
      BigInt(row.outAmount) > 0xffffffffffffffffn)
    throw new Error('Alchemy route does not match the selected assets and amount. Request a fresh quote.')
  if (expected.signable ? typeof row.transaction !== 'string' || !row.transaction : row.transaction != null || row.taker != null)
    throw new Error('Alchemy returned an unexpected quote or transaction. Request a fresh quote.')
  if (!Array.isArray(row.routePlan) || row.routePlan.length === 0 || row.routePlan.length > 16 ||
      row.priceImpactPct === undefined)
    throw new Error('Alchemy did not return complete route impact data for Auto price protection.')
  return { priceImpactPct: row.priceImpactPct as string | number, routePlan: row.routePlan }
}

/** Alchemy expresses priceImpactPct as a signed decimal fraction (for example, -0.0005 = 5 bps). */
export function readPriceImpactBps(value: unknown): number {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof text !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d{1,12})?$/.test(text))
    throw new Error('Alchemy did not return a usable price impact for Auto price protection.')

  const unsigned = text.startsWith('-') ? text.slice(1) : text
  const [whole, fraction = ''] = unsigned.split('.')
  const denominator = 10n ** BigInt(fraction.length)
  const numerator = BigInt(whole) * denominator + BigInt(fraction || '0')
  const scaled = numerator * 10_000n
  const bps = Number((scaled + denominator - 1n) / denominator)
  if (!Number.isSafeInteger(bps) || bps > 10_000)
    throw new Error('Alchemy returned an unsupported price impact for Auto price protection.')
  return bps
}

function usesPumpAmm(routePlan: unknown): boolean {
  if (!Array.isArray(routePlan)) return false
  return routePlan.some(step => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false
    const swapInfo = (step as Record<string, unknown>).swapInfo
    if (!swapInfo || typeof swapInfo !== 'object' || Array.isArray(swapInfo)) return false
    const label = (swapInfo as Record<string, unknown>).label
    return typeof label === 'string' && /pump(?:\.fun)?(?:\s*amm)?|pump\s*swap|moonshot/i.test(label)
  })
}

/**
 * Auto remains bounded to 0.50–3.00%. It scales with Alchemy's current route
 * impact and adds a 0.50% cushion when the path includes Pump AMM. Routes with
 * more than 2.50% quoted impact are rejected; extra slippage cannot make a
 * poor quote safe. The final order is rebuilt and simulated at this exact cap.
 */
export function recommendJupiterSlippageBps(priceImpactPct: unknown, routePlan: unknown): number {
  const impactBps = readPriceImpactBps(priceImpactPct)
  if (impactBps > JUPITER_AUTO_MAX_PRICE_IMPACT_BPS)
    throw new Error('This route has more than 2.50% price impact. Reduce the trade amount or choose another route.')
  const volatilityBuffer = Math.ceil(impactBps * 1.5)
  const routeBuffer = usesPumpAmm(routePlan) ? PUMP_AMM_EXTRA_BPS : 0
  return Math.min(JUPITER_AUTO_MAX_SLIPPAGE_BPS,
    Math.max(JUPITER_AUTO_MIN_SLIPPAGE_BPS, JUPITER_AUTO_MIN_SLIPPAGE_BPS + volatilityBuffer + routeBuffer))
}

/** Prepare a final Alchemy order at one stable Auto limit before wallet inspection or signing. */
export async function prepareAdaptiveAlchemySwap(input: {
  api: AdaptiveSwapApi
  signal: AbortSignal
  inputMint: string
  outputMint: string
  units: string
  payer: string
  mode: AdaptiveSlippageMode
  manualSlippageBps: number
  excludePumpAmm?: boolean
  pumpAmmDexLabel?: string
}): Promise<{ providerBody: unknown; slippageBps: number; requestedAt: number }> {
  const { api, signal, inputMint, outputMint, units, payer, mode, manualSlippageBps, excludePumpAmm,
    pumpAmmDexLabel = 'PumpAmm' } = input
  let effectiveSlippageBps = manualSlippageBps
  if (mode === 'auto') {
    const quoteParams = new URLSearchParams({ inputMint, outputMint, amount: units })
    if (excludePumpAmm) quoteParams.set('excludeDexes', pumpAmmDexLabel)
    const response = await api.order(quoteParams, signal)
    if (response.status === 401) throw new AdaptiveSwapApiError(401, 'Sign in to use secure swap and token services.')
    if (!response.ok) throw new AdaptiveSwapApiError(response.status, 'Could not refresh the route. Try again in a moment.')
    const quoteBody: unknown = await response.json()
    const route = readAlchemyRouteDetails(quoteBody, { inputMint, outputMint, units })
    effectiveSlippageBps = recommendJupiterSlippageBps(route.priceImpactPct, route.routePlan)
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const params = new URLSearchParams({ inputMint, outputMint, amount: units,
      taker: payer, slippageBps: String(effectiveSlippageBps), computeUnitPricePercentile: 'medium',
    })
    if (excludePumpAmm) params.set('excludeDexes', pumpAmmDexLabel)
    const requestedAt = Date.now()
    const response = await api.build(params, signal)
    if (response.status === 401) throw new AdaptiveSwapApiError(401, 'Sign in to use secure swap and token services.')
    if (!response.ok) throw new AdaptiveSwapApiError(response.status, 'Could not prepare the swap. Refresh the quote and try again.')
    const providerBody: unknown = await response.json()
    if (mode === 'auto') {
      const builtRoute = readAlchemyRouteDetails(providerBody, { inputMint, outputMint, units, signable: true })
      const recommended = recommendJupiterSlippageBps(builtRoute.priceImpactPct, builtRoute.routePlan)
      if (recommended !== effectiveSlippageBps) {
        if (attempt === 1) throw new Error('The route changed while building the swap. Request a fresh quote.')
        effectiveSlippageBps = recommended
        continue
      }
    }
    return { providerBody, slippageBps: effectiveSlippageBps, requestedAt }
  }
  throw new Error('Could not stabilize the route price protection. Request a fresh quote.')
}
