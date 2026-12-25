import { PublicKey, TransactionInstruction } from '@solana/web3.js'
import { CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from './swapMint.ts'
import { PDAO_JUPITER_STANDARD_FEE_BPS, pdaoJupiterSpotFeeBpsAt } from './pdaoSwapFeePolicy.ts'

const SOL_MINT = 'So11111111111111111111111111111111111111112'

/** The normal fee resumes automatically when the Christmas offer expires. */
export const PDAO_JUPITER_FEE_BPS = PDAO_JUPITER_STANDARD_FEE_BPS
export { pdaoJupiterSpotFeeBpsAt }
export const PDAO_SOLANA_TREASURY = '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL'

export const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
export const SYSTEM_PROGRAM = '11111111111111111111111111111111'

export async function pdaoJupiterFeeAccount(mint: string, tokenProgram: string) {
  if (!PublicKey.isOnCurve(new PublicKey(PDAO_SOLANA_TREASURY).toBytes()) ||
      ![CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(tokenProgram) ||
      (mint === SOL_MINT && tokenProgram !== CLASSIC_TOKEN_PROGRAM))
    throw new Error('The PDAO swap-fee account configuration is invalid.')
  const [address] = await PublicKey.findProgramAddress([
    new PublicKey(PDAO_SOLANA_TREASURY).toBytes(), new PublicKey(tokenProgram).toBytes(), new PublicKey(mint).toBytes(),
  ], new PublicKey(ASSOCIATED_TOKEN_PROGRAM))
  return Object.freeze({ address: address.toBase58(), mint, owner: PDAO_SOLANA_TREASURY, tokenProgram })
}

/** Create the treasury ATA idempotently; the selected wallet pays rent only if it is new. */
export function createPdaoJupiterFeeAccountInstruction(payer: string, fee: Awaited<ReturnType<typeof pdaoJupiterFeeAccount>>) {
  return new TransactionInstruction({
    programId: new PublicKey(ASSOCIATED_TOKEN_PROGRAM),
    keys: [
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(fee.address), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(fee.owner), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(fee.mint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(SYSTEM_PROGRAM), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(fee.tokenProgram), isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1),
  })
}
