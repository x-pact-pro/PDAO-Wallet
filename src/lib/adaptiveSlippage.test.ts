import { describe, expect, it, vi } from 'vitest'
import { AdaptiveSwapApiError, prepareAdaptiveAlchemySwap, readAlchemyRouteDetails, readPriceImpactBps,
  recommendJupiterSlippageBps } from './adaptiveSlippage'

describe('Alchemy route-aware Auto price protection', () => {
  it('reads signed fractional price impact exactly as basis points', () => {
    expect(readPriceImpactBps('-0.0005')).toBe(5)
    expect(readPriceImpactBps('0.0125')).toBe(125)
    expect(readPriceImpactBps(0.000001)).toBe(1)
  })

  it('uses a bounded base and grows with live route impact', () => {
    expect(recommendJupiterSlippageBps('0', [])).toBe(50)
    expect(recommendJupiterSlippageBps('-0.005', [])).toBe(125)
    expect(recommendJupiterSlippageBps('0.01', [])).toBe(200)
    expect(recommendJupiterSlippageBps('0.02', [])).toBe(300)
  })

  it('adds an explicit buffer for a Pump AMM leg and caps Auto at three percent', () => {
    expect(recommendJupiterSlippageBps('0.005', [{ swapInfo: { label: 'Pump.fun Amm' } }])).toBe(175)
    expect(recommendJupiterSlippageBps('0.02', [{ swapInfo: { label: 'Pump.fun Amm' } }])).toBe(300)
  })

  it('fails closed on missing, malformed, excessive impact, or unsafe routes', () => {
    expect(() => recommendJupiterSlippageBps(undefined, [])).toThrow(/price impact/)
    expect(() => recommendJupiterSlippageBps('NaN', [])).toThrow(/price impact/)
    expect(() => recommendJupiterSlippageBps('0.0251', [])).toThrow(/Reduce the trade amount/)
    expect(() => readPriceImpactBps('1e-3')).toThrow(/price impact/)
  })

  it('accepts only a matching unsigned Alchemy route before reading its impact', () => {
    const route = { inputMint: 'input', outputMint: 'output', inAmount: '12', outAmount: '34', swapMode: 'ExactIn',
      priceImpactPct: '0.001', routePlan: [{ swapInfo: { label: 'PumpSwap' } }] }
    expect(readAlchemyRouteDetails(route, { inputMint: 'input', outputMint: 'output', units: '12' }))
      .toMatchObject({ priceImpactPct: '0.001', routePlan: route.routePlan })
    expect(() => readAlchemyRouteDetails({ ...route, inAmount: '13' }, { inputMint: 'input', outputMint: 'output', units: '12' }))
      .toThrow(/does not match/)
    expect(() => readAlchemyRouteDetails({ ...route, transaction: 'unsigned-tx' }, { inputMint: 'input', outputMint: 'output', units: '12' }))
      .toThrow(/unexpected quote/)
  })

  it('quotes with Alchemy first, then builds at the same bounded slippage limit', async () => {
    let quoteParams: URLSearchParams | undefined
    let buildParams: URLSearchParams | undefined
    const order = vi.fn(async (params: URLSearchParams) => { quoteParams = params; return Response.json(route('0.005')) })
    const build = vi.fn(async (params: URLSearchParams) => { buildParams = params; return Response.json(route('0.005', true)) })
    const result = await prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'auto', manualSlippageBps: 75 })
    expect(result.slippageBps).toBe(125)
    expect(order).toHaveBeenCalledTimes(1)
    expect(quoteParams?.has('taker')).toBe(false)
    expect(buildParams?.get('slippageBps')).toBe('125')
  })

  it('rebuilds once when Alchemy changes the route impact during order construction', async () => {
    const requestedLimits: string[] = []
    const order = vi.fn(async (_params: URLSearchParams) => Response.json(route('0')))
    const build = vi.fn(async (params: URLSearchParams) => {
      requestedLimits.push(params.get('slippageBps') ?? '')
      return requestedLimits.length === 1 ? Response.json(route('0.001', true)) : Response.json(route('0.001', true))
    })
    const result = await prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'auto', manualSlippageBps: 75 })
    expect(result.slippageBps).toBe(65)
    expect(requestedLimits).toEqual(['50', '65'])
  })

  it('rejects repeated route changes before returning a signable order', async () => {
    let buildCount = 0
    const order = vi.fn(async (_params: URLSearchParams) => Response.json(route('0')))
    const build = vi.fn(async (_params: URLSearchParams) => {
      buildCount++
      return buildCount === 1 ? Response.json(route('0.001', true)) : Response.json(route('0.002', true))
    })
    await expect(prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'auto', manualSlippageBps: 75 }))
      .rejects.toThrow(/route changed while building/)
    expect(build).toHaveBeenCalledTimes(2)
  })

  it('uses a single manual build without requesting an automatic quote', async () => {
    let buildParams: URLSearchParams | undefined
    const order = vi.fn(async (_params: URLSearchParams) => Response.json(route('0')))
    const build = vi.fn(async (params: URLSearchParams) => { buildParams = params; return Response.json({ transaction: 'unsigned-transaction' }) })
    const result = await prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'manual', manualSlippageBps: 175 })
    expect(result.slippageBps).toBe(175)
    expect(order).not.toHaveBeenCalled()
    expect(buildParams?.get('slippageBps')).toBe('175')
  })

  it('preserves the requested alternate Pump exclusion on quote and build', async () => {
    const pump = [{ swapInfo: { label: 'Pump.fun AMM' } }]
    let quoteParams: URLSearchParams | undefined
    let buildParams: URLSearchParams | undefined
    const order = vi.fn(async (params: URLSearchParams) => { quoteParams = params; return Response.json(route('0.005', false, pump)) })
    const build = vi.fn(async (params: URLSearchParams) => { buildParams = params; return Response.json(route('0.005', true, pump)) })
    const result = await prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'auto', manualSlippageBps: 75,
      excludePumpAmm: true, pumpAmmDexLabel: 'PumpAmm' })
    expect(result.slippageBps).toBe(175)
    expect(quoteParams?.get('excludeDexes')).toBe('PumpAmm')
    expect(buildParams?.get('excludeDexes')).toBe('PumpAmm')
  })

  it('preserves authentication errors from the secured Alchemy route', async () => {
    const order = vi.fn(async (_params: URLSearchParams) => new Response(null, { status: 401 }))
    const build = vi.fn(async (_params: URLSearchParams) => Response.json({ transaction: 'unexpected' }))
    await expect(prepareAdaptiveAlchemySwap({ api: { order, build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', mode: 'auto', manualSlippageBps: 75 }))
      .rejects.toMatchObject({ status: 401, name: 'AdaptiveSwapApiError' } satisfies Partial<AdaptiveSwapApiError>)
    expect(build).not.toHaveBeenCalled()
  })
})

function route(priceImpactPct: string, signable = false, routePlan: readonly unknown[] = [{ swapInfo: { label: 'Raydium' } }]) {
  return { inputMint: 'input', outputMint: 'output', inAmount: '12', outAmount: '34', swapMode: 'ExactIn',
    priceImpactPct, routePlan, ...(signable ? { transaction: 'unsigned-transaction' } : {}) }
}
