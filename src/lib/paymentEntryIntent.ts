import type { privatePayServiceId } from './exchangeCatalog'

export type PaymentEntryIntent =
  | { rail: 'walletconnect'; link: string }
  | { rail: 'privatepay'; service: typeof privatePayServiceId }

const payLinkPrefix = 'https://pay.walletconnect.com/'
export const walletConnectPayIdPattern = /^pay_[a-z\d_-]{1,124}$/i

/** A routed link must be the complete, canonical merchant URL. */
export function isWalletConnectPayEntryLink(value: string): boolean {
  return value.startsWith(payLinkPrefix) && value.length === value.trim().length
    && walletConnectPayIdPattern.test(value.slice(payLinkPrefix.length))
}
