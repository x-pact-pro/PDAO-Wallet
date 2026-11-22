import { createHash } from 'node:crypto'
import { ed25519 } from '@noble/curves/ed25519'
import { SolanaSignMessage } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import { expect, it, vi } from 'vitest'
import type { ConnectedExternalWallet } from './externalWallets'
import {
  approveDelegation, buildDelegationMandate, createDelegatedTradingClient, delegationScope, publicTradeSigningBytes,
  readDelegationApprovals, saveDelegationApproval, signDelegationRevocation, strategyFromSavedPolicy,
  type ApprovedDelegation, type DelegationDraft,
  type PublicTradeMandate,
} from './delegatedTrading'
import { sprSigningBytes } from './spr-bot-wire.mjs'

const route = 'https://agents.privatedao.org/api/bot-trades'
const key = (n: number) => new Uint8Array(32).fill(n)
const ownerKey = key(23), agentKey = key(24), sourceKey = key(25)
const address = (privateKey: Uint8Array) => bs58.encode(ed25519.getPublicKey(privateKey))
const draft: DelegationDraft = {
  owner: address(ownerKey), agent: address(agentKey), sourceAccount: address(sourceKey), direction: 'sol', strategy: 'momentum',
  maxOrderUnits: '1000', maxDailyUnits: '4000', maxTotalUnits: '8000',
  maxOrderFee: '100', maxDailyFee: '400', maxTotalFee: '800', maxOrders: '10', lifetimeHours: '1',
  minRateNumerator: '3', minRateDenominator: '300',
}
function terms() { return buildDelegationMandate(draft, Date.now() - 100, 'fixture') }
function canon(body: object) { return JSON.stringify(body, Object.keys(body).sort()) }
function wire(kind: string, body: object) { return new TextEncoder().encode(`PrivateDAO Exchange public trade v2\n${kind}\n${canon(body)}`) }
function offlineTerms(mandate: PublicTradeMandate) {
  const terms: Omit<PublicTradeMandate, 'strategy'> & { strategy?: PublicTradeMandate['strategy'] } = { ...mandate }
  delete terms.strategy
  return terms
}
function signature(kind: string, body: object, secret: Uint8Array) { return Buffer.from(ed25519.sign(wire(kind, body), secret)).toString('base64') }
function sourceProof(mandate: PublicTradeMandate) { return { mandate, sourceSignature: signature('source-binding', mandate, sourceKey) } }
function signed(mandate = terms()) { return { ...sourceProof(mandate), ownerSignature: signature('mandate', mandate, ownerKey) } }
function verify(kind: string, body: object, publicKey: string, value: string) {
  return ed25519.verify(Buffer.from(value, 'base64'), wire(kind, body), bs58.decode(publicKey), { zip215: false })
}
function signer() {
  const account = { address: draft.owner, publicKey: bs58.decode(draft.owner), chains: ['solana:mainnet'], features: [SolanaSignMessage] }
  const signMessage = vi.fn(async ({ message }: { message: Uint8Array }) => [
    { signedMessage: new Uint8Array(message), signature: new Uint8Array(ed25519.sign(message, ownerKey)) },
  ])
  const walletAdapter = { accounts: [account], chains: ['solana:mainnet'], features: { [SolanaSignMessage]: { signMessage } } }
  const connection = { id: 'test', chain: 'solana', address: draft.owner, wallet: walletAdapter, account } as unknown as ConnectedExternalWallet
  const connections = [connection]
  const controller = new AbortController()
  return { connections, controller, signMessage, context: { signal: controller.signal, wallets: () => connections } }
}
function memoryStorage() {
  const data = new Map<string, string>()
  return {
    get length() { return data.size }, key(index: number) { return [...data.keys()][index] ?? null },
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) }, clear: () => data.clear(),
  } satisfies Storage
}
const ready = { mode: 'public_trade', executable: true, venues: ['jupiter'], network: 'solana-mainnet', reason: null,
  signingDomain: 'PrivateDAO Exchange public trade v2', strategies: ['momentum', 'mean_reversion', 'dca'] }
const signal = new AbortController().signal

function service() {
  const ledger = new Map<string, 'active' | 'revoked'>()
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const action = String(input).slice(route.length + 1)
    expect(input).toBe(`${route}/${action}`)
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
    if (action === 'capabilities') {
      expect(init?.method).toBe('GET')
      expect(init?.body).toBeUndefined()
      return Response.json(ready)
    }
    expect(init?.method).toBe('POST')
    const body = JSON.parse(String(init?.body))
    if (action === 'prepare') {
      expect(Object.keys(body)).toEqual(['mandate'])
      expect(body.mandate).toMatchObject({ owner: draft.owner, sourceAccount: draft.sourceAccount, agent: draft.agent,
        beneficiary: draft.sourceAccount, strategy: 'momentum' })
      return Response.json(sourceProof(body.mandate))
    }
    if (action === 'revoke') {
      expect(Object.keys(body).sort()).toEqual(['ownerSignature', 'scope'])
      expect(verify('revoke', body.scope, body.scope.owner, body.ownerSignature)).toBe(true)
      const replay = ledger.get(body.scope.mandateDigest) === 'revoked'
      ledger.set(body.scope.mandateDigest, 'revoked')
      return Response.json({ mode: ready.mode, executable: true, scope: body.scope, state: 'revoked', replay })
    }
    if (action === 'status') expect(Object.keys(body)).toEqual(['mandateEnvelope'])
    const approval: ApprovedDelegation = action === 'status' ? body.mandateEnvelope : body
    expect(Object.keys(approval).sort()).toEqual(['mandate', 'ownerSignature', 'sourceSignature'])
    const m = approval.mandate
    expect(verify('mandate', m, m.owner, approval.ownerSignature)).toBe(true)
    expect(verify('source-binding', m, m.sourceAccount, approval.sourceSignature)).toBe(true)
    const scope = { owner: m.owner, agent: m.agent, mandateId: m.mandateId, mandateDigest: createHash('sha256').update(canon(m)).digest('hex') }
    const previous = ledger.get(scope.mandateDigest)
    if (action === 'install') {
      const state = previous ?? 'active'
      ledger.set(scope.mandateDigest, state)
      return Response.json({ mode: ready.mode, executable: true, scope, state, replay: !!previous })
    }
    if (action !== 'status') throw new Error(`Unexpected route: ${action}`)
    if (!previous) return Response.json({ error: 'SPR_UNKNOWN_MANDATE', executable: false }, { status: 404 })
    return Response.json({ mode: ready.mode, executable: true, scope, state: previous, asOf: Date.now(),
      orders: 0, totalUnits: '0', totalFee: '0', dailyUnits: '0', dailyFee: '0' })
  })
  return { exchange: createDelegatedTradingClient(fetcher), fetcher }
}

it('checks capabilities and explicitly signs, installs, reads, revokes and verifies a tombstone against the offline Exchange fixture', async () => {
  const { exchange, fetcher } = service()
  const owner = signer()
  expect(await exchange.capabilities(signal)).toEqual({ state: 'available', strategies: ready.strategies })
  const mandate = terms()
  const prepared = await exchange.prepare(mandate, signal)
  expect(owner.signMessage).not.toHaveBeenCalled()
  expect(publicTradeSigningBytes('source-binding', mandate)).toEqual(wire('source-binding', mandate))
  expect(publicTradeSigningBytes('mandate', mandate)).not.toEqual(sprSigningBytes('mandate', offlineTerms(mandate)))
  const approval = await approveDelegation(prepared, owner.context)
  expect(owner.signMessage).toHaveBeenCalledTimes(1)
  const storage = memoryStorage()
  saveDelegationApproval(storage, 'person-a', approval)
  expect(readDelegationApprovals(storage, 'person-a')).toEqual([approval])
  expect(readDelegationApprovals(storage, 'person-b')).toEqual([])
  expect(await exchange.status(approval, signal)).toBe('not-found')
  expect(await exchange.install(approval, signal)).toBe('active')
  expect(await exchange.status(approval, signal)).toMatchObject({ state: 'active', orders: 0 })
  const revocation = await signDelegationRevocation(approval, owner.context)
  expect(owner.signMessage).toHaveBeenCalledTimes(2)
  expect(revocation.scope).toEqual(delegationScope(mandate))
  await exchange.revoke(approval, revocation, signal)
  expect(await exchange.install(approval, signal)).toBe('revoked')
  expect(await exchange.status(approval, signal)).toMatchObject({ state: 'revoked' })
  expect(fetcher.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'capabilities', 'prepare', 'status', 'install', 'status', 'revoke', 'install', 'status',
  ])
}, 90_000)

it.each([
  () => new Response(null, { status: 404 }),
  () => Response.json({ error: 'unavailable', executable: false }, { status: 503 }),
  () => Response.json({ ...ready, executable: false, reason: 'BOT_TRADE_NOT_CONFIGURED' }),
  () => Response.json({ ...ready, venues: ['jupiter', 'pump'] }),
  () => Response.json({ ...ready, signingDomain: 'PrivateDAO Exchange public trade v1' }),
  () => Response.json({ ...ready, strategies: ['custom'] }),
  () => Response.json({ ...ready, strategies: ['momentum', 'momentum'] }),
  () => Response.json({ ...ready, trustMe: true }),
  () => new Response('x'.repeat(16385), { headers: { 'content-type': 'application/json' } }),
])('reports unavailable for disabled, undeployed or invalid capability payloads', async response => {
  const fetcher = vi.fn<typeof fetch>(async () => response())
  expect(await createDelegatedTradingClient(fetcher).capabilities(signal)).toEqual({ state: 'unavailable' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('rejects source signatures for offline SPR, tampered reviewed terms, and unrelated keys', async () => {
  const m = terms()
  const invalid = [
    { mandate: m, sourceSignature: Buffer.from(ed25519.sign(sprSigningBytes('source-binding', offlineTerms(m)), sourceKey)).toString('base64') },
    sourceProof({ ...m, maxOrderUnits: '2000' }),
    { mandate: m, sourceSignature: signature('source-binding', m, agentKey) },
  ]
  for (const value of invalid) {
    const mock = vi.fn<typeof fetch>(async () => Response.json(value))
    await expect(createDelegatedTradingClient(mock).prepare(m, signal)).rejects.toThrow()
  }
  const fetcher = vi.fn<typeof fetch>()
  const candidate = signed(m)
  const wrong = { ...candidate, ownerSignature: Buffer.from(ed25519.sign(sprSigningBytes('mandate', offlineTerms(m)), ownerKey)).toString('base64') }
  await expect(createDelegatedTradingClient(fetcher).install(wrong, signal)).rejects.toThrow('owner signature')
  expect(fetcher).not.toHaveBeenCalled()
})

it('binds the saved strategy into both proofs and the digest, and rejects v1 or a changed strategy', async () => {
  expect(strategyFromSavedPolicy('Momentum')).toBe('momentum')
  expect(strategyFromSavedPolicy('DCA')).toBe('dca')
  expect(strategyFromSavedPolicy('Mean reversion')).toBe('mean_reversion')
  expect(strategyFromSavedPolicy('Launch scout')).toBeUndefined()
  expect(strategyFromSavedPolicy('Custom')).toBeUndefined()
  const fetcher = vi.fn<typeof fetch>()
  const exchange = createDelegatedTradingClient(fetcher)
  fetcher.mockResolvedValueOnce(Response.json({ ...ready, strategies: ['dca'] }))
  expect(await exchange.capabilities(signal)).toEqual({ state: 'available', strategies: ['dca'] })
  const original = terms()
  const changed: PublicTradeMandate = { ...original, strategy: 'dca' }
  expect(delegationScope(changed).mandateDigest).not.toBe(delegationScope(original).mandateDigest)
  const approval = signed(original)
  await expect(exchange.install({ ...approval, mandate: changed }, signal)).rejects.toThrow('source signature')
  await expect(exchange.install({ ...sourceProof(changed), ownerSignature: approval.ownerSignature }, signal)).rejects.toThrow('owner signature')
  const v1Signature = Buffer.from(ed25519.sign(new TextEncoder().encode(`PrivateDAO Exchange public trade v1\nmandate\n${canon(original)}`), ownerKey)).toString('base64')
  await expect(exchange.install({ ...approval, ownerSignature: v1Signature }, signal)).rejects.toThrow('owner signature')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('rejects an unprovisioned binding and unauthenticated or mismatched status', async () => {
  const approval = signed()
  const mock = vi.fn<typeof fetch>()
  const exchange = createDelegatedTradingClient(mock)
  mock.mockResolvedValueOnce(Response.json({ executable: false, error: 'BOT_TRADE_BINDING_UNAVAILABLE' }, { status: 403 }))
  await expect(exchange.prepare(approval.mandate, signal)).rejects.toThrow('no provisioned binding')
  mock.mockResolvedValueOnce(Response.json({ executable: false, error: 'BOT_TRADE_NOT_CONFIGURED' }, { status: 404 }))
  await expect(exchange.status(approval, signal)).rejects.toThrow('unavailable')
  mock.mockResolvedValueOnce(Response.json({ mode: 'public_trade', executable: true, state: 'active', scope: { ...delegationScope(approval.mandate), owner: draft.agent },
    asOf: Date.now(), orders: 0, totalUnits: '0', dailyUnits: '0', totalFee: '0', dailyFee: '0' }))
  await expect(exchange.status(approval, signal)).rejects.toThrow('scope')
})

it('keeps an ambiguous installation recoverable and independently reads its original result', async () => {
  const backend = service()
  const delegated = createDelegatedTradingClient(async (...args) => {
    const result = await backend.fetcher(...args)
    if (String(args[0]).endsWith('/install')) throw new Error('Fixture connection closed after storing the mandate')
    return result
  })
  const storage = memoryStorage()
  const approval = signed()
  saveDelegationApproval(storage, 'owner', approval)
  await expect(delegated.install(approval, signal)).rejects.toThrow('Fixture connection closed')
  const [restored] = readDelegationApprovals(storage, 'owner')
  expect(await delegated.status(restored, signal)).toMatchObject({ state: 'active' })
  expect(backend.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/install'))).toHaveLength(1)
})

it('supports tombstoning a pending approval and rejects revocation for a different scope', async () => {
  const { exchange, fetcher } = service()
  const a = signed()
  const b = signed({ ...a.mandate, mandateId: 'other' })
  const revocation = await signDelegationRevocation(a, signer().context)
  await expect(exchange.revoke(b, revocation, signal)).rejects.toThrow('different mandate')
  expect(fetcher).not.toHaveBeenCalled()
  await exchange.revoke(a, revocation, signal)
  expect(await exchange.install(a, signal)).toBe('revoked')
})

it('discards results after owner change or cancellation and rejects changed wallet message bytes', async () => {
  const prep = sourceProof(terms())
  const owner = signer()
  owner.signMessage.mockImplementationOnce(async ({ message }) => {
    owner.connections.splice(0)
    return [{ signedMessage: new Uint8Array(message), signature: new Uint8Array(ed25519.sign(message, ownerKey)) }]
  })
  await expect(approveDelegation(prep, owner.context)).rejects.toThrow('connected owner changed')
  const aborted = signer()
  aborted.signMessage.mockImplementationOnce(async ({ message }) => {
    aborted.controller.abort()
    return [{ signedMessage: new Uint8Array(message), signature: new Uint8Array(ed25519.sign(message, ownerKey)) }]
  })
  await expect(approveDelegation(prep, aborted.context)).rejects.toMatchObject({ name: 'AbortError' })
  const changed = signer()
  changed.signMessage.mockImplementationOnce(async ({ message }) => {
    const signature = new Uint8Array(ed25519.sign(message, ownerKey))
    message[0] = 0
    return [{ signedMessage: new Uint8Array(message), signature }]
  })
  await expect(approveDelegation(prep, changed.context)).rejects.toThrow('different message')
})

it('binds the beneficiary, validates caps and lifetime, and refuses expired approvals before signing', async () => {
  expect(() => buildDelegationMandate({ ...draft, lifetimeHours: '169' })).toThrow()
  expect(() => buildDelegationMandate({ ...draft, agent: draft.sourceAccount })).toThrow()
  expect(() => buildDelegationMandate({ ...draft, maxDailyUnits: '999' })).toThrow()
  expect(() => buildDelegationMandate({ ...draft, maxTotalFee: '9007199254740993' })).toThrow()
  expect(() => buildDelegationMandate({ ...draft, maxOrders: '10001' })).toThrow()
  const m = terms()
  const client = createDelegatedTradingClient(vi.fn<typeof fetch>())
  await expect(client.prepare({ ...m, beneficiary: draft.owner }, signal)).rejects.toThrow()
  const old = buildDelegationMandate(draft, Date.now() - 7_200_000, 'old')
  const owner = signer()
  await expect(approveDelegation(sourceProof(old), owner.context)).rejects.toThrow('expired')
  expect(owner.signMessage).not.toHaveBeenCalled()
})
