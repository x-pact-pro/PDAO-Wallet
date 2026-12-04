import { createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit'
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types'
import { Connection, type Commitment } from '@solana/web3.js'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'
import { hasChromeAskAccess, isChromeAskPage } from '../platform/chromeAskPermission'
import { solanaMainnetRpcUrl } from './solanaMainnet'

const gateway = `${BILLING_API_ORIGIN}/v1/trade/solana-rpc`
const reads = new Set(['getGenesisHash', 'getBlockHeight', 'getBalance', 'isBlockhashValid', 'getMinimumBalanceForRentExemption',
  'getMultipleAccounts', 'getAccountInfo', 'getSignatureStatuses', 'getTransaction'])
type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>
type TradeConnection = Pick<Connection, 'getGenesisHash' | 'getBlockHeight' | 'isBlockhashValid' | 'getMinimumBalanceForRentExemption' |
  'getAddressLookupTable' | 'getAccountInfo' | 'getParsedAccountInfo' | 'getSignatureStatuses' | 'getTransaction' | 'simulateTransaction'>

function isUnsignedSimulation(method: string, params: unknown) {
  if (method !== 'simulateTransaction' || !Array.isArray(params) || params.length !== 2) return false
  const [encoded, config] = params
  if (typeof encoded !== 'string' || encoded.length > 1644 || config?.encoding !== 'base64' || config.sigVerify === true) return false
  const packet = atob(encoded)
  return packet.length >= 136 && packet.length <= 1232 && packet.charCodeAt(0) === 1 &&
    packet.slice(1, 65) === '\0'.repeat(64) && packet.charCodeAt(65) === 128 && packet.charCodeAt(66) === 1
}

/** The funded provider route is available only to an authenticated Wallet user. */
export function createJupiterTradeRpc(getToken?: GetToken, config = globalThis.window?.PDAO_CONFIG?.walletApi) {
  const protectedRoute = config?.jupiterTradeRpc === true && getToken !== undefined
  const endpoint = protectedRoute ? gateway : solanaMainnetRpcUrl

  async function post(body: string, signal?: AbortSignal | null) {
    const { method, params } = JSON.parse(body)
    if (!reads.has(method) && !isUnsignedSimulation(method, params)) throw Error('This Trade connection supports reads and unsigned simulation only.')
    const deadline = AbortSignal.timeout(18_000)
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
    bounded.throwIfAborted()
    const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' })
    if (protectedRoute) {
      if (config.origin !== BILLING_API_ORIGIN) throw Error('Unknown Wallet Trade API.')
      if (isChromeAskPage() && !await abortable(hasChromeAskAccess(), bounded)) throw Error('Allow access to the Wallet API in the extension to use Trade RPC.')
      bounded.throwIfAborted()
      let token: string | undefined
      try { token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), bounded) }
      catch { bounded.throwIfAborted(); throw Error('Wallet Trade RPC authorization is unavailable.') }
      if (typeof token !== 'string' || !token || /\s/.test(token)) throw Error('Wallet Trade RPC authorization is unavailable.')
      headers.set('Authorization', `Bearer ${token}`)
    }
    bounded.throwIfAborted()
    return fetch(endpoint, { method: 'POST', body, headers, signal: bounded, cache: 'no-store',
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
  }
  const transport: RpcTransport = async <T>({ payload, signal }: Parameters<RpcTransport>[0]): Promise<T> => {
    const response = await post(stringifyJsonWithBigInts(payload), signal)
    if (!response.ok) throw Error(`Trade RPC returned HTTP ${response.status}.`)
    return parseJsonWithBigInts(await response.text()) as T
  }
  const rpc = createSolanaRpcFromTransport(transport)
  const balances: Pick<typeof rpc, 'getBalance' | 'getMultipleAccounts' | 'getMinimumBalanceForRentExemption'> = rpc
  return {
    balances,
    connection(signal?: AbortSignal, commitment: Commitment = 'confirmed'): TradeConnection {
      return new Connection(endpoint, { commitment, disableRetryOnRateLimit: true, fetch: (url, init) => {
        if (String(url) !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string') throw Error('Invalid Trade RPC request.')
        const combined = signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init.signal
        return post(init.body, combined)
      } })
    },
  }
}
export type JupiterTradeRpc = ReturnType<typeof createJupiterTradeRpc>
export const publicJupiterTradeRpc = createJupiterTradeRpc()
