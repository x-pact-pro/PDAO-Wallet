import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'
import { hasChromeAskAccess, isChromeAskPage } from '../platform/chromeAskPermission'

const gateway = `${BILLING_API_ORIGIN}/v1/trade/jupiter`
const publicGateway = `${BILLING_API_ORIGIN}/v1/trade/jupiter/public`
export const JUPITER_AUTH_REQUIRED = 'Sign in to use secure swap and token services.'

type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>

/** Routes Jupiter requests through the Wallet API; guest trading uses the bounded public route. */
export function createJupiterApi(getToken?: GetToken, config = globalThis.window?.PDAO_CONFIG?.walletApi, allowAnonymous = false) {
  const protectedRoute = config?.jupiterApi === true && getToken !== undefined
  const publicRoute = allowAnonymous && config?.jupiterApiPublic === true
  const endpoint = protectedRoute ? gateway : publicRoute ? publicGateway : undefined
  async function walletRequest(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const bounded = signal ?? AbortSignal.timeout(20_000)
    bounded.throwIfAborted()
    if (!getToken && config?.jupiterApi === true && !publicRoute) throw new Error(JUPITER_AUTH_REQUIRED)
    if (!endpoint || config?.origin !== BILLING_API_ORIGIN) throw new Error('Secure Jupiter API is not configured.')

    if (isChromeAskPage() && !await abortable(hasChromeAskAccess(), bounded))
      throw new Error('Allow the extension to connect to your wallet before trading.')

    const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' })
    if (protectedRoute) {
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
      headers.set('Authorization', `Bearer ${token}`)
    }

    return fetch(endpoint, {
      method: 'POST', body: JSON.stringify(body),
      headers,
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
