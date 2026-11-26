import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_ORIGIN } from './assistantBilling'
import { createJupiterApi } from './jupiterApi'

afterEach(() => vi.unstubAllGlobals())

describe('Jupiter API routing', () => {
  it('sends authenticated sessions through the Wallet JWT gateway', async () => {
    const getToken = vi.fn(async () => 'wallet-access-token')
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(getToken, { origin: BILLING_API_ORIGIN, jupiterApi: true })
    const params = new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' })

    const response = await api.order(params)

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
    expect(request?.headers).toMatchObject({
      Authorization: 'Bearer wallet-access-token',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'order', query: params.toString() })
    expect(getToken).toHaveBeenCalledWith({ authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
  })

  it('keeps unauthenticated estimates on the provider public endpoint', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(undefined, { origin: BILLING_API_ORIGIN, jupiterApi: true })

    await api.order(new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, request] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(/^https:\/\/api\.jup\.ag\/swap\/v2\/order\?/)
    expect(request?.headers).toEqual({ accept: 'application/json' })
  })
})
