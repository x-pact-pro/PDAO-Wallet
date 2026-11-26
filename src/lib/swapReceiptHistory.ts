import { readJupiterReceipt, type JupiterChainState, type JupiterReceipt } from './jupiterOrder'

export const pumpReceiptKey = 'pdao-pump-curve-receipt-v1'
type Store = Pick<Storage, 'getItem' | 'setItem'>

export function readSwapArchive(store: Pick<Storage, 'getItem'>, key: string): JupiterReceipt[] {
  const raw = store.getItem(`${key}-unresolved`)
  if (raw === null) return []
  let rows: unknown
  try { rows = JSON.parse(raw) } catch { throw new Error('The saved swap history is unreadable.') }
  if (!Array.isArray(rows)) throw new Error('The saved swap history is unreadable.')
  return rows.map(row => {
    const receipt = readJupiterReceipt({ getItem: () => JSON.stringify(row) })
    if (!receipt) throw new Error('The saved swap history contains an unreadable receipt.')
    return receipt
  })
}

// Called under the venue's execution lock, before a new wallet signature.
export async function checkPriorSwap(store: Store, key: string, previous: JupiterReceipt | null,
  messageHash: string, blockhash: JupiterReceipt['blockhash'], acknowledgedSignature: string | undefined, status: (receipt: JupiterReceipt) => Promise<JupiterChainState>,
  onReceipt: (receipt: JupiterReceipt) => void) {
  const history = readSwapArchive(store, key)
  // Older receipts have no message digest. A fresh blockhash distinguishes the new order before prompting.
  const sameMessage = (receipt: JupiterReceipt) => receipt.messageHash ? receipt.messageHash === messageHash : receipt.blockhash === blockhash
  if (history.some(receipt => receipt.blockhash === blockhash || sameMessage(receipt)))
    throw new Error('This transaction uses an archived message or blockhash. Check its original signature and request a fresh quote.')
  if (acknowledgedSignature !== undefined && acknowledgedSignature !== previous?.signature) {
    if (previous) onReceipt(previous)
    throw new Error('The previous swap receipt changed. Check its original signature before continuing.')
  }
  if (!previous) return
  if (sameMessage(previous)) {
    onReceipt(previous)
    throw new Error('This transaction was already recorded. Check its Solana status and request a fresh quote.')
  }
  const outcome = await status(previous)
  const resolved = outcome === 'finalized' || outcome === 'failed'
  const acknowledged = acknowledgedSignature === previous.signature
  if (resolved && !acknowledged) return
  if (!resolved && (outcome !== 'expired' || !acknowledged)) {
    onReceipt(previous)
    throw new Error('A previous swap is awaiting a Solana chain check.')
  }
  if (previous.blockhash === blockhash) throw new Error('Request a fresh quote with a new blockhash before starting a separate swap.')
  if (!history.some(r => r.signature === previous.signature)) {
    const raw = JSON.stringify([...history, previous])
    const archiveKey = `${key}-unresolved`
    store.setItem(archiveKey, raw)
    if (store.getItem(archiveKey) !== raw) throw new Error('Could not preserve the original swap receipt.')
  }
}

export function assertNewSwapSignature(store: Store, key: string, signature: string, previous: JupiterReceipt | null) {
  if (signature === previous?.signature || readSwapArchive(store, key).some(r => r.signature === signature))
    throw new Error('This transaction was already recorded. Check its Solana status.')
}
