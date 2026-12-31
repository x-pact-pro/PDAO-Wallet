import { describe, expect, it } from 'vitest'
import {
  assertWalletConnectProposalActive, assertWalletConnectRequestIdentity, reviewWalletConnectPeer,
  reviewWalletConnectProposal, reviewWalletConnectRequestIdentity,
} from './walletConnectRequestIdentity'
import type { WalletConnectLiveRequest, WalletConnectLiveSession } from './walletConnectRequestIdentity'

const account = '0x000000000000000000000000000000000000beef'
const peer = { publicKey: 'test-peer', metadata: { name: 'Example app', url: 'https://app.example/connect' } }
const valid = { verified: { validation: 'VALID' as const, origin: 'https://app.example' } }
function state() {
  const session: WalletConnectLiveSession = { expiry: 200, peer: structuredClone(peer), namespaces: { eip155: { methods: ['personal_sign'], accounts: [`eip155:1:${account}`] } } }
  const request: WalletConnectLiveRequest = { topic: 'topic', id: 1, verifyContext: structuredClone(valid), params: { chainId: 'eip155:1', request: { method: 'personal_sign', params: ['0x0102', account], expiryTimestamp: 150 } } }
  return { session, request }
}
describe('WalletConnect peer verification', () => {
  it('distinguishes verified origins from absent verification, including link mode', () => {
    expect(reviewWalletConnectPeer(peer, valid)).toMatchObject({ validation: 'VALID', blocked: false, origin: 'https://app.example' })
    expect(reviewWalletConnectPeer(peer)).toMatchObject({ validation: 'UNKNOWN', blocked: false })
    expect(reviewWalletConnectPeer(peer, { verified: { validation: 'UNKNOWN', origin: '' } })).toMatchObject({ validation: 'UNKNOWN', blocked: false })
  })
  it('rejects a provider-reported mismatch or scam and contradictory VALID origin', () => {
    expect(reviewWalletConnectPeer(peer, { verified: { validation: 'INVALID', origin: 'https://other.example' } }).blocked).toBe(true)
    expect(reviewWalletConnectPeer(peer, { verified: { ...valid.verified, isScam: true } }).blocked).toBe(true)
    expect(reviewWalletConnectPeer(peer, { verified: { validation: 'VALID', origin: 'https://app.example.evil.test' } }).blocked).toBe(true)
    expect(reviewWalletConnectPeer({ ...peer, metadata: { ...peer.metadata, url: 'https://user@app.example' } }, valid).blocked).toBe(true)
  })
})

describe('WalletConnect signing request identity', () => {
  it('accepts the exact live reviewed request, including UNKNOWN verification', () => {
    const live = state()
    const review = reviewWalletConnectRequestIdentity(live.request, live.session, account)
    expect(() => assertWalletConnectRequestIdentity(review, live, 100)).not.toThrow()
    delete live.request.verifyContext
    expect(() => assertWalletConnectRequestIdentity(reviewWalletConnectRequestIdentity(live.request, live.session, account), live, 100)).not.toThrow()
  })
  it.each([
    ['expired session', (live: ReturnType<typeof state>) => { live.session.expiry = 100 }],
    ['expired request', (live: ReturnType<typeof state>) => { live.request.params.request.expiryTimestamp = 100 }],
    ['different topic', (live: ReturnType<typeof state>) => { live.request.topic = 'other' }],
    ['different ID', (live: ReturnType<typeof state>) => { live.request.id = 2 }],
    ['different chain', (live: ReturnType<typeof state>) => { live.request.params.chainId = 'eip155:8453' }],
    ['different method', (live: ReturnType<typeof state>) => { live.request.params.request.method = 'eth_signTypedData_v4' }],
    ['different message', (live: ReturnType<typeof state>) => { (live.request.params.request.params as string[])[0] = '0x0304' }],
    ['revoked method', (live: ReturnType<typeof state>) => { live.session.namespaces.eip155.methods = [] }],
    ['revoked account', (live: ReturnType<typeof state>) => { live.session.namespaces.eip155.accounts = [] }],
    ['different peer', (live: ReturnType<typeof state>) => { live.session.peer.publicKey = 'other' }],
    ['different website', (live: ReturnType<typeof state>) => { live.session.peer.metadata.url = 'https://other.example' }],
    ['different name', (live: ReturnType<typeof state>) => { live.session.peer.metadata.name = 'Other app' }],
    ['mismatched origin', (live: ReturnType<typeof state>) => { live.request.verifyContext = { verified: { validation: 'INVALID', origin: 'https://other.example' } } }],
    ['provider scam flag', (live: ReturnType<typeof state>) => { live.request.verifyContext!.verified.isScam = true }],
  ])('rejects %s without allowing a signature', (_name, change) => {
    const live = state()
    const review = reviewWalletConnectRequestIdentity(live.request, live.session, account)
    change(live)
    expect(() => assertWalletConnectRequestIdentity(review, live, 100)).toThrow()
  })
  it('requires the exact Solana account case and supports chain-specific namespaces', () => {
    const live = state()
    const solanaAccount = 'AbC123'
    live.request.params.chainId = 'solana:mainnet'
    live.request.params.request = { method: 'solana_signMessage', params: { pubkey: solanaAccount, message: '3MN' } }
    live.session.namespaces = { 'solana:mainnet': { methods: ['solana_signMessage'], accounts: [`solana:mainnet:${solanaAccount}`] } }
    const review = reviewWalletConnectRequestIdentity(live.request, live.session, solanaAccount)
    expect(() => assertWalletConnectRequestIdentity(review, live, 100)).not.toThrow()
    live.session.namespaces['solana:mainnet'].accounts = ['solana:mainnet:abc123']
    expect(() => assertWalletConnectRequestIdentity(review, live, 100)).toThrow()
  })
  it('rejects removed sessions and requests', () => {
    const live = state()
    const review = reviewWalletConnectRequestIdentity(live.request, live.session, account)
    expect(() => assertWalletConnectRequestIdentity(review, { request: live.request }, 100)).toThrow()
    expect(() => assertWalletConnectRequestIdentity(review, { session: live.session }, 100)).toThrow()
  })
})

describe('WalletConnect connection proposal', () => {
  const proposal = { id: 1, expiryTimestamp: 200, proposer: peer, requiredNamespaces: { eip155: { methods: ['personal_sign'] } }, optionalNamespaces: {} }
  const review = reviewWalletConnectProposal(proposal, valid)
  it('requires an unexpired unchanged proposal still in the SDK store', () => {
    expect(() => assertWalletConnectProposalActive(review, proposal, valid, 100)).not.toThrow()
    expect(() => assertWalletConnectProposalActive(review, undefined, valid, 100)).toThrow()
    expect(() => assertWalletConnectProposalActive(review, proposal, valid, 200)).toThrow()
    expect(() => assertWalletConnectProposalActive(review, { ...proposal, optionalNamespaces: { solana: {} } }, valid, 100)).toThrow('permissions changed')
  })
})
