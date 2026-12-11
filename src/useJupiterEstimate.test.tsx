import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SOL_MINT, USDC_MINT } from './lib/jupiterOrder'
import type { JupiterApi } from './lib/jupiterApi'
import { useJupiterEstimate } from './useJupiterEstimate'

let root: ReturnType<typeof createRoot>
let preview: ReturnType<typeof useJupiterEstimate>
const request = vi.fn<typeof fetch>()
const fixtureApi: JupiterApi = {
  searchTokens() {
    return Promise.resolve(Response.json({ provider: 'jupiter', tokens: [] }))
  },
  recentTokens() {
    return Promise.resolve(Response.json({ provider: 'jupiter', tokens: [] }))
  },
  order(params, signal) {
    return request(`https://fixture.jupiter.invalid/swap/v2/order?${params}`, { signal, credentials: 'omit' })
  },
  build(params, signal) {
    return request(`https://fixture.jupiter.invalid/swap/v2/build?${params}`, { signal, credentials: 'omit' })
  },
}

function Preview({ amount, paused = false, bps }: { amount: string; paused?: boolean; bps?: number }) {
  preview = useJupiterEstimate(SOL_MINT, USDC_MINT, amount, paused, bps, undefined, fixtureApi)
  return null
}

function quote(inAmount: string, outAmount: string, extra: object = {}) {
  return Response.json({ inputMint: SOL_MINT, outputMint: USDC_MINT, swapMode: 'ExactIn', transaction: null, inAmount, outAmount, ...extra })
}

beforeEach(() => {
  vi.useFakeTimers()
  const doc = Object.assign(new EventTarget(), { nodeType: 9, documentElement: { namespaceURI: 'http://www.w3.org/1999/xhtml' } })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {}, setTimeout, clearTimeout }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fragment = Object.assign(new EventTarget(), { nodeType: 11, ownerDocument: doc })
  root = createRoot(fragment as unknown as DocumentFragment)
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(async () => {
  await act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('previews a quote-only amount, expires it, and retries without changing the draft', async () => {
  request.mockResolvedValueOnce(quote('5000000', '360000')).mockResolvedValueOnce(quote('5000000', '365000'))
  await act(() => root.render(<Preview amount="0.005" />))
  await act(() => vi.advanceTimersByTimeAsync(450))
  expect(preview.value).toBe('0.36')
  const [url, options] = request.mock.calls[0]
  const params = new URL(String(url)).searchParams
  expect(params.has('slippageBps')).toBe(false)
  expect(params.has('taker')).toBe(false)
  expect(params.get('amount')).toBe('5000000')
  expect(options?.credentials).toBe('omit')
  await act(() => vi.advanceTimersByTimeAsync(25_000))
  expect(preview.unavailable).toBe(true)
  await act(() => preview.refresh())
  await act(() => vi.advanceTimersByTimeAsync(450))
  expect(preview.value).toBe('0.365')
  expect(request).toHaveBeenCalledTimes(2)
})

it('discards late results and rejects a signable transaction returned to the guest preview', async () => {
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(quote('6000000', '432000', { transaction: 'unexpected' }))
  await act(() => root.render(<Preview amount="0.005" />))
  await act(() => vi.advanceTimersByTimeAsync(450))
  const signal = request.mock.calls[0][1]?.signal
  await act(() => root.render(<Preview amount="0.006" />))
  expect(signal?.aborted).toBe(true)
  await act(async () => { finish(quote('5000000', '360000')) })
  expect(preview.value).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(450))
  expect(preview.unavailable).toBe(true)
  await act(() => root.render(<Preview amount="0.006" paused />))
  expect(preview.unavailable).toBe(false)
})

it('preserves explicit zero in the preview and discards the prior estimate', async () => {
  request.mockResolvedValue(quote('5000000', '360000'))
  await act(() => root.render(<Preview amount="0.005" />))
  await act(() => vi.advanceTimersByTimeAsync(450))
  expect(preview.value).toBe('0.36')
  await act(() => root.render(<Preview amount="0.005" bps={0} />))
  expect(preview.value).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(450))
  expect(request.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('slippageBps'))).toEqual([null, '0'])
})
