import { PublicKey } from '@solana/web3.js'
import { CLASSIC_TOKEN_PROGRAM } from './jupiterOrder.ts'

// Finalized Jupiter Anchor IDL at C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa.
const layouts = {
  bb64facc31c4af14: { v2: true, shared: false, authority: 0, source: 1, destination: 2, inputMint: 3, outputMint: 4, event: 8 },
  d19853937cfed8e9: { v2: true, shared: true, authority: 1, source: 2, destination: 5, inputMint: 6, outputMint: 7, event: 10 },
  e517cb977ae3ad2a: { v2: false, shared: false, authority: 1, source: 2, destination: 3, inputMint: null, outputMint: 5, event: 7 },
  c1209b3341d69c81: { v2: false, shared: true, authority: 2, source: 3, destination: 6, inputMint: 7, outputMint: 8, event: 11 },
} as const

export function jupiterExactInLayout(data: Uint8Array) {
  const discriminator = Array.from(data.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('')
  return layouts[discriminator as keyof typeof layouts]
}

export async function matchesJupiterRouteAccounts(
  layout: NonNullable<ReturnType<typeof jupiterExactInLayout>>, data: Uint8Array, key: (index: number) => string,
  writable: (index: number) => boolean, jupiter: string, inputProgram = CLASSIC_TOKEN_PROGRAM, outputProgram = CLASSIC_TOKEN_PROGRAM,
) {
  if (!layout.v2) return inputProgram === CLASSIC_TOKEN_PROGRAM && outputProgram === CLASSIC_TOKEN_PROGRAM &&
    key(0) === CLASSIC_TOKEN_PROGRAM && (layout.shared || [jupiter, key(layout.destination)].includes(key(4)))
  if (!layout.shared) return key(5) === inputProgram && key(6) === outputProgram && [jupiter, key(layout.destination)].includes(key(7))
  if (data.length < 9 || key(8) !== inputProgram || key(9) !== outputProgram || !writable(3) || !writable(4)) return false
  const [authority] = await PublicKey.findProgramAddress([new TextEncoder().encode('authority'), data.subarray(8, 9)], new PublicKey(jupiter))
  if (key(0) !== authority.toBase58()) return false
  const ata = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
  const custody = (mint: string, program: string) => PublicKey.findProgramAddress(
    [authority.toBytes(), new PublicKey(program).toBytes(), new PublicKey(mint).toBytes()], ata)
  const [source, destination] = await Promise.all([custody(key(layout.inputMint), inputProgram), custody(key(layout.outputMint), outputProgram)])
  return key(3) === source[0].toBase58() && key(4) === destination[0].toBase58()
}
