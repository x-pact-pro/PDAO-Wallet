import { createHash } from 'node:crypto'
import { ed25519 } from '@noble/curves/ed25519'
import { SolanaSignMessage } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import { expect, it, vi } from 'vitest'
import type { ConnectedExternalWallet } from './externalWallets'
import {
  approveDelegation, buildDelegationMandate, createDelegatedTradingClient, delegationScope, publicTradeSigningBytes,
  agentTradeIntentSigningBytes, readDelegationApprovals, saveDelegationApproval, signDelegationRevocation, signDelegationSourceBinding,
  strategyFromSavedPolicy, validateAgentTradeIntent,
  type ApprovedDelegation, type DelegationDraft,
  type PublicTradeMandate, type SignedAgentTradeIntent,
} from './delegatedTrading'
import { sprSigningBytes } from './spr-bot-wire.mjs'
import { readLatestLocalTradeExecution } from './delegatedTradeExecutor'

const route = 'https://agents.pdaowallet.com/api/bot-trades'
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
  const makeConnection = (address: string, secret: Uint8Array, id: string) => {
    const account = { address, publicKey: bs58.decode(address), chains: ['solana:mainnet'], features: [SolanaSignMessage] }
    const signMessage = vi.fn(async ({ message }: { message: Uint8Array }) => [
      { signedMessage: new Uint8Array(message), signature: new Uint8Array(ed25519.sign(message, secret)) },
    ])
    const walletAdapter = { accounts: [account], chains: ['solana:mainnet'], features: { [SolanaSignMessage]: { signMessage } } }
    return { connection: { id, chain: 'solana', address, wallet: walletAdapter, account } as unknown as ConnectedExternalWallet, signMessage }
  }
  const owner = makeConnection(draft.owner, ownerKey, 'owner')
  const source = makeConnection(draft.sourceAccount, sourceKey, 'source')
  const connections = [owner.connection, source.connection]
  const controller = new AbortController()
  return { connections, controller, signMessage: owner.signMessage, sourceSignMessage: source.signMessage,
    context: { signal: controller.signal, wallets: () => connections } }
}
function localSignerContext() {
  const sourceSignMessage = vi.fn(async (message: Uint8Array) => new Uint8Array(ed25519.sign(message, sourceKey)))
  const ownerSignMessage = vi.fn(async (message: Uint8Array) => new Uint8Array(ed25519.sign(message, ownerKey)))
  let localSigners = [
    { id: 'local-owner:encrypted-revision-1', address: draft.owner, signMessage: ownerSignMessage },
    { id: 'local-source:encrypted-revision-1', address: draft.sourceAccount, signMessage: sourceSignMessage },
  ]
  const controller = new AbortController()
  return {
    context: { signal: controller.signal, wallets: () => [], localSigners: () => localSigners },
    ownerSignMessage, sourceSignMessage,
    replaceSource() {
      localSigners = localSigners.map(signer => signer.address === draft.sourceAccount
        ? { ...signer, id: 'local-source:encrypted-revision-2' } : signer)
    },
  }
}
function memoryStorage() {
  const data = new Map<string, string>()
  return {
    get length() { return data.size }, key(index: number) { return [...data.keys()][index] ?? null },
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) }, clear: () => data.clear(),
  } satisfies Storage
}

it('restores only a local transaction receipt bound to the same mandate, reference and signature', () => {
  const mandate = terms()
  const mandateDigest = delegationScope(mandate).mandateDigest
  const reference = 'order_1'
  const signature = bs58.encode(new Uint8Array(64).fill(8))
  const blockhash = bs58.encode(new Uint8Array(32).fill(9))
  const prefix = `pdao-local-agent-trade:${encodeURIComponent(mandateDigest)}:${reference}`
  const storage = memoryStorage()
  storage.setItem(prefix, JSON.stringify({ signature, blockhash, lastValidBlockHeight: '120' }))
  storage.setItem(`${prefix}:result`, JSON.stringify({ state: 'unknown', reference, requestDigest: 'a'.repeat(64),
    mandateDigest, signature, asOf: Date.now() }))
  expect(readLatestLocalTradeExecution(mandate, storage)).toMatchObject({
    state: 'unknown', reference, mandateDigest, signature, receipt: { signature, blockhash },
  })

  storage.setItem(`${prefix}:result`, JSON.stringify({ state: 'unknown', reference, requestDigest: 'a'.repeat(64),
    mandateDigest, signature: bs58.encode(new Uint8Array(64).fill(10)), asOf: Date.now() }))
  expect(readLatestLocalTradeExecution(mandate, storage)).toBeUndefined()
})

const ready = { mode: 'public_trade', executable: true, venues: ['jupiter'], network: 'solana-mainnet', reason: null,
  signingDomain: 'PrivateDAO Exchange public trade v2', strategies: ['momentum', 'mean_reversion', 'dca'] }
const signal = new AbortController().signal

function agentIntent(mandate = terms(), overrides: Partial<Omit<SignedAgentTradeIntent, 'signature'>> = {}, secret = agentKey) {
  const now = Date.now()
  const base: Omit<SignedAgentTradeIntent, 'signature'> = {
    version: 1, mode: 'public_trade', reference: 'order_1', mandateId: mandate.mandateId,
    mandateDigest: delegationScope(mandate).mandateDigest, issuedAt: now - 100, expiresAt: now + 10_000,
    review: {
      network: 'solana-mainnet', venue: 'jupiter', router: 'metis', strategy: mandate.strategy,
      beneficiary: mandate.beneficiary, assetMint: mandate.assetMint, destination: mandate.destination,
      inputUnits: '100', quotedOutputUnits: '100', minimumOutputUnits: '90',
      maxNetworkFeeLamports: '1', maxRentLamports: '0', requestMinOutputUnits: '90', slippageBps: 100,
      platformFeeBps: 50, platformFeeMint: mandate.destination,
    },
  }
  const unsigned = { ...base, ...overrides }
  return { ...unsigned, signature: Buffer.from(ed25519.sign(agentTradeIntentSigningBytes(unsigned), secret)).toString('base64') }
}

it('accepts only a fresh agent-signed order that is bound to the active mandate and execution limits', () => {
  const mandate = terms()
  const intent = agentIntent(mandate)
  const verified = validateAgentTradeIntent(intent, mandate)
  expect(verified).toMatchObject({ reference: intent.reference, mandateId: mandate.mandateId,
    mandateDigest: delegationScope(mandate).mandateDigest, order: { review: { inputUnits: '100', minimumOutputUnits: '90' } } })
  expect(verified.requestDigest).toMatch(/^[0-9a-f]{64}$/)
})

it('rejects an altered signature, wrong mandate, expired intent, and intents outside the short validity window', () => {
  const mandate = terms()
  const valid = agentIntent(mandate)
  expect(() => validateAgentTradeIntent({ ...valid, signature: signature('trade-intent', valid, ownerKey) }, mandate)).toThrow('signature')
  expect(() => validateAgentTradeIntent({ ...valid, mandateDigest: '0'.repeat(64) }, mandate)).toThrow('stale or does not match')
  const now = Date.now()
  expect(() => validateAgentTradeIntent(agentIntent(mandate, { issuedAt: now - 31_000, expiresAt: now - 1 }), mandate, now))
    .toThrow('stale or does not match')
  expect(() => validateAgentTradeIntent(agentIntent(mandate, { issuedAt: now - 100, expiresAt: now + 30_001 }), mandate, now))
    .toThrow('stale or does not match')
  expect(() => validateAgentTradeIntent(agentIntent(mandate, { issuedAt: now + 5_001, expiresAt: now + 10_000 }), mandate, now))
    .toThrow('stale or does not match')
})

it('moves a verified single-installation claim into a permanent pre-signing state', async () => {
  const approval = signed()
  const intent = agentIntent(approval.mandate)
  const verified = validateAgentTradeIntent(intent, approval.mandate)
  const claimed = { reference: verified.reference, mandateDigest: verified.mandateDigest, requestDigest: verified.requestDigest,
    claimExpiresAt: Date.now() + 5_000, intent }
  const installationId = 'browser_installation_1234'
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe(`${route}/begin`)
    expect(JSON.parse(String(init?.body))).toEqual({ mandateEnvelope: approval, reference: verified.reference,
      requestDigest: verified.requestDigest, installationId })
    return Response.json({ mode: 'public_trade', state: 'signing', reference: verified.reference,
      mandateDigest: verified.mandateDigest, requestDigest: verified.requestDigest, replay: false })
  })
  const client = createDelegatedTradingClient(fetcher)
  await expect(client.begin(approval, claimed, installationId, signal)).resolves.toEqual({
    reference: verified.reference, mandateDigest: verified.mandateDigest, requestDigest: verified.requestDigest, replay: false,
  })
  const stale = { ...claimed, claimExpiresAt: Date.now() - 1 }
  await expect(client.begin(approval, stale, installationId, signal)).rejects.toThrow('stale')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it.each([
  { inputUnits: '2000' },
  { minimumOutputUnits: '1', requestMinOutputUnits: '0' },
  { destination: address(ownerKey) },
  { platformFeeBps: 101 },
  { platformFeeBps: 0, platformFeeMint: null },
  { platformFeeMint: address(ownerKey) },
])('rejects an agent proposal outside the signed order bounds: %o', override => {
  const mandate = terms()
  const valid = agentIntent(mandate)
  const review = { ...(valid.review as Record<string, unknown>), ...override }
  expect(() => validateAgentTradeIntent(agentIntent(mandate, { review }), mandate)).toThrow()
})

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
      expect(Object.keys(body)).toEqual(['mandate', 'sourceSignature'])
      expect(body.mandate).toMatchObject({ owner: draft.owner, sourceAccount: draft.sourceAccount, agent: draft.agent,
        beneficiary: draft.sourceAccount, strategy: 'momentum' })
      expect(verify('source-binding', body.mandate, body.mandate.sourceAccount, body.sourceSignature)).toBe(true)
      return Response.json({ mandate: body.mandate, sourceSignature: body.sourceSignature })
    }
    if (action === 'revoke') {
      expect(Object.keys(body).sort()).toEqual(['ownerSignature', 'scope'])
      expect(verify('revoke', body.scope, body.scope.owner, body.ownerSignature)).toBe(true)
      const replay = ledger.get(body.scope.mandateDigest) === 'revoked'
      ledger.set(body.scope.mandateDigest, 'revoked')
      return Response.json({ mode: ready.mode, executable: true, reason: null, scope: body.scope, state: 'revoked', replay,
        asOf: Date.now(), orders: 0, totalUnits: '0', totalFee: '0', dailyUnits: '0', dailyFee: '0' })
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
    return Response.json({ mode: ready.mode, executable: true, reason: null, scope, state: previous, asOf: Date.now(),
      orders: 0, totalUnits: '0', totalFee: '0', dailyUnits: '0', dailyFee: '0' })
  })
  return { exchange: createDelegatedTradingClient(fetcher), fetcher }
}

it('checks capabilities and explicitly signs, installs, reads, revokes and verifies a tombstone against the offline Exchange fixture', async () => {
  const { exchange, fetcher } = service()
  const owner = signer()
  expect(await exchange.capabilities(signal)).toEqual({ state: 'available', executable: true, strategies: ready.strategies })
  const mandate = terms()
  const sourceSignature = await signDelegationSourceBinding(mandate, owner.context)
  const prepared = await exchange.prepare(mandate, sourceSignature, signal)
  expect(owner.signMessage).not.toHaveBeenCalled()
  expect(owner.sourceSignMessage).toHaveBeenCalledTimes(1)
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

it('uses the already-unlocked local wallet signer for source, owner, and revocation proofs', async () => {
  const local = localSignerContext()
  const mandate = terms()
  const sourceSignature = await signDelegationSourceBinding(mandate, local.context)
  expect(verify('source-binding', mandate, mandate.sourceAccount, sourceSignature)).toBe(true)
  const approval = await approveDelegation({ mandate, sourceSignature }, local.context)
  expect(verify('mandate', mandate, mandate.owner, approval.ownerSignature)).toBe(true)
  const revocation = await signDelegationRevocation(approval, local.context)
  expect(verify('revoke', revocation.scope, mandate.owner, revocation.ownerSignature)).toBe(true)
  expect(local.sourceSignMessage).toHaveBeenCalledTimes(1)
  expect(local.ownerSignMessage).toHaveBeenCalledTimes(2)
  expect(local.context.wallets()).toEqual([])
})

it('rejects a local mandate signature when the encrypted wallet record changes while signing', async () => {
  const local = localSignerContext()
  local.sourceSignMessage.mockImplementationOnce(async message => {
    const signature = new Uint8Array(ed25519.sign(message, sourceKey))
    local.replaceSource()
    return signature
  })
  await expect(signDelegationSourceBinding(terms(), local.context)).rejects.toThrow('local wallet changed')
})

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
    await expect(createDelegatedTradingClient(mock).prepare(m, signature('source-binding', m, sourceKey), signal)).rejects.toThrow()
  }
  const fetcher = vi.fn<typeof fetch>()
  const candidate = signed(m)
  const wrong = { ...candidate, ownerSignature: Buffer.from(ed25519.sign(sprSigningBytes('mandate', offlineTerms(m)), ownerKey)).toString('base64') }
  await expect(createDelegatedTradingClient(fetcher).install(wrong, signal)).rejects.toThrow('owner signature')
  expect(fetcher).not.toHaveBeenCalled()
})

it('requires the connected dedicated source wallet to sign and rejects a server-substituted proof', async () => {
  const m = terms()
  const wallets = signer()
  wallets.connections.splice(1, 1)
  await expect(signDelegationSourceBinding(m, wallets.context)).rejects.toThrow('dedicated trading wallet')

  const noProofFetch = vi.fn<typeof fetch>()
  await expect(createDelegatedTradingClient(noProofFetch).prepare(m, 'invalid', signal)).rejects.toThrow('source signature')
  expect(noProofFetch).not.toHaveBeenCalled()

  const sourceSignature = signature('source-binding', m, sourceKey)
  const substituted = vi.fn<typeof fetch>(async () => Response.json({
    mandate: m, sourceSignature: signature('source-binding', m, agentKey),
  }))
  await expect(createDelegatedTradingClient(substituted).prepare(m, sourceSignature, signal))
    .rejects.toThrow('changed the dedicated source proof')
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
  expect(await exchange.capabilities(signal)).toEqual({ state: 'available', executable: true, strategies: ['dca'] })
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
  await expect(exchange.prepare(approval.mandate, approval.sourceSignature, signal)).rejects.toThrow('no provisioned binding')
  mock.mockResolvedValueOnce(Response.json({ executable: false, error: 'BOT_TRADE_NOT_CONFIGURED' }, { status: 404 }))
  await expect(exchange.status(approval, signal)).rejects.toThrow('unavailable')
  mock.mockResolvedValueOnce(Response.json({ mode: 'public_trade', executable: true, state: 'active', scope: { ...delegationScope(approval.mandate), owner: draft.agent },
    reason: null, asOf: Date.now(), orders: 0, totalUnits: '0', dailyUnits: '0', totalFee: '0', dailyFee: '0' }))
  await expect(exchange.status(approval, signal)).rejects.toThrow('scope')
})

it('reads disabled legacy mandates and still confirms owner-signed revocation', async () => {
  const approval = signed()
  const scope = delegationScope(approval.mandate)
  const status = (state: 'active' | 'revoked') => ({ mode: 'public_trade', executable: false,
    reason: 'BOT_TRADE_NOT_CONFIGURED', state, scope, asOf: Date.now(), orders: 0,
    totalUnits: '0', totalFee: '0', dailyUnits: '0', dailyFee: '0' })
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input).endsWith('/status')) return Response.json(status('active'))
    expect(String(input).endsWith('/revoke')).toBe(true)
    const body = JSON.parse(String(init?.body))
    expect(verify('revoke', body.scope, draft.owner, body.ownerSignature)).toBe(true)
    return Response.json({ ...status('revoked'), replay: false })
  })
  const exchange = createDelegatedTradingClient(fetcher)
  expect(await exchange.status(approval, signal)).toMatchObject({
    state: 'active', executable: false, reason: 'BOT_TRADE_NOT_CONFIGURED',
  })
  const revocation = await signDelegationRevocation(approval, signer().context)
  await expect(exchange.revoke(approval, revocation, signal)).resolves.toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(2)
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
  await expect(approveDelegation(prep, owner.context)).rejects.toThrow('selected wallet changed')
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
  await expect(client.prepare({ ...m, beneficiary: draft.owner }, 'invalid', signal)).rejects.toThrow()
  const old = buildDelegationMandate(draft, Date.now() - 7_200_000, 'old')
  const owner = signer()
  await expect(approveDelegation(sourceProof(old), owner.context)).rejects.toThrow('expired')
  expect(owner.signMessage).not.toHaveBeenCalled()
})

function receiptFixture() {
  const approval = signed(), m = approval.mandate, reference = 'original-order'
  const review = { venue: m.venue, router: 'metis', network: m.network, strategy: m.strategy,
    beneficiary: m.sourceAccount, assetMint: m.assetMint, destination: m.destination,
    inputUnits: '900', quotedOutputUnits: '1200', minimumOutputUnits: '1190', requestMinOutputUnits: '1170',
    maxNetworkFeeLamports: '75', maxRentLamports: '25', platformFeeBps: 50, platformFeeMint: m.destination, slippageBps: 50 }
  const outcome = { state: 'finalized', slot: 105, effectiveAt: Date.now(), spentUnits: '900', receivedUnits: '1194',
    grossReceivedUnits: '1200', outputFeeUnits: '6', feeLamports: '64', networkFeeLamports: '59', rentLamports: '5' }
  const body = { mode: 'public_trade', reference, requestDigest: 'd'.repeat(64), mandateDigest: delegationScope(m).mandateDigest,
    signature: bs58.encode(new Uint8Array(64).fill(4)), state: 'finalized', review, outcome }
  const fetcher = vi.fn<typeof fetch>(), exchange = createDelegatedTradingClient(fetcher)
  const read = (value: object) => {
    fetcher.mockResolvedValueOnce(Response.json(value))
    return exchange.receipt(approval, { reference }, signal)
  }
  return { approval, body, fetcher, exchange, read, reference }
}

it('authenticates the original reference and derives prices from finalized base units, including older receipts', async () => {
  const f = receiptFixture()
  const receipt = await f.read(f.body)
  expect(f.fetcher.mock.calls[0][0]).toBe(`${route}/receipt`)
  expect(JSON.parse(String(f.fetcher.mock.calls[0][1]?.body))).toEqual({ mandateEnvelope: f.approval, reference: f.reference })
  expect(receipt.prices).toMatchObject({ direction: 'USDC per 1 SOL', quoted: '≈ 1333.333333', minimum: '≈ 1322.222222', realized: '≈ 1326.666667' })
  expect(receipt.outcome).toMatchObject({ net: '1194', gross: '1200', outputFee: '6', networkFee: '59', rent: '5', slot: 105 })
  const historical = await f.read({ ...f.body, review: { ...f.body.review, requestMinOutputUnits: undefined, slippageBps: undefined },
    outcome: { ...f.body.outcome, grossReceivedUnits: undefined, outputFeeUnits: undefined, slot: undefined } })
  expect(historical.outcome).toMatchObject({ net: '1194', gross: null, outputFee: null })
  expect(historical.prices?.realized).toBe(receipt.prices?.realized)
})

it('leaves pending and failed prices unknown and preserves a failed transaction’s network fee', async () => {
  const { read, body } = receiptFixture()
  const pending = await read({ ...body, state: 'outcome_unknown', outcome: null })
  expect(pending.prices?.realized).toBeNull()
  expect(pending.signature).toBe(body.signature)
  expect((await read({ ...body, state: 'reserved', signature: null, review: null, outcome: null })).prices).toBeNull()
  expect((await read({ ...body, state: 'signing', signature: null, review: null, outcome: null })).state).toBe('signing')
  const failed = await read({ ...body, state: 'failed', outcome: { state: 'failed', effectiveAt: Date.now(),
    spentUnits: '0', receivedUnits: '0', feeLamports: '59', networkFeeLamports: '59', rentLamports: '0' } })
  expect(failed.prices?.realized).toBeNull()
  expect(failed.outcome?.networkFee).toBe('59')
})

it('rejects mismatched scope, unauthorized prices, contradictory fees and unverified settlement', async () => {
  const { read, body } = receiptFixture()
  for (const changes of [
    { reference: 'substitute' }, { mandateDigest: undefined }, { mandateDigest: 'f'.repeat(64) },
    { signature: 'invalid' }, { review: { ...body.review, beneficiary: draft.agent } },
    { review: { ...body.review, strategy: 'dca' } }, { review: { ...body.review, assetMint: body.review.destination } },
    { review: { ...body.review, requestMinOutputUnits: '1' } }, { review: { ...body.review, inputUnits: '999' } },
    { review: { ...body.review, maxRentLamports: '26' } }, { review: { ...body.review, platformFeeMint: draft.agent } },
    { state: 'outcome_unknown' }, { outcome: null }, { outcome: { ...body.outcome, spentUnits: '890' } },
    { outcome: { ...body.outcome, receivedUnits: '1180' } }, { outcome: { ...body.outcome, outputFeeUnits: '7' } },
    { outcome: { ...body.outcome, grossReceivedUnits: undefined } }, { outcome: { ...body.outcome, feeLamports: '0' } },
  ]) await expect(read({ ...body, ...changes })).rejects.toThrow()
})

it('handles missing, ambiguous, replaced and cancelled receipt reads without issuing any other action', async () => {
  const { approval, body, fetcher, exchange, reference } = receiptFixture()
  const lookup = () => exchange.receipt(approval, { reference }, signal)
  await expect(exchange.receipt(approval, { reference: 'other/reference' }, signal)).rejects.toThrow('original')
  expect(fetcher).not.toHaveBeenCalled()
  fetcher.mockResolvedValueOnce(Response.json({ executable: false, error: 'SPR_NOT_RESERVED' }, { status: 404 }))
  await expect(lookup()).rejects.toThrow('No trade receipt')
  fetcher.mockResolvedValueOnce(Response.json({ executable: false, error: 'SPR_INVALID_SIGNATURE' }, { status: 403 }))
  await expect(lookup()).rejects.toThrow('signatures')
  fetcher.mockRejectedValueOnce(new Error('ambiguous response'))
  await expect(lookup()).rejects.toThrow('same reference')
  for (const pin of [{ requestDigest: 'e'.repeat(64) }, { signature: bs58.encode(new Uint8Array(64).fill(9)) }]) {
    fetcher.mockResolvedValueOnce(Response.json(body))
    await expect(exchange.receipt(approval, { reference, ...pin }, signal)).rejects.toThrow('original mandate')
  }
  const controller = new AbortController()
  fetcher.mockImplementationOnce(async () => { controller.abort(); return Response.json(body) })
  await expect(exchange.receipt(approval, { reference }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetcher.mock.calls.every(([url]) => url === `${route}/receipt`)).toBe(true)
})
