import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'

const gateway = `${BILLING_API_ORIGIN}/v1/trade/jupiter`
export const JUPITER_AUTH_REQUIRED = 'Sign in to use secure swap and token services.'

type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>

/** Routes Alchemy Solana swap requests and Jupiter token metadata through the authenticated Wallet API. */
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

  return {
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
      return walletRequest({ action: 'order', query: params.toString() }, signal)
    },
    build(params: URLSearchParams, signal?: AbortSignal) {
      return walletRequest({ action: 'build', query: params.toString() }, signal)
    },
  }
}

export type JupiterApi = ReturnType<typeof createJupiterApi>
export const publicJupiterApi = createJupiterApi()
