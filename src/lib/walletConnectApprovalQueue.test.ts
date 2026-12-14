import { describe, expect, it } from 'vitest'
import { resolveWalletConnectApproval, walletConnectApprovalKey, type PendingWalletConnectApproval } from './walletConnectApprovalQueue'

const request = (topic: string, id: number) => ({ kind: 'request', value: { topic, id } }) as PendingWalletConnectApproval
const proposal = (id: number) => ({ kind: 'proposal', value: { id } }) as PendingWalletConnectApproval

describe('WalletConnect approval queue identity', () => {
  it('removes the completed request by topic and id after the queue head changes', () => {
    const expired = request('topic-a', 41)
    const current = proposal(42)
    const next = request('topic-b', 43)

    expect(resolveWalletConnectApproval([current, next], expired)).toEqual([current, next])
    expect(resolveWalletConnectApproval([expired, current, next], expired)).toEqual([current, next])
  })

  it('keeps same-id requests from distinct sessions separate', () => {
    const first = request('topic-a', 7)
    const second = request('topic-b', 7)

    expect(walletConnectApprovalKey(first)).not.toBe(walletConnectApprovalKey(second))
    expect(resolveWalletConnectApproval([first, second], first)).toEqual([second])
  })
})
