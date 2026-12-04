import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'

const ORDER = 'https://api.jup.ag/swap/v2/order'
const gateway = `${BILLING_API_ORIGIN}/v1/trade/jupiter`
export const JUPITER_AUTH_REQUIRED = 'Sign in to use secure Jupiter services.'

type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>

/** Routes production Jupiter requests through the authenticated Wallet API. */
export function createJupiterApi(getToken?: GetToken, config = globalThis.window?.PDAO_CONFIG?.walletApi) {
  const protectedRoute = config?.jupiterApi === true
  async function walletRequest(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const bounded = signal ?? AbortSignal.timeout(20_000)
    bounded.throwIfAborted()
    if (!protectedRoute || config?.origin !== BILLING_API_ORIGIN) throw new Error('Secure Jupiter API is not configured.')
    if (!getToken) throw new Error(JUPITER_AUTH_REQUIRED)

    let token: string | undefined
    try {
      token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), bounded)
    } catch {
      bounded.throwIfAborted()
      throw new Error(JUPITER_AUTH_REQUIRED)
    }
    if (typeof token !== 'string' || !token || /\s/.test(token))
      throw new Error(JUPITER_AUTH_REQUIRED)

    return fetch(gateway, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: bounded,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
  }

  async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input))
    const method = init?.method?.toUpperCase() ?? 'GET'
    const signal = init?.signal ?? AbortSignal.timeout(20_000)
    signal.throwIfAborted()
    if (url.origin !== 'https://api.jup.ag' || url.pathname !== '/swap/v2/order' && url.pathname !== '/swap/v2/execute')
      throw new Error('Unknown Jupiter Trade API request.')
    const action = url.pathname.endsWith('/order') ? 'order' : 'execute'
    if (action === 'order' && method !== 'GET' || action === 'execute' && method !== 'POST')
      throw new Error('Invalid Jupiter Trade API method.')
    const body = action === 'order'
      ? { action, query: url.searchParams.toString() }
      : { action, ...(typeof init?.body === 'string' ? JSON.parse(init.body) : {}) }
    return walletRequest(body, signal)
  }

  return {
    request,
    async searchTokens(query: string, signal?: AbortSignal) {
      if (typeof query !== 'string' || query.length < 1 || query.length > 64 ||
          !/^[\p{L}\p{M}\p{N}$ _.-]+$/u.test(query) || /^\s|\s$/.test(query))
        throw new Error('Invalid Solana token search.')
      return walletRequest({ action: 'token-search', query }, signal)
    },
    recentTokens(signal?: AbortSignal) {
      return walletRequest({ action: 'token-recent' }, signal)
    },
    order(params: URLSearchParams, signal?: AbortSignal) {
      const url = `${ORDER}?${params}`
      return request(url, { headers: { accept: 'application/json' }, signal, cache: 'no-store' })
    },
  }
}

export type JupiterApi = ReturnType<typeof createJupiterApi>
export const publicJupiterApi = createJupiterApi()
