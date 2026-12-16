import { validateExchangeImport, type ImportedExchangeRecord } from './exchangeAccountImport'

export const EXCHANGE_ACCOUNT_API = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
export const EXCHANGE_ACCOUNT_AUDIENCE = 'https://wallet.privatedao.org/api'
export const COINBASE_NATIVE_RETURN = 'com.pdaowallet://auth.pdaowallet.com/capacitor/com.pdaowallet/callback'
export const COINBASE_CHROME_RETURN = 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/coinbase-import'
export const COINBASE_FIREFOX_RETURN = 'https://704ca187eca8e2f38b2f77f9e55aaa295e52d542.extensions.allizom.org/coinbase-import'
export const COINBASE_FIREFOX_ANDROID_RETURN = 'https://pdaowallet.com/coinbase-import'
const COINBASE_WEB_RETURNS = new Set(['https://pdaowallet.com', 'https://www.pdaowallet.com',
  'https://wallet.privatedao.org', 'https://main.d1yr54h1b2l04l.amplifyapp.com',
  'https://main.d2iwf2bo6lci0r.amplifyapp.com'])
const root = '/v1/exchange/coinbase/authorizations'
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export type AccountImportAttempt = {
  attemptId: string; status: 'created' | 'pending' | 'awaiting_completion' | 'processing' | 'complete' | 'failed' | 'cancelled'
  expiresAt: number; launchUrl?: string; snapshot?: ImportedExchangeRecord
}
const errorMessage: Record<string, string> = {
  authentication_required: 'Sign in to PDAO Wallet again before authorizing an exchange account.',
  coinbase_registration_required: 'Coinbase account authorization is not enabled: this wallet needs an approved Coinbase OAuth registration. Balance-file and watch imports remain available.',
  authorization_expired: 'The account authorization expired. Start a new account import.',
  authorization_not_found: 'This account import is unavailable in the current signed-in workspace.',
  consent_completion_required: 'Return from Coinbase in the wallet that opened consent. An attempt ID alone cannot import account balances.',
  unsupported_consent_origin: 'Coinbase consent is available only from a configured wallet web, Android, Chrome or Firefox extension.',
}
export function accountImportAttemptKey(scope: string) { return `pdao-coinbase-attempt-v1:${encodeURIComponent(scope)}` }
export function isAccountImportAttemptId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}
export function validateCoinbaseLaunch(value: unknown, id: string): string {
  if (typeof value !== 'string') throw new Error('The account authorization link is missing.')
  const url = new URL(value)
  if (url.origin !== EXCHANGE_ACCOUNT_API || url.pathname !== '/v1/exchange/coinbase/launch' ||
      url.username || url.password || url.hash || url.searchParams.get('id') !== id ||
      !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('ticket') ?? '') ||
      [...url.searchParams.keys()].sort().join(',') !== 'id,ticket')
    throw new Error('The account authorization link is not from the wallet API.')
  return url.href
}
export function parseCoinbaseConsentReturn(value: string, expected: string): { attemptId: string; proof: string } | null {
  let url: URL, target: URL
  try { url = new URL(value); target = new URL(expected) } catch { return null }
  if (url.protocol !== target.protocol || url.host !== target.host || url.pathname !== target.pathname ||
      url.username || url.password || url.hash || [...url.searchParams.keys()].sort().join(',') !== 'pdao_cex_attempt,pdao_cex_proof')
    return null
  const attemptId = url.searchParams.get('pdao_cex_attempt'), proof = url.searchParams.get('pdao_cex_proof')
  return isAccountImportAttemptId(attemptId) && /^[A-Za-z0-9_-]{43}$/.test(proof ?? '') ? { attemptId, proof: proof! } : null
}
export function parseCoinbaseConsentMessage(event: Pick<MessageEvent, 'origin' | 'source' | 'data'>, popup: Window | null) {
  if (!popup || event.source !== popup || event.origin !== EXCHANGE_ACCOUNT_API ||
      event.data?.type !== 'pdao-coinbase-complete' || !isAccountImportAttemptId(event.data.attemptId) ||
      typeof event.data.proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(event.data.proof)) return null
  return { attemptId: event.data.attemptId as string, proof: event.data.proof as string }
}
/** A popup whose opener was isolated can return via a fragment, never a server query. */
export function parseCoinbaseWebReturn(value: string, origin: string) {
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (!COINBASE_WEB_RETURNS.has(origin) || url.origin !== origin ||
    url.pathname !== '/' || url.search || !url.hash) return null
  return parseCoinbaseConsentReturn(`${origin}/?${url.hash.slice(1)}`, origin + '/')
}
export function createExchangeAccountClient(input: {
  accountScope: string
  getIdentityToken: (signal: AbortSignal) => Promise<string>
  fetchImpl?: typeof fetch
  surface?: 'web' | 'android' | 'chrome' | 'firefox' | 'firefox-android'
}) {
  const call = async (method: 'GET' | 'POST', path: string, signal: AbortSignal, body?: object) => {
    signal.throwIfAborted()
    const token = await input.getIdentityToken(signal)
    signal.throwIfAborted()
    if (!token) throw new Error(errorMessage.authentication_required)
    const response = await (input.fetchImpl ?? fetch)(EXCHANGE_ACCOUNT_API + path, {
      method, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error', cache: 'no-store',
      credentials: 'omit', headers: { accept: 'application/json', authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    signal.throwIfAborted()
    const value = await response.json().catch(() => null)
    if (!response.ok && !(response.status === 409 && value?.error === 'authorization_in_progress'))
      throw new Error(errorMessage[value?.error] ?? 'Account import is unavailable. The account API may not be deployed or reachable. Your file imports are unaffected.')
    return value
  }
  const status = async (id: string, signal: AbortSignal): Promise<AccountImportAttempt> => {
    if (!isAccountImportAttemptId(id)) throw new Error('Invalid account import identifier.')
    const value = await call('GET', `${root}/${id}`, signal)
    if (value?.attemptId !== id || !['created', 'pending', 'awaiting_completion', 'processing', 'complete', 'failed', 'cancelled'].includes(value.status) ||
        !Number.isInteger(value.expiresAt) || value.expiresAt <= Date.now() / 1000)
      throw new Error('The account import response is invalid or expired.')
    const result: AccountImportAttempt = { attemptId: id, status: value.status, expiresAt: value.expiresAt }
    if (value.status === 'created') result.launchUrl = validateCoinbaseLaunch(value.launchUrl, id)
    if (value.status === 'complete') {
      result.snapshot = validateExchangeImport(value.snapshot, input.accountScope)
      if (result.snapshot.kind !== 'authorized-account' || result.snapshot.provider !== 'coinbase')
        throw new Error('The response is not an authorized Coinbase account snapshot.')
    }
    return result
  }
  return {
    status,
    async start(signal: AbortSignal): Promise<AccountImportAttempt> {
      const value = await call('POST', root, signal, { surface: input.surface ?? 'web' })
      if (!isAccountImportAttemptId(value?.attemptId)) throw new Error('The account import identifier is missing.')
      // A lost start response/parallel start resumes the owner's existing attempt.
      return status(value.attemptId, signal)
    },
    async complete(id: string, proof: string, signal: AbortSignal) {
      if (!isAccountImportAttemptId(id) || !/^[A-Za-z0-9_-]{43}$/.test(proof)) throw new Error('Invalid consent return.')
      await call('POST', `${root}/${id}/complete`, signal, { proof })
      return status(id, signal)
    },
    async cancel(id: string, signal: AbortSignal) {
      if (!isAccountImportAttemptId(id)) throw new Error('Invalid account import identifier.')
      return call('POST', `${root}/${id}/cancel`, signal)
    },
  }
}
