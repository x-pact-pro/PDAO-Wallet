import type { BillingStatus } from './billingContract'

export type TestAccount = 'A' | 'B'
export type TestAttempt =
  | { action: 'checkout'; offerId: string; version: string; requestId: string }
  | { action: 'consume'; grantId: string; feature: string; usageId: string }

const origin = 'http://127.0.0.1:5174'
const storagePrefix = 'pdao.billing-simulation.'
export function selectedTestAccount(): TestAccount | '' {
  const value = sessionStorage.getItem(`${storagePrefix}account`)
  return value === 'A' || value === 'B' ? value : ''
}
export function selectTestAccount(account: TestAccount | '') {
  sessionStorage.setItem(`${storagePrefix}account`, account)
}
export function savedAttempt(account: TestAccount): TestAttempt | null {
  const value = sessionStorage.getItem(`${storagePrefix}attempt.${account}`)
  if (!value) return null
  const attempt = JSON.parse(value) as TestAttempt
  if ((attempt?.action === 'checkout' && [attempt.offerId, attempt.version, attempt.requestId].every(id)) ||
      (attempt?.action === 'consume' && [attempt.grantId, attempt.feature, attempt.usageId].every(id))) return attempt
  throw Error('Invalid saved simulation attempt. Open a fresh tab to start a new session.')
}
function id(value: unknown) { return typeof value === 'string' && /^[A-Za-z0-9][\w.:-]{0,95}$/.test(value) }
export function saveAttempt(account: TestAccount, attempt: TestAttempt | null) {
  const key = `${storagePrefix}attempt.${account}`
  if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt))
  else sessionStorage.removeItem(key)
}
export function usdc(baseUnits: string) {
  const digits = baseUnits.padStart(7, '0')
  const fraction = digits.slice(-6).replace(/0+$/, '')
  return `${digits.slice(0, -6)}${fraction ? '.' + fraction : ''} USDC`
}
export class SimulationError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}
async function request(action: string, body: object, signal: AbortSignal, token?: string) {
  if (window.location.origin !== origin) throw Error('Loopback required')
  const response = await fetch(`${origin}/__billing-simulation/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body), mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  })
  const result = await response.json()
  if (!response.ok) throw new SimulationError(typeof result?.error === 'string' ? result.error : 'simulation_unavailable')
  return result
}
export async function openTestSession(account: TestAccount, signal: AbortSignal): Promise<string> {
  const session = await request('session', { account }, signal)
  if (typeof session?.token !== 'string' || !session.token) throw Error('Test session unavailable')
  return session.token
}
export async function readTestLedger(token: string, signal: AbortSignal, attempt?: TestAttempt): Promise<BillingStatus> {
  const { action, ...body } = attempt ?? { action: 'status' }
  const value = await request(action, body, signal, token)
  if (value?.schemaVersion !== 1 || value.mode !== 'simulation' || value.commercialStatus !== 'simulation_only' ||
      value.paidAccess !== false || !Array.isArray(value.offers) || !Array.isArray(value.access) || !Number.isFinite(Date.parse(value.asOf))) {
    throw Error('Unexpected local ledger response')
  }
  return value
}
