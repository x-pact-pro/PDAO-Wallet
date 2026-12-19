import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_ORIGIN } from './assistantBilling'
import { createJupiterApi, JUPITER_AUTH_REQUIRED } from './jupiterApi'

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
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer wallet-access-token')
    expect(new Headers(request?.headers).get('Content-Type')).toBe('application/json')
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'order', query: params.toString() })
    expect(getToken).toHaveBeenCalledWith({ authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
  })

  it('sends wallet-bound unsigned swap builds through the authenticated Wallet API', async () => {
    const getToken = vi.fn(async () => 'wallet-access-token')
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(getToken, { origin: BILLING_API_ORIGIN, jupiterApi: true })
    const params = new URLSearchParams({
      inputMint: 'input', outputMint: 'output', amount: '1', taker: 'payer',
      slippageBps: '50', computeUnitPricePercentile: 'medium',
    })

    expect((await api.build(params)).status).toBe(200)
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'build', query: params.toString() })
  })

  it('routes bounded token metadata search through the same Wallet JWT gateway', async () => {
    const getToken = vi.fn(async () => 'wallet-access-token')
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ provider: 'jupiter', tokens: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(getToken, { origin: BILLING_API_ORIGIN, jupiterApi: true })

    const response = await api.searchTokens('USD Coin')

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer wallet-access-token')
    expect(new Headers(request?.headers).get('Content-Type')).toBe('application/json')
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'token-search', query: 'USD Coin' })
  })

  it('routes recent launches through the same authenticated Wallet API', async () => {
    const getToken = vi.fn(async () => 'wallet-access-token')
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ provider: 'jupiter', tokens: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(getToken, { origin: BILLING_API_ORIGIN, jupiterApi: true })

    expect((await api.recentTokens()).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter`)
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'token-recent' })
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer wallet-access-token')
  })

  it('does not send keyless Mainnet requests directly to Jupiter', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(undefined, { origin: BILLING_API_ORIGIN, jupiterApi: true })

    await expect(api.order(new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' })))
      .rejects.toThrow(JUPITER_AUTH_REQUIRED)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('routes guest quotes through the public Wallet gateway without requesting an Auth0 token', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(undefined, {
      origin: BILLING_API_ORIGIN, jupiterApi: true, jupiterApiPublic: true,
    }, true)
    const params = new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' })

    expect((await api.order(params)).status).toBe(200)
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/jupiter/public`)
    expect(new Headers(request?.headers).get('Content-Type')).toBe('application/json')
    expect(new Headers(request?.headers).has('Authorization')).toBe(false)
    expect(JSON.parse(String(request?.body))).toEqual({ action: 'order', query: params.toString() })
  })

  it('turns an expired Auth0 session into a clear sign-in prompt', async () => {
    const getToken = vi.fn(async () => { throw new Error('login_required') })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(getToken, { origin: BILLING_API_ORIGIN, jupiterApi: true })

    await expect(api.order(new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' })))
      .rejects.toThrow(JUPITER_AUTH_REQUIRED)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed when the protected Jupiter backend is not configured', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const api = createJupiterApi(undefined, { origin: BILLING_API_ORIGIN, jupiterApi: false })

    await expect(api.order(new URLSearchParams({ inputMint: 'input', outputMint: 'output', amount: '1' })))
      .rejects.toThrow('Secure Jupiter API is not configured.')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
