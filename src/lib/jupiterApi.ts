import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'

const ORDER = 'https://api.jup.ag/swap/v2/order'
const gateway = `${BILLING_API_ORIGIN}/v1/trade/jupiter`
export const JUPITER_AUTH_REQUIRED = 'Sign in with Google to request a secure Jupiter quote.'

type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>

/** Routes production Jupiter requests through the authenticated Wallet API. */
export function createJupiterApi(getToken?: GetToken, config = globalThis.window?.PDAO_CONFIG?.walletApi) {
  const protectedRoute = config?.jupiterApi === true

  async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input))
    const method = init?.method?.toUpperCase() ?? 'GET'
    const signal = init?.signal ?? AbortSignal.timeout(20_000)
    signal.throwIfAborted()
    if (url.origin !== 'https://api.jup.ag' || url.pathname !== '/swap/v2/order' && url.pathname !== '/swap/v2/execute')
      throw new Error('Unknown Jupiter Trade API request.')

    if (!protectedRoute || config?.origin !== BILLING_API_ORIGIN) throw new Error('Secure Jupiter Trade API is not configured.')
    if (!getToken) throw new Error(JUPITER_AUTH_REQUIRED)

    const action = url.pathname.endsWith('/order') ? 'order' : 'execute'
    if (action === 'order' && method !== 'GET' || action === 'execute' && method !== 'POST')
      throw new Error('Invalid Jupiter Trade API method.')
    const body = action === 'order'
      ? JSON.stringify({ action, query: url.searchParams.toString() })
      : JSON.stringify({ action, ...(typeof init?.body === 'string' ? JSON.parse(init.body) : {}) })

    let token: string | undefined
    try {
      token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), signal)
    } catch {
      signal.throwIfAborted()
      throw new Error(JUPITER_AUTH_REQUIRED)
    }
    if (typeof token !== 'string' || !token || /\s/.test(token))
      throw new Error(JUPITER_AUTH_REQUIRED)

    return fetch(gateway, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
  }

  return {
    request,
    order(params: URLSearchParams, signal?: AbortSignal) {
      const url = `${ORDER}?${params}`
      return request(url, { headers: { accept: 'application/json' }, signal, cache: 'no-store' })
    },
  }
}

export type JupiterApi = ReturnType<typeof createJupiterApi>
export const publicJupiterApi = createJupiterApi()
