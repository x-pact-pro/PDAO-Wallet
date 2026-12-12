import { createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit'
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types'
import { Connection, type Commitment } from '@solana/web3.js'
import { abortable, BILLING_API_AUDIENCE, BILLING_API_ORIGIN, type BillingTokenOptions } from './assistantBilling'
import { hasChromeAskAccess, isChromeAskPage } from '../platform/chromeAskPermission'
import { solanaMainnetRpcUrl } from './solanaMainnet'

const gateway = `${BILLING_API_ORIGIN}/v1/trade/solana-rpc`
const reads = new Set(['getGenesisHash', 'getSlot', 'getBlockTime', 'getBlockHeight', 'getLatestBlockhash', 'getFeeForMessage', 'getBalance',
  'isBlockhashValid', 'getMinimumBalanceForRentExemption', 'getMultipleAccounts', 'getAccountInfo',
  'getProgramAccounts', 'getSignatureStatuses', 'getTransaction'])
type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>
type TradeConnection = Pick<Connection, 'getGenesisHash' | 'getBlockHeight' | 'isBlockhashValid' | 'getMinimumBalanceForRentExemption' |
  'getAddressLookupTable' | 'getAccountInfo' | 'getParsedAccountInfo' | 'getSignatureStatuses' | 'getTransaction' |
  'getMultipleAccountsInfoAndContext' | 'getLatestBlockhashAndContext' | 'getFeeForMessage' | 'simulateTransaction' | 'sendRawTransaction'>

function isUnsignedSimulation(method: string, params: unknown) {
  if (method !== 'simulateTransaction' || !Array.isArray(params) || params.length !== 2) return false
  const [encoded, config] = params
  if (typeof encoded !== 'string' || encoded.length > 1644 || config?.encoding !== 'base64' || config.sigVerify === true) return false
  const packet = atob(encoded)
  return packet.length >= 136 && packet.length <= 1232 && packet.charCodeAt(0) === 1 &&
    packet.slice(1, 65) === '\0'.repeat(64) && packet.charCodeAt(65) === 128 && packet.charCodeAt(66) === 1
}
function isSignedSubmission(method: string, params: unknown) {
  if (method !== 'sendTransaction' || !Array.isArray(params) || params.length !== 2) return false
  const [encoded, config] = params
  if (typeof encoded !== 'string' || encoded.length > 1644 || !config || config.encoding !== 'base64' ||
      config.skipPreflight !== false || !['confirmed', 'finalized'].includes(config.preflightCommitment) ||
      !Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 2 ||
      (config.minContextSlot !== undefined && (!Number.isSafeInteger(config.minContextSlot) || config.minContextSlot < 0))) return false
  const packet = atob(encoded)
  if (btoa(packet) !== encoded || packet.length < 67 || packet.length > 1232 || packet.charCodeAt(0) !== 1) return false
  let signatureIsPresent = false
  for (let index = 1; index < 65; index++) signatureIsPresent ||= packet.charCodeAt(index) !== 0
  const first = packet.charCodeAt(65)
  return signatureIsPresent && (first === 0x80 ? packet.charCodeAt(66) : first) === 1
}

/** The funded provider route is available only to an authenticated Wallet user. */
export function createJupiterTradeRpc(getToken?: GetToken, config = globalThis.window?.PDAO_CONFIG?.walletApi, requireProtected = false) {
  const protectedRoute = config?.jupiterTradeRpc === true && getToken !== undefined
  const endpoint = protectedRoute ? gateway : solanaMainnetRpcUrl

  async function post(body: string, signal?: AbortSignal | null) {
    const { method, params } = JSON.parse(body)
    if (requireProtected && !protectedRoute) throw Error('Solana trading is temporarily unavailable in this release.')
    if (!reads.has(method) && !isUnsignedSimulation(method, params) && !isSignedSubmission(method, params)) {
      throw Error('This Trade connection supports reads and unsigned simulation, plus signed user submission only.')
    }
    const deadline = AbortSignal.timeout(18_000)
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
    bounded.throwIfAborted()
    const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' })
    if (protectedRoute) {
      if (config.origin !== BILLING_API_ORIGIN) throw Error('Trading is temporarily unavailable in this release.')
      if (isChromeAskPage() && !await abortable(hasChromeAskAccess(), bounded)) throw Error('Allow the extension to connect to your wallet before trading.')
      bounded.throwIfAborted()
      let token: string | undefined
      try { token = await abortable(getToken({ authorizationParams: { audience: BILLING_API_AUDIENCE } }), bounded) }
      catch { bounded.throwIfAborted(); throw Error('Sign in again to continue with this trade.') }
      if (typeof token !== 'string' || !token || /\s/.test(token)) throw Error('Sign in again to continue with this trade.')
      headers.set('Authorization', `Bearer ${token}`)
    }
    if (method === 'sendTransaction' && !protectedRoute) {
      throw Error('Sign in again to continue with this trade.')
    }
    bounded.throwIfAborted()
    const response = await fetch(endpoint, { method: 'POST', body, headers, signal: bounded, cache: 'no-store',
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    if (protectedRoute && [401, 403].includes(response.status)) {
      throw Error('Sign in again to continue with this trade.')
    }
    return response
  }
  const transport: RpcTransport = async <T>({ payload, signal }: Parameters<RpcTransport>[0]): Promise<T> => {
    const response = await post(stringifyJsonWithBigInts(payload), signal)
    if (!response.ok) throw Error('Could not complete the trade request. Refresh the quote and try again.')
    return parseJsonWithBigInts(await response.text()) as T
  }
  async function request(method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
    const response = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal)
    if (!response.ok) throw Error('Could not complete the trade request. Refresh the quote and try again.')
    const value: unknown = JSON.parse(await response.text())
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Solana returned an invalid trade response.')
    const result = value as Record<string, unknown>
    if (result.jsonrpc !== '2.0' || result.id !== 1 || Object.hasOwn(result, 'error') || !Object.hasOwn(result, 'result')) {
      throw Error('Solana could not confirm this trade request.')
    }
    return result.result
  }
  const rpc = createSolanaRpcFromTransport(transport)
  const balances: Pick<typeof rpc, 'getBalance' | 'getMultipleAccounts' | 'getMinimumBalanceForRentExemption'> = rpc
  return {
    rpc,
    request,
    balances,
    connection(signal?: AbortSignal, commitment: Commitment = 'confirmed'): TradeConnection {
      return new Connection(endpoint, { commitment, disableRetryOnRateLimit: true, fetch: (url, init) => {
        if (String(url) !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string') throw Error('Could not prepare the trade request.')
        const combined = signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init.signal
        return post(init.body, combined)
      } })
    },
  }
}
export type JupiterTradeRpc = ReturnType<typeof createJupiterTradeRpc>
export const publicJupiterTradeRpc = createJupiterTradeRpc()
