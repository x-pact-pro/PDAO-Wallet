import { address, createSolanaRpc } from '@solana/kit'
import { PublicKey } from '@solana/web3.js'
import { useEffect, useMemo, useState } from 'react'
import { CLASSIC_TOKEN_PROGRAM, MAX_JUPITER_PRIORITY_LAMPORTS, SOL_MINT, USDC_MINT } from './lib/jupiterOrder'
import { decodeSwapMint, TOKEN_2022_PROGRAM } from './lib/swapMint'
import { solanaMainnetRpcUrl } from './lib/solanaMainnet'
import type { JupiterTradeRpc } from './lib/jupiterTradeRpc'

type SwapBalance = { balance: string | null; max: string | null; loading: boolean; reserve: string | null }
type ReviewedCosts = Readonly<{ payer: string; mint: string; maxNetworkFee: bigint; maxAccountRent: bigint }>
type Balance = { units: bigint; sol: bigint; decimals: number; spendable: boolean }
type Selection = NonNullable<ReturnType<typeof select>>

const EMPTY: SwapBalance = { balance: null, max: null, loading: false, reserve: null }
const MAX_U64 = (1n << 64n) - 1n
const TOKEN_PROGRAM = new PublicKey(CLASSIC_TOKEN_PROGRAM)
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const COMMITMENT = { commitment: 'confirmed' } as const
type BalanceRpc = JupiterTradeRpc['balances']
const publicBalanceRpc = createSolanaRpc(solanaMainnetRpcUrl)

function select(payer: string, mint: string) {
  try { return { payer: address(payer), mint: address(mint) } } catch { return null }
}

function u64(value: unknown): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_U64) throw new Error('Invalid Solana amount.')
  return value
}

function amount(units: bigint, decimals: number) {
  if (!decimals) return units.toString()
  const digits = units.toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, -decimals)
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole
}

function accountBytes(account: { executable: boolean; data: readonly [string, string] }) {
  if (account.executable || account.data[1] !== 'base64') throw new Error('Invalid token account data.')
  return Uint8Array.from(atob(account.data[0]), byte => byte.charCodeAt(0))
}

async function readBalance({ payer, mint }: Selection, abortSignal: AbortSignal, rpc: BalanceRpc): Promise<Balance> {
  if (mint === SOL_MINT) {
    const { value } = await rpc.getBalance(payer, COMMITMENT).send({ abortSignal })
    const sol = u64(value)
    return { units: sol, sol, decimals: 9, spendable: true }
  }

  const owner = new PublicKey(payer)
  const token = new PublicKey(mint)
  const programs = mint === USDC_MINT ? [TOKEN_PROGRAM] : [TOKEN_PROGRAM, new PublicKey(TOKEN_2022_PROGRAM)]
  const atas = await Promise.all(programs.map(async program => {
    const [ata] = await PublicKey.findProgramAddress([owner.toBytes(), program.toBytes(), token.toBytes()], ASSOCIATED_TOKEN_PROGRAM)
    return address(ata.toBase58())
  }))
  abortSignal.throwIfAborted()
  const { value } = await rpc.getMultipleAccounts([payer, mint, ...atas], {
    ...COMMITMENT, encoding: 'base64',
  }).send({ abortSignal })
  const [payerAccount, mintAccount] = value
  if (value.length !== 2 + atas.length || !mintAccount) throw new Error('Missing token mint.')
  const { program, decimals } = decodeSwapMint(token, mintAccount.owner, accountBytes(mintAccount))
  const programIndex = programs.findIndex(key => key.toBase58() === program)
  if (programIndex < 0) throw new Error('Unexpected mint owner.')
  const tokenAccount = value[2 + programIndex]
  const sol = payerAccount === null ? 0n : u64(payerAccount.lamports)
  if (tokenAccount === null) return { units: 0n, sol, decimals, spendable: false }

  if (tokenAccount.owner !== program) throw new Error('Unexpected associated account program.')
  const data = accountBytes(tokenAccount)
  // The Token-2022 ATA program initializes exactly one zero-length ImmutableOwner extension.
  if (program === TOKEN_2022_PROGRAM ? data.length !== 170 || data[165] !== 2 || data[166] !== 7 ||
      data[167] !== 0 || data[168] !== 0 || data[169] !== 0 : data.length !== 165) throw new Error('Unsupported associated token account.')
  const state = data[108]
  if (!new PublicKey(data.subarray(0, 32)).equals(token) || !new PublicKey(data.subarray(32, 64)).equals(owner) ||
      (state !== 1 && state !== 2)) throw new Error('Invalid associated token account.')
  return { units: new DataView(data.buffer).getBigUint64(64, true), sol, decimals, spendable: state === 1 }
}

async function readReserve(mint: string, abortSignal: AbortSignal, rpc: BalanceRpc, jupiterCounterMint?: string): Promise<bigint> {
  const rent = async (size: bigint) => u64(await rpc.getMinimumBalanceForRentExemption(size, COMMITMENT).send({ abortSignal }))
  const [classicAta, volume, curve, vault, token2022Ata] = await Promise.all([
    rent(165n), rent(137n), rent(166n), rent(0n), mint === SOL_MINT ? rent(170n) : 0n,
  ])
  const buyAta = classicAta > token2022Ata ? classicAta : token2022Ata
  // Wrapping SOL uses a classic ATA, while the selected token can require ImmutableOwner.
  const routed = jupiterCounterMint && jupiterCounterMint !== USDC_MINT
  const jupiterRent = routed
    ? classicAta * 3n + volume + (mint === SOL_MINT ? buyAta : 0n)
    : classicAta + buyAta
  const jupiter = 5_000n + BigInt(MAX_JUPITER_PRIORITY_LAMPORTS) + jupiterRent
  // Pump uses one signature and caps aggregate rent.
  const pumpRent = volume + curve + vault + (mint === SOL_MINT ? buyAta : 0n)
  const pump = 5_000n + (pumpRent > 10_000_000n ? 10_000_000n : pumpRent)
  return u64(jupiter > pump ? jupiter : pump)
}

/** Balances and Max use input-token units. Reserve is always expressed in SOL.
 * Supply reviewed costs only while their exact wire is current. */
export function useSwapBalance(payer: string, mint: string, reviewedCosts?: ReviewedCosts, refreshKey = 0, jupiterCounterMint?: string, tradeRpc?: JupiterTradeRpc): SwapBalance {
  const rpc = tradeRpc?.balances ?? publicBalanceRpc
  const selection = useMemo(() => select(payer, mint), [payer, mint, refreshKey, jupiterCounterMint, rpc])
  const [observation, setObservation] = useState<{ selection: Selection; balance: Balance | null }>()
  const [estimate, setEstimate] = useState<{ selection: Selection; reserve: bigint | null }>()
  const currentCosts = reviewedCosts?.payer === payer && reviewedCosts.mint === mint ? reviewedCosts : undefined
  const needsEstimate = currentCosts === undefined

  useEffect(() => {
    if (!selection) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
    void readBalance(selection, signal, rpc).catch(() => null).then(balance => {
      if (!controller.signal.aborted) setObservation({ selection, balance })
    })
    return () => controller.abort()
  }, [selection, rpc])

  useEffect(() => {
    if (!selection || !needsEstimate) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
    void readReserve(selection.mint, signal, rpc, jupiterCounterMint).catch(() => null).then(reserve => {
      if (!controller.signal.aborted) setEstimate({ selection, reserve })
    })
    return () => controller.abort()
  }, [selection, needsEstimate, jupiterCounterMint, rpc])

  if (!selection) return EMPTY
  const balance = observation?.selection === selection ? observation.balance : null
  const estimatedReserve = estimate?.selection === selection ? estimate.reserve : null
  let reserve = estimatedReserve
  if (currentCosts) {
    try { reserve = u64(u64(currentCosts.maxNetworkFee) + u64(currentCosts.maxAccountRent)) } catch { reserve = null }
  }
  const max = balance && reserve !== null
    ? !balance.spendable || balance.sol < reserve ? 0n : mint === SOL_MINT ? balance.sol - reserve : balance.units
    : null
  return {
    balance: balance ? amount(balance.units, balance.decimals) : null,
    max: max !== null && balance ? amount(max, balance.decimals) : null,
    loading: observation?.selection !== selection || (needsEstimate && estimate?.selection !== selection),
    reserve: reserve === null ? null : amount(reserve, 9),
  }
}
