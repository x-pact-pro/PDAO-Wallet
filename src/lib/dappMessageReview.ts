import { getBytes, hexlify, verifyMessage } from 'ethers'
import { verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'

export type DappMessageReview = Readonly<{ hex: string; preview: string }>

/** Keep an immutable encoding; a fresh byte array is made only for signing. */
export function reviewDappMessage(bytes: Uint8Array): DappMessageReview {
  const hex = hexlify(bytes)
  let preview = `Binary message · ${bytes.length} bytes\n${hex}`
  try {
    // Preserve BOM and expose formatting/control bytes through the raw view.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (/^[\p{L}\p{M}\p{N}\p{P}\p{Z}\p{S}\r\n\t]*$/u.test(text)) preview = text || '(empty message)'
  } catch { /* Binary data remains fully visible as hex. */ }
  return Object.freeze({ hex, preview })
}

export async function signReviewedEvmMessage(
  review: DappMessageReview, account: string, assertActive: () => void,
  sign: (bytes: Uint8Array) => Promise<string>,
) {
  assertActive()
  const bytes = getBytes(review.hex)
  try {
    const signature = await sign(bytes)
    assertActive()
    if (verifyMessage(getBytes(review.hex), signature).toLowerCase() !== account.toLowerCase()) {
      throw new Error('The signature does not match the reviewed message and selected account.')
    }
    return signature
  } finally { bytes.fill(0) }
}

export async function signReviewedSolanaMessage(
  review: DappMessageReview, account: string, assertActive: () => void,
  sign: (bytes: Uint8Array) => Promise<Uint8Array>,
) {
  assertActive()
  const bytes = getBytes(review.hex)
  let signature: Uint8Array | undefined
  let verified = false
  try {
    signature = await sign(bytes)
    assertActive()
    if (!await verifyAsync(signature, getBytes(review.hex), bs58.decode(account))) {
      throw new Error('The signature does not match the reviewed message and selected account.')
    }
    assertActive()
    verified = true
    return signature
  } finally {
    bytes.fill(0)
    if (!verified) signature?.fill(0)
  }
}
