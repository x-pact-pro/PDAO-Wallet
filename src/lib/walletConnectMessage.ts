import { reviewDappMessage } from './dappMessageReview'

export function walletConnectMessageBytes(value: string): Uint8Array {
  if (value.length > 32_768) throw new Error('This message is too long to approve safely.')
  return /^0x(?:[0-9a-fA-F]{2})*$/.test(value) ? Uint8Array.from(value.slice(2).match(/.{2}/g)?.map(byte => Number.parseInt(byte, 16)) ?? []) : new TextEncoder().encode(value)
}

/** Show every byte that will be signed; binary payloads are rendered as complete hex. */
export function previewWalletConnectMessage(value: string) {
  return reviewDappMessage(walletConnectMessageBytes(value)).preview
}
