import { verifyAsync } from '@noble/ed25519'
import { address, createSolanaRpc, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, getSignatureFromTransaction, signature } from '@solana/kit'
import { addressBytes } from '@heliuslabs/spr/internal'
import { humanRpcUrl, requireState, sha, type HumanRpc } from './sprHumanState'

export type HumanSprAction = 'default-ring-private-sol-transfer' | 'default-ring-private-sol-self-withdrawal'
export type HumanSprSubmission = Readonly<{
  state: 'outcome-unknown' | 'submitted' | 'finalized' | 'failed'; action: HumanSprAction
  owner: string; recipient: string; signature: string; simulatedSlot: string; messageSha256: string
  recipientCommitment: string | null; terminalSlot?: string
}>
export type HumanSprRecovery = Readonly<{ receipt: HumanSprSubmission; outerStatus: 'unobserved' | 'processed' | 'confirmed' | 'finalized' | 'failed'; slot?: string }>
const journalKey = (owner: string) => 'pdao.spr.human-spend.v1.' + address(owner)
const decimal = (s: unknown) => typeof s === 'string' && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= 0xffffffffffffffffn
const terminal = (r: HumanSprSubmission) => r.state === 'failed' || r.state === 'finalized'

/** Local read only. The journal contains public identifiers, no note plaintext or reusable transaction. */
export function readHumanSprSubmission(owner: string): HumanSprSubmission | null {
  const raw = localStorage.getItem(journalKey(owner))
  if (raw === null) return null
  const r: HumanSprSubmission = JSON.parse(raw)
  requireState(r && r.owner === owner && r.recipient === address(r.recipient) && signature(r.signature) === r.signature &&
    typeof r.messageSha256 === 'string' && /^[a-f0-9]{64}$/.test(r.messageSha256) && decimal(r.simulatedSlot) &&
    ['outcome-unknown','submitted','finalized','failed'].includes(r.state) && (terminal(r) ? decimal(r.terminalSlot) && BigInt(r.terminalSlot!) >= BigInt(r.simulatedSlot) : r.terminalSlot === undefined) &&
    (r.action === 'default-ring-private-sol-self-withdrawal' ? r.owner === r.recipient && r.recipientCommitment === null :
      r.action === 'default-ring-private-sol-transfer' && r.recipient !== owner && typeof r.recipientCommitment === 'string' && address(r.recipientCommitment) === r.recipientCommitment), 'Invalid saved private spend reference.')
  return Object.freeze(r)
}
export function assertNoPendingHumanSubmission(owner: string) {
  const r = readHumanSprSubmission(owner)
  requireState(!r || terminal(r), 'An earlier private spend still needs its original signature checked.')
}
function save(r: HumanSprSubmission) {
  const key = journalKey(r.owner), json = JSON.stringify(r)
  localStorage.setItem(key,json)
  requireState(localStorage.getItem(key) === json, 'The original private spend reference could not be saved.')
}
function locked<T>(owner: string, run: () => Promise<T>) {
  requireState(globalThis.navigator?.locks, 'Private spend coordination is unavailable on this device.')
  return navigator.locks.request(journalKey(owner), {mode:'exclusive',ifAvailable:true}, async lock => {
    requireState(lock,'Another tab is handling this private spend.'); return run()
  })
}
/** Invoked by the reviewed handle. The persisted reference precedes the single send attempt. */
export function journalHumanBroadcast(receipt: HumanSprSubmission, check: () => Promise<void>, send: () => Promise<string>): Promise<HumanSprSubmission> {
  return locked(receipt.owner, async () => {
    assertNoPendingHumanSubmission(receipt.owner)
    const previous = readHumanSprSubmission(receipt.owner)
    requireState(previous?.signature !== receipt.signature, 'The original signature was already handled.')
    await check()
    save(receipt)
    try {
      if (await send() === receipt.signature) {
        const acknowledged = Object.freeze({...receipt,state:'submitted' as const}); save(acknowledged); return acknowledged
      }
    } catch { /* The node might have accepted this exact signature. The journal remains recoverable. */ }
    return receipt
  })
}
export async function recoverHumanSprSubmission(owner: string, signal: AbortSignal, rpc: HumanRpc = createSolanaRpc(humanRpcUrl)): Promise<HumanSprRecovery | null> {
  if (!readHumanSprSubmission(owner)) return null
  return locked(owner, async () => {
    const receipt = readHumanSprSubmission(owner)
    if (!receipt) return null
    const opts = {abortSignal:signal}, original = signature(receipt.signature)
    requireState(await rpc.getGenesisHash().send(opts) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d','Unexpected status network.')
    const response = await rpc.getSignatureStatuses([original],{searchTransactionHistory:true}).send(opts)
    requireState(response.context.slot >= BigInt(receipt.simulatedSlot) && response.value.length === 1,'Stale signature status.')
    const row = response.value[0]
    if (row === null) {
      requireState(!terminal(receipt),'Finalized signature history unavailable.')
      return {receipt,outerStatus:'unobserved' as const}
    }
    requireState(row.slot >= BigInt(receipt.simulatedSlot) && row.slot <= response.context.slot && row.err !== undefined &&
      (row.confirmationStatus === 'processed' || row.confirmationStatus === 'confirmed' || row.confirmationStatus === 'finalized'),'Invalid signature status.')
    const slot = String(row.slot)
    if (row.confirmationStatus !== 'finalized') {
      requireState(!terminal(receipt),'Signature has lost finality.')
      return {receipt,outerStatus:row.confirmationStatus,slot}
    }
    const result = await rpc.getTransaction(original,{commitment:'finalized',encoding:'base64',maxSupportedTransactionVersion:1}).send(opts)
    requireState(result?.slot === row.slot && result.version === 1 && result.transaction[1] === 'base64' && result.transaction[0].length <= 5500 &&
      result.meta && result.meta.err !== undefined && (result.meta.err === null) === (row.err === null),'Finalized transaction details unavailable.')
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(result.transaction[0])), msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
    const sig = tx.signatures[address(owner)]
    requireState(msg.version === 1 && msg.staticAccounts[0] === owner && Object.keys(tx.signatures).length === 1 && sig &&
      getSignatureFromTransaction(tx) === original && await sha(new Uint8Array(tx.messageBytes)) === receipt.messageSha256 &&
      await verifyAsync(new Uint8Array(sig),new Uint8Array(tx.messageBytes),addressBytes(address(owner))), 'Finalized wire differs from original signed private spend.')
    signal.throwIfAborted()
    const state = row.err === null ? 'finalized' as const : 'failed' as const
    if (terminal(receipt)) requireState(receipt.state === state && receipt.terminalSlot === slot,'Saved receipt differs from finalized history.')
    const settled = Object.freeze({...receipt,state,terminalSlot:slot}); save(settled)
    return {receipt:settled,outerStatus:state,slot}
  })
}
