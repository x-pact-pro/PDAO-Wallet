import { PublicKey } from '@solana/web3.js'
import { expect, it } from 'vitest'
import { CLASSIC_TOKEN_PROGRAM, decodeSwapMint, TOKEN_2022_PROGRAM } from './swapMint'

const pdao = new PublicKey('9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump')
// Finalized mainnet account at slot 473108024, fetched without a signer.
const pdaoData = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUf3tJC5oAwAGAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAARIAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIGXJ2qcJnAxitHPUWzKapUsQCRRB0p3gHBbj8r4bezvEwCiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgZcnapwmcDGK0c9RbMpqlSxAJFEHSneAcFuPyvht7O8LAAAAUHJpdmF0ZURBTyAEAAAAUERBT0MAAABodHRwczovL2lwZnMuaW8vaXBmcy9RbWNLcWhyNXRORFRoblU3VHVoMzFvdFpOUjFvdXZpTXRoVXVnVHFKWmhDeTd6AAAAAA==', 'base64')

it('decodes the actual PDAO mint and base-only initialized mints', () => {
  expect(pdaoData).toHaveLength(400)
  for (const length of [82, 166, 400])
    expect(decodeSwapMint(pdao, TOKEN_2022_PROGRAM, pdaoData.subarray(0, length))).toEqual({ program: TOKEN_2022_PROGRAM, decimals: 6 })
  expect(decodeSwapMint(pdao, CLASSIC_TOKEN_PROGRAM, pdaoData.subarray(0, 82)).decimals).toBe(6)
  expect(() => decodeSwapMint(pdao, CLASSIC_TOKEN_PROGRAM, pdaoData)).toThrow()
})

it.each([
  ['uninitialized', 45, 0], ['wrong account type', 165, 2], ['nonzero padding', 100, 1],
  ['transfer fee', 166, 1], ['transfer hook', 166, 14], ['pointer authority', 170, 1],
  ['external metadata pointer', 202, 1], ['duplicate pointer', 234, 18], ['update authority', 238, 1],
  ['foreign embedded mint', 270, 1], ['malformed string', 303, 255], ['impossible additional metadata count', 399, 1],
] as const)('rejects %s', (_label, offset, value) => {
  const malformed = Buffer.from(pdaoData)
  malformed[offset] = value
  expect(() => decodeSwapMint(pdao, TOKEN_2022_PROGRAM, malformed)).toThrow()
})

it('rejects mismatched, incomplete and trailing extensions', () => {
  const decode = (data: Uint8Array) => decodeSwapMint(pdao, TOKEN_2022_PROGRAM, data)
  for (const length of [83, 165, 234, 355, 399]) expect(() => decode(pdaoData.subarray(0, length))).toThrow()
  expect(() => decode(Buffer.concat([pdaoData, Buffer.from([0])]))).toThrow()
  expect(() => decode(Buffer.concat([pdaoData.subarray(0, 166), pdaoData.subarray(234)]))).toThrow()
})
