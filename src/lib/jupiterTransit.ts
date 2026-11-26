import { PublicKey } from '@solana/web3.js'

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
