import { PublicKey } from '@solana/web3.js'
import { describe, expect, it, vi } from 'vitest'
import {
  describeJupiterPriceReview, jupiterSwapToken, readJupiterSwapMint, SOL_MINT, type SwapSelection,
} from './jupiterOrder'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint'

function classicMint(decimals: number) {
  const data = Buffer.alloc(82)
  data[44] = decimals
  data[45] = 1
  return data
}

describe('Jupiter token-pair intent metadata', () => {
  it('verifies and keeps exact metadata for both SPL sides of a swap', async () => {
    const firstMint = new PublicKey(Uint8Array.from({ length: 32 }, (_, index) => index + 1))
    const secondMint = new PublicKey(Uint8Array.from({ length: 32 }, (_, index) => index + 33))
    const data = new Map([
      [firstMint.toBase58(), classicMint(8)],
      [secondMint.toBase58(), classicMint(3)],
    ])
    const connection = {
      getAccountInfo: vi.fn(async (mint: PublicKey) => {
        const mintData = data.get(mint.toBase58())
        return mintData ? { data: mintData, executable: false, lamports: 1n, owner: new PublicKey(CLASSIC_TOKEN_PROGRAM), rentEpoch: 0n, space: BigInt(mintData.length) } : null
      }),
    }
    const inputToken = await readJupiterSwapMint(connection, firstMint.toBase58())
    const outputToken = await readJupiterSwapMint(connection, secondMint.toBase58())
    const selection: SwapSelection = {
      payer: new PublicKey(Uint8Array.from({ length: 32 }, (_, index) => index + 65)).toBase58(),
      inputMint: inputToken.mint,
      outputMint: outputToken.mint,
      inputAmount: 123_456_789n,
      slippageBps: 50,
      inputToken,
      outputToken,
      inputLabel: 'INPUT',
      outputLabel: 'OUTPUT',
    }

    expect(jupiterSwapToken(selection, selection.inputMint)).toMatchObject({ decimals: 8, program: CLASSIC_TOKEN_PROGRAM })
    expect(jupiterSwapToken(selection, selection.outputMint)).toMatchObject({ decimals: 3, program: CLASSIC_TOKEN_PROGRAM })
    expect(describeJupiterPriceReview({
      ...selection, transactionBase64: '', requestId: 'fixture', lastValidBlockHeight: '1', expiresAt: Date.now() + 60_000,
      quotedOutput: 12_345n, minimumOutput: 12_283n, platformFeeBps: 0, feeMint: null, feeAccount: null,
      maxSignatureFee: 5_000n, maxPriorityFee: 0n,
    })).toMatchObject({
      inputDecimals: 8, outputDecimals: 3, inputLabel: 'INPUT', outputLabel: 'OUTPUT',
    })
  })

  it('continues to describe the original native SOL to USDC route', () => {
    expect(describeJupiterPriceReview({
      payer: new PublicKey(Uint8Array.from({ length: 32 }, (_, index) => index + 97)).toBase58(), inputMint: SOL_MINT,
      outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', inputAmount: 1_000_000_000n,
      slippageBps: 50, transactionBase64: '', requestId: 'fixture', lastValidBlockHeight: '1',
      expiresAt: Date.now() + 60_000, quotedOutput: 100_000_000n, minimumOutput: 99_500_000n,
      platformFeeBps: 0, feeMint: null, feeAccount: null, maxSignatureFee: 5_000n, maxPriorityFee: 0n,
    })).toMatchObject({ inputDecimals: 9, outputDecimals: 6, inputLabel: 'SOL', outputLabel: 'USDC' })
  })
})
