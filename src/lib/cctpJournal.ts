import { assertCctpIntent, type CctpIntent } from './cctpStatus'
import type { BridgeSubmission } from './cctpDeskActions'

export type BridgeJournal = {
  version: 1
  revision: number
  intent: CctpIntent
  destinationPayer?: { id: string; address: string }
  phase: 'approval' | 'burn' | 'attestation' | 'receive' | 'delivered'
  sourceReference?: string
  sourceMessage?: string
  destinationReference?: string
  submission?: BridgeSubmission
  deliveredReceipt?: { reference: string; payer: string; nonce: string; receiveUnits: string }
}

const key = (accountScope: string) => `pdao-cctp-usdc-v1/${encodeURIComponent(accountScope)}`
type JournalStorage = Pick<Storage, 'setItem' | 'getItem' | 'removeItem'>

export function readBridgeJournal(scope: string, storage: JournalStorage = localStorage): BridgeJournal | null {
  const raw = storage.getItem(key(scope))
  if (raw === null) return null
  const row: BridgeJournal = JSON.parse(raw)
  if (row?.version !== 1 || !Number.isSafeInteger(row.revision) || row.revision <= 0 ||
      !['approval', 'burn', 'attestation', 'receive', 'delivered'].includes(row.phase)) throw new Error('Unable to read the saved bridge transfer.')
  assertCctpIntent(row.intent)
  if (row.submission && (!['approval', 'burn', 'receive'].includes(row.phase) || row.submission.network !==
      (row.phase === 'receive' ? row.intent.destinationNetwork : row.intent.sourceNetwork))) throw new Error('The saved transaction step is inconsistent.')
  if ((row.phase === 'attestation' || row.phase === 'receive' || row.phase === 'delivered') &&
      (!row.sourceReference || !/^0x[0-9a-f]{752}$/i.test(row.sourceMessage ?? ''))) throw new Error('The saved source receipt is incomplete.')
  if (row.phase === 'delivered' && !row.destinationReference) throw new Error('The saved destination receipt is incomplete.')
  return row
}

// Called within the origin-wide lock. Check revision again after every wallet / RPC handoff.
export function writeBridgeJournal(scope: string, expected: number, next: Omit<BridgeJournal, 'revision'> | null, storage: JournalStorage = localStorage) {
  if ((readBridgeJournal(scope, storage)?.revision ?? 0) !== expected) throw new Error('This bridge transfer changed in another tab. Reopen its saved status.')
  if (!next) {
    storage.removeItem(key(scope))
    return null
  }
  assertCctpIntent(next.intent)
  const updated = { ...next, revision: expected + 1 }
  storage.setItem(key(scope), JSON.stringify(updated))
  return updated
}

export async function lockBridge<T>(scope: string, operate: () => Promise<T>) {
  if (!navigator.locks) throw new Error('This browser cannot lock the transfer across wallet tabs. Open the wallet in a secure browser.')
  return navigator.locks.request(key(scope), { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Another tab is handling this bridge transfer.')
    return operate()
  })
}
