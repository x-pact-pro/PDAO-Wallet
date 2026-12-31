import { Wallet, getBytes, hexlify } from 'ethers'
import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import { describe, expect, it, vi } from 'vitest'
import bs58 from 'bs58'
import { reviewDappMessage, signReviewedEvmMessage, signReviewedSolanaMessage } from './dappMessageReview'

describe('full message review', () => {
  it('shows the entire UTF-8 message and keeps its signed bytes immutable', () => {
    const text = 'Review this text. '.repeat(100) + 'End: transfer authorization'
    const bytes = new TextEncoder().encode(text)
    const review = reviewDappMessage(bytes)
    bytes.fill(0)
    expect(review.preview).toBe(text)
    expect(new TextDecoder().decode(getBytes(review.hex))).toBe(text)
    expect(Object.isFrozen(review)).toBe(true)
  })
  it.each(['\ufeffApprove', 'Approve\u0000withdraw', 'Approve\u202e123', 'Approve\u200bwithdraw'])('exposes hidden bytes in %j', text => {
    const bytes = new TextEncoder().encode(text)
    const review = reviewDappMessage(bytes)
    expect(review.preview).toContain(hexlify(bytes))
    expect(review.preview).toContain('Binary message')
  })
  it('does not truncate opaque messages and permits readable combining marks', () => {
    const bytes = new Uint8Array(16384).fill(255)
    expect(reviewDappMessage(bytes).preview).toContain(hexlify(bytes))
    expect(reviewDappMessage(new TextEncoder().encode('مَرْحَبًا')).preview).toBe('مَرْحَبًا')
    expect(reviewDappMessage(new Uint8Array()).preview).toBe('(empty message)')
  })
})

describe('message signing approval boundaries', () => {
  const review = reviewDappMessage(new TextEncoder().encode('Approve exactly this message'))
  it('verifies an EVM signature over the displayed bytes and clears the signer input', async () => {
    const wallet = Wallet.createRandom()
    let input: Uint8Array | undefined
    const result = await signReviewedEvmMessage(review, wallet.address, () => {}, bytes => {
      input = bytes
      return wallet.signMessage(bytes)
    })
    expect(result).toBe(await wallet.signMessage(getBytes(review.hex)))
    expect(input?.every(byte => byte === 0)).toBe(true)
  })
  it('checks liveness before and after an EVM signer await', async () => {
    const wallet = Wallet.createRandom()
    const sign = vi.fn(async (bytes: Uint8Array) => wallet.signMessage(bytes))
    await expect(signReviewedEvmMessage(review, wallet.address, () => { throw new Error('Ended') }, sign)).rejects.toThrow('Ended')
    expect(sign).not.toHaveBeenCalled()
    let active = true
    await expect(signReviewedEvmMessage(review, wallet.address, () => { if (!active) throw new Error('Ended') }, async bytes => {
      const result = await wallet.signMessage(bytes)
      active = false
      return result
    })).rejects.toThrow('Ended')
  })
  it('rejects a different EVM signer or a callback that signs changed bytes', async () => {
    const wallet = Wallet.createRandom()
    const other = Wallet.createRandom()
    await expect(signReviewedEvmMessage(review, wallet.address, () => {}, bytes => other.signMessage(bytes))).rejects.toThrow('does not match')
    await expect(signReviewedEvmMessage(review, wallet.address, () => {}, bytes => {
      bytes[0] ^= 1
      return wallet.signMessage(bytes)
    })).rejects.toThrow('does not match')
  })
  it('verifies Solana message signatures against the original bytes', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    try {
      const account = bs58.encode(await getPublicKeyAsync(seed))
      const signature = await signReviewedSolanaMessage(review, account, () => {}, bytes => signAsync(bytes, seed))
      expect(signature).toEqual(await signAsync(getBytes(review.hex), seed))
      signature.fill(0)
    } finally { seed.fill(0) }
  })
  it('clears a withheld Solana signature when the request expires during signing', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    let signature: Uint8Array | undefined
    let input: Uint8Array | undefined
    try {
      const account = bs58.encode(await getPublicKeyAsync(seed))
      let active = true
      await expect(signReviewedSolanaMessage(review, account, () => { if (!active) throw new Error('Expired') }, async bytes => {
        input = bytes; signature = await signAsync(bytes, seed); active = false; return signature
      })).rejects.toThrow('Expired')
      expect(input?.every(byte => byte === 0)).toBe(true)
      expect(signature?.every(byte => byte === 0)).toBe(true)
    } finally { seed.fill(0) }
  })
  it('rejects and clears Solana signatures for another message or account', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    const other = crypto.getRandomValues(new Uint8Array(32))
    try {
      const account = bs58.encode(await getPublicKeyAsync(seed))
      for (const changed of [true, false]) {
        let signature: Uint8Array | undefined
        await expect(signReviewedSolanaMessage(review, account, () => {}, async bytes => {
          if (changed) bytes[0] ^= 1
          signature = await signAsync(bytes, changed ? seed : other)
          return signature
        })).rejects.toThrow('does not match')
        expect(signature?.every(byte => byte === 0)).toBe(true)
      }
    } finally { seed.fill(0); other.fill(0) }
  })
})
