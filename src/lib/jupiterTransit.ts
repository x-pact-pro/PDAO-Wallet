import { PublicKey } from '@solana/web3.js'
import type { AccountInfo, Connection } from '@solana/web3.js'
import bs58 from 'bs58'

export const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'
export const PUMP_AMM_DEX_LABEL = 'Pump.fun Amm'
export const PUMP_VOLUME_SIZE = 137
export class UnsupportedJupiterRouteShape extends Error {}

export function pumpAmmInRoutePlan(order: unknown): boolean | undefined {
  if (!order || typeof order !== 'object' || !('router' in order) || order.router !== 'metis' ||
      !('routePlan' in order) || !Array.isArray(order.routePlan) || !order.routePlan.length) return undefined
  const labels = order.routePlan.map(step => step?.swapInfo?.label)
  if (!labels.every(label => typeof label === 'string' && label.trim())) return undefined
  return labels.includes(PUMP_AMM_DEX_LABEL)
}
// Pump AMM Anchor IDL close_user_volume_accumulator, f945a4da9667548a in base58.
export const CLOSE_PUMP_VOLUME = 'ihFZiQrP7CM'
export function matchesPumpVolumeClose(accounts: string[], payer: string, volume: string | null) {
  return volume !== null && accounts.length === 4 && accounts[0] === payer && accounts[1] === volume &&
    accounts[2] === 'GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR' && accounts[3] === PUMP_AMM
}

// Only an entirely unused accumulator may be retired without reviewing rewards.
// Pump's IDL: UserVolumeAccumulator = discriminator, user, reward/cashback state.
// Reject unknown size or nonzero reserved bytes as well as pending/claimed state.
export function emptyPumpVolumeRefund(account: AccountInfo<Uint8Array> | null, payer: string, before: bigint, after: bigint) {
  const discriminator = [86, 255, 112, 14, 102, 53, 154, 250]
  if (!account || account.executable || account.owner.toBase58() !== PUMP_AMM ||
      account.data.length !== PUMP_VOLUME_SIZE || discriminator.some((byte, i) => account.data[i] !== byte) ||
      new PublicKey(account.data.subarray(8, 40)).toBase58() !== payer || account.data.subarray(40).some(Boolean) ||
      typeof before !== 'bigint' || before <= 0n || before > 0xffffffffffffffffn || account.lamports !== before || after !== 0n)
    throw new UnsupportedJupiterRouteShape('This route cannot safely retire the existing Pump AMM volume account.')
  return before
}

// Anchor emit_cpi prefix + CloseUserVolumeAccumulatorEvent discriminator.
// The event binds the close-time user and zero unclaimed/claimed/volume/update
// counters from this simulation, independently of the earlier account read.
export function emptyPumpVolumeCloseEvent(data: string, payer: string) {
  try {
    const bytes = bs58.decode(data)
    const prefix = [228, 69, 165, 46, 81, 203, 154, 29, 146, 159, 189, 172, 146, 88, 56, 244]
    return bytes.length === 88 && prefix.every((byte, i) => bytes[i] === byte) &&
      new PublicKey(bytes.subarray(16, 48)).toBase58() === payer && !bytes.subarray(56).some(Boolean)
  } catch { return false }
}

// Pump AMM cashback is held in token accounts owned by the accumulator, not
// necessarily in the accumulator's data. Check both token programs, all mints.
export async function assertEmptyPumpVolumeTokenBalances(connection: Pick<Connection, 'getTokenAccountsByOwner'>, volume: string) {
  const owner = new PublicKey(volume)
  for (const program of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
    const result = await connection.getTokenAccountsByOwner(owner, { programId: new PublicKey(program) }, 'confirmed')
    if (!Array.isArray(result.value) || result.value.length > 64)
      throw new UnsupportedJupiterRouteShape('Pump AMM cashback balances could not be reviewed.')
    for (const { account } of result.value) {
      const data = account.data
      // Unknown extensions, frozen accounts and nonzero rewards require a separate review.
      if (account.executable || account.owner.toBase58() !== program || data.length !== 165 ||
          !new PublicKey(data.subarray(32, 64)).equals(owner) || data[108] !== 1 || data.subarray(64, 72).some(Boolean))
        throw new UnsupportedJupiterRouteShape('Pump AMM cashback balances must be reviewed before retiring this account.')
    }
  }
}

export async function pumpVolumeAccount(payer: PublicKey) {
  const [volume] = await PublicKey.findProgramAddress(
    [new TextEncoder().encode('user_volume_accumulator'), payer.toBytes()], new PublicKey(PUMP_AMM))
  return volume.toBase58()
}

export type TransitAccount = { mint: string; decimals: number; credit: bigint; used: boolean }

// Only swap proceeds can leave a transit ATA. An existing balance cannot
// fund even a temporary debit. The caller separately verifies the final balance.
export function observeTransit(
  transit: Map<string, TransitAccount>, wallet: Set<string>, payer: string, leg: {
    source: string; destination: string; authority: string; mint: string | null; decimals: number | null; amount: bigint
  },
) {
  const debit = transit.get(leg.source), credit = transit.get(leg.destination)
  const account = debit ?? credit
  if (!account) return false
  if ((debit && credit) || (leg.mint !== null && (leg.mint !== account.mint || leg.decimals !== account.decimals)) ||
      (debit ? leg.authority !== payer || wallet.has(leg.destination) || leg.amount > account.credit :
        wallet.has(leg.source) || wallet.has(leg.authority)))
    throw new Error('The Jupiter intermediate transfer exceeds route proceeds or uses a different wallet or mint.')
  account.credit += debit ? -leg.amount : leg.amount
  account.used = true
  return true
}
