export const PRIVATEPAY_ORIGIN = 'https://agent.pdaowallet.com'
export const PREVIOUS_PRIVATEPAY_ORIGIN = 'https://agents.pdaowallet.com'
export const LEGACY_PRIVATEPAY_ORIGIN = 'https://agents.privatedao.org'
export const PRIVATEPAY_ORIGINS = Object.freeze([
  PRIVATEPAY_ORIGIN,
  PREVIOUS_PRIVATEPAY_ORIGIN,
  LEGACY_PRIVATEPAY_ORIGIN,
] as const)
export type PrivatePayOrigin = (typeof PRIVATEPAY_ORIGINS)[number]

// Exchange binds its own resource URLs to that exact audience. Merchant resources use the issuing Exchange.
export function privatePayCheckoutOrigin(resource: string): PrivatePayOrigin {
  return PRIVATEPAY_ORIGINS.find(origin => resource === origin || resource.startsWith(`${origin}/`))
    ?? PRIVATEPAY_ORIGIN
}

// Wallet v1 persisted the purchase before it had an explicit Exchange signing origin.
export function privatePayRecordOrigin(origin: unknown): PrivatePayOrigin {
  if (origin === undefined) return LEGACY_PRIVATEPAY_ORIGIN
  if (PRIVATEPAY_ORIGINS.some(candidate => candidate === origin)) return origin as PrivatePayOrigin
  throw new Error('Unrecognized PrivatePAY origin in the original purchase.')
}
