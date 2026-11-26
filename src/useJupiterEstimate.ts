import { useEffect, useMemo, useState } from 'react'
import { SOL_MINT, USDC_MINT, readJupiterSwapMint } from './lib/jupiterOrder'
import { publicJupiterApi, type JupiterApi } from './lib/jupiterApi'
import { publicJupiterTradeRpc } from './lib/jupiterTradeRpc'
import { DEFAULT_SWAP_SLIPPAGE_BPS, parseTokenAmount, swapDisplayUnits } from './lib/swapAmounts'

type Selection = { inputMint: string; outputMint: string; amount: string; paused: boolean; slippageBps: number; attempt: number }
type Estimate = { selection: Selection; value: string | null; expires: number }

// A price preview contains no payer or signable transaction. Review obtains a fresh inspected order.
export function useJupiterEstimate(inputMint: string, outputMint: string, amount: string, paused: boolean,
  slippageBps: number = DEFAULT_SWAP_SLIPPAGE_BPS, rpc = publicJupiterTradeRpc, api: JupiterApi = publicJupiterApi) {
  const [estimate, setEstimate] = useState<Estimate | null>(null)
  const [attempt, setAttempt] = useState(0)
  const selection = useMemo(() => ({ inputMint, outputMint, amount, paused, slippageBps, attempt, rpc, api }),
    [inputMint, outputMint, amount, paused, slippageBps, attempt, rpc, api])
  useEffect(() => {
    const { inputMint, outputMint, amount, paused, slippageBps, rpc, api } = selection
    if (paused || !/^\d{1,20}(\.\d{0,18})?$/.test(amount) || !/[1-9]/.test(amount)) return
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
    let expiration: number | undefined
    async function read() {
      try {
        const mint = inputMint === SOL_MINT ? outputMint : inputMint
        const connection = rpc.connection(signal)
        const tokenDecimals = mint === USDC_MINT ? 6 : (await readJupiterSwapMint(connection, mint)).decimals
        const units = parseTokenAmount(amount, inputMint === SOL_MINT ? 9 : tokenDecimals)
        const params = new URLSearchParams({ inputMint, outputMint, amount: units, slippageBps: String(slippageBps), excludeRouters: 'jupiterz,dflow,okx' })
        const response = await api.order(params, signal)
        if (!response.ok) throw Error('Estimate unavailable')
        const result = await response.json()
        if (result?.inputMint !== inputMint || result.outputMint !== outputMint || result.inAmount !== units ||
          result.swapMode !== 'ExactIn' || result.taker != null || result.transaction != null || typeof result.outAmount !== 'string' ||
          !/^[1-9]\d{0,19}$/.test(result.outAmount) || BigInt(result.outAmount) > 0xffffffffffffffffn) throw Error('Invalid estimate')
        signal.throwIfAborted()
        const value = swapDisplayUnits(BigInt(result.outAmount), outputMint === SOL_MINT ? 9 : tokenDecimals)
        setEstimate({ selection, value, expires: Date.now() + 25_000 })
        expiration = window.setTimeout(() => setEstimate({ selection, value: null, expires: 0 }), 25_000)
      } catch {
        if (!request.signal.aborted) setEstimate({ selection, value: null, expires: 0 })
      }
    }
    const timer = window.setTimeout(() => void read(), 450)
    return () => { window.clearTimeout(timer); window.clearTimeout(expiration); request.abort() }
  }, [selection])
  const matches = estimate?.selection === selection
  const value = matches && estimate.expires > Date.now() ? estimate.value : null
  return { value, unavailable: matches && value === null, refresh: () => setAttempt(current => current + 1) }
}
