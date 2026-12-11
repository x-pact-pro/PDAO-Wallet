import { describe, expect, it, vi } from 'vitest'
import { AdaptiveSwapApiError, JUPITER_RTSE, prepareAdaptiveJupiterBuild, readJupiterBuildDetails } from './jupiterBuildFlow'

const feeAccount = 'Vote111111111111111111111111111111111111111'

const route = (slippageBps: number, extra: Record<string, unknown> = {}) => ({
  inputMint: 'input', outputMint: 'output', inAmount: '12', outAmount: '34', otherAmountThreshold: '33',
  swapMode: 'ExactIn', slippageBps, routePlan: [{ swapInfo: { label: 'PumpSwap' } }],
  swapInstruction: { programId: 'program', accounts: [], data: '' }, blockhashWithMetadata: { blockhash: 'hash' },
  ...extra,
})

describe('Jupiter RTSE build flow', () => {
  it('uses RTSE and trusts the exact provider limit returned in the build', async () => {
    let params: URLSearchParams | undefined
    const build = vi.fn(async (value: URLSearchParams) => { params = value; return Response.json(route(15)) })
    const result = await prepareAdaptiveJupiterBuild({ api: { build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', feeAccount, mode: 'auto', manualSlippageBps: 75 })
    expect(params?.get('slippageBps')).toBe(JUPITER_RTSE)
    expect(params?.get('taker')).toBe('payer')
    expect(params?.get('platformFeeBps')).toBe('50')
    expect(params?.get('feeAccount')).toBe(feeAccount)
    expect(result.slippageBps).toBe(15)
    expect(build).toHaveBeenCalledOnce()
  })

  it("sends the user's exact manual tolerance and validates the returned tolerance", async () => {
    let params: URLSearchParams | undefined
    const build = vi.fn(async (value: URLSearchParams) => { params = value; return Response.json(route(175)) })
    const result = await prepareAdaptiveJupiterBuild({ api: { build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', feeAccount, mode: 'manual', manualSlippageBps: 175 })
    expect(params?.get('slippageBps')).toBe('175')
    expect(result.slippageBps).toBe(175)
  })

  it('keeps the requested Pump AMM exclusion in the Jupiter build', async () => {
    let params: URLSearchParams | undefined
    const build = vi.fn(async (value: URLSearchParams) => { params = value; return Response.json(route(15)) })
    await prepareAdaptiveJupiterBuild({ api: { build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', feeAccount, mode: 'auto', manualSlippageBps: 75,
      excludePumpAmm: true, pumpAmmDexLabel: 'PumpAmm' })
    expect(params?.get('excludeDexes')).toBe('PumpAmm')
  })

  it("rejects a route or amount that does not match the user's selection", () => {
    expect(() => readJupiterBuildDetails(route(15, { outputMint: 'other' }), {
      inputMint: 'input', outputMint: 'output', units: '12', mode: 'auto', manualSlippageBps: 75,
    })).toThrow(/does not match/)
  })

  it('rejects invalid provider slippage and a manual limit mismatch', () => {
    const expected = { inputMint: 'input', outputMint: 'output', units: '12', mode: 'manual' as const, manualSlippageBps: 175 }
    expect(() => readJupiterBuildDetails(route(9991), expected)).toThrow(/valid slippage/)
    expect(() => readJupiterBuildDetails(route(200), expected)).toThrow(/different slippage/)
  })

  it('preserves authentication errors from the secured Jupiter route', async () => {
    const build = vi.fn(async () => new Response(null, { status: 401 }))
    await expect(prepareAdaptiveJupiterBuild({ api: { build }, signal: new AbortController().signal,
      inputMint: 'input', outputMint: 'output', units: '12', payer: 'payer', feeAccount, mode: 'auto', manualSlippageBps: 75 }))
      .rejects.toMatchObject({ status: 401, name: 'AdaptiveSwapApiError' } satisfies Partial<AdaptiveSwapApiError>)
  })
})
