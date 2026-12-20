type Peer = { publicKey: string; metadata: { name: string; url: string } }
type VerifyContext = { verified: { validation: 'UNKNOWN' | 'VALID' | 'INVALID'; origin: string; isScam?: boolean } }
export type WalletConnectLiveRequest = {
  topic: string; id: number; verifyContext?: VerifyContext;
  params: { chainId: string; request: { method: string; params: unknown; expiryTimestamp?: number } };
}
export type WalletConnectLiveSession = {
  expiry: number; peer: Peer;
  namespaces: Record<string, { methods: string[]; accounts: string[]; chains?: string[] }>;
}
type Proposal = { id: number; expiryTimestamp: number; proposer: Peer; requiredNamespaces: unknown; optionalNamespaces?: unknown }

function origin(value: string): string {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.origin : ''
  } catch { return '' }
}

/** UNKNOWN is absence of attestation, never proof that a peer URL is verified. */
export function reviewWalletConnectPeer(peer: Peer, context?: VerifyContext) {
  const claimedOrigin = origin(peer.metadata.url)
  const verified = context?.verified
  const reported = verified?.validation ?? 'UNKNOWN'
  const validation = reported === 'VALID' && (!claimedOrigin || origin(verified!.origin) !== claimedOrigin) ? 'INVALID' : reported
  const isScam = verified?.isScam === true
  const status = isScam ? 'WalletConnect flagged this website as a scam.'
    : validation === 'INVALID' ? 'The request origin does not match the app website.'
      : validation === 'VALID' ? 'Website origin verified by WalletConnect.'
        : 'WalletConnect could not verify this website origin.'
  return Object.freeze({
    publicKey: peer.publicKey, name: peer.metadata.name, url: peer.metadata.url,
    origin: claimedOrigin, validation, isScam, status,
    blocked: isScam || validation === 'INVALID',
  })
}

type PeerReview = ReturnType<typeof reviewWalletConnectPeer>
function assertPeerMatches(review: PeerReview, peer: Peer, context?: VerifyContext) {
  const current = reviewWalletConnectPeer(peer, context)
  if (review.blocked) throw new Error(review.status)
  if (current.blocked) throw new Error(current.status)
  if (current.publicKey !== review.publicKey || current.name !== review.name || current.url !== review.url) {
    throw new Error('The connected app identity changed. Review the current app before approving.')
  }
}

export function reviewWalletConnectRequestIdentity(request: WalletConnectLiveRequest, session: WalletConnectLiveSession, account: string) {
  return Object.freeze({
    topic: request.topic, id: request.id, chain: request.params.chainId,
    method: request.params.request.method, params: JSON.stringify(request.params.request.params), account,
    peer: reviewWalletConnectPeer(session.peer, request.verifyContext),
  })
}

export function assertWalletConnectRequestIdentity(
  review: ReturnType<typeof reviewWalletConnectRequestIdentity>,
  state: { session?: WalletConnectLiveSession; request?: WalletConnectLiveRequest },
  nowSeconds = Date.now() / 1000,
) {
  const { session, request } = state
  if (!session || !request || !Number.isFinite(session.expiry) || session.expiry <= nowSeconds) {
    throw new Error('This app request or connection has ended. Request it again before approving.')
  }
  const { method, params, expiryTimestamp } = request.params.request
  if (expiryTimestamp !== undefined && (!Number.isFinite(expiryTimestamp) || expiryTimestamp <= nowSeconds)) {
    throw new Error('This app signing request has expired.')
  }
  if (request.topic !== review.topic || request.id !== review.id || request.params.chainId !== review.chain ||
      method !== review.method || JSON.stringify(params) !== review.params) {
    throw new Error('The app signing request changed. Review the current request before approving.')
  }
  const namespace = session.namespaces[review.chain] ?? session.namespaces[review.chain.split(':')[0]]
  const expected = `${review.chain}:${review.account}`
  const matches = (account: string) => review.chain.startsWith('eip155:') ? account.toLowerCase() === expected.toLowerCase() : account === expected
  if (!namespace?.methods.includes(review.method) || !namespace.accounts.some(matches)) {
    throw new Error('This app is no longer approved for this account and signing method.')
  }
  assertPeerMatches(review.peer, session.peer, request.verifyContext)
}

export function reviewWalletConnectProposal(proposal: Proposal, context?: VerifyContext) {
  return Object.freeze({
    id: proposal.id, peer: reviewWalletConnectPeer(proposal.proposer, context),
    permissions: JSON.stringify([proposal.requiredNamespaces, proposal.optionalNamespaces]),
  })
}

export function assertWalletConnectProposalActive(
  review: ReturnType<typeof reviewWalletConnectProposal>, proposal: Proposal | undefined,
  context?: VerifyContext, nowSeconds = Date.now() / 1000,
) {
  if (!proposal || proposal.id !== review.id || !Number.isFinite(proposal.expiryTimestamp) || proposal.expiryTimestamp <= nowSeconds) {
    throw new Error('This app connection request has expired. Request it again before approving.')
  }
  if (JSON.stringify([proposal.requiredNamespaces, proposal.optionalNamespaces]) !== review.permissions) {
    throw new Error('The requested app permissions changed. Review the current connection request.')
  }
  assertPeerMatches(review.peer, proposal.proposer, context)
}
