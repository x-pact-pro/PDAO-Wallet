import type { WalletKitTypes } from '@reown/walletkit'

export type PendingWalletConnectApproval =
  | { kind: 'proposal'; value: WalletKitTypes.SessionProposal }
  | { kind: 'request'; value: WalletKitTypes.SessionRequest }

export function walletConnectApprovalKey(item: PendingWalletConnectApproval) {
  return item.kind === 'proposal'
    ? `proposal:${item.value.id}`
    : `request:${item.value.topic}:${item.value.id}`
}

/** Resolve only the item whose approval completed; expiry or queue updates may change the head. */
export function resolveWalletConnectApproval<T extends PendingWalletConnectApproval>(
  queue: readonly T[],
  item: T,
): T[] {
  const key = walletConnectApprovalKey(item)
  return queue.filter(current => walletConnectApprovalKey(current) !== key)
}
