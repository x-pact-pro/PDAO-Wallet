import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createSolanaRpc } from '@solana/kit'
import fixture from '../../scripts/fixtures/spr-indexed-history.json'
import { readPrivateSnapshot } from './sprPrivateSync'
import { createSprReadGateway, sprEndpoint } from './sprReadGateway'
import { startPrivateRead } from './sprReadSession'
import type { WalletRecord } from './walletVault'

const password = 'fixture passphrase only'
let record: WalletRecord
beforeAll(async () => {
  const salt = new Uint8Array(16).fill(1), iv = new Uint8Array(12).fill(2)
  const enc = new TextEncoder()
  const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  // Published BIP39 example, independent of every user account.
  const phrase = [...Array(11).fill('abandon'), 'about'].join(' ')
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ phrase })))
  const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value))
  record = { id: 'public-test-vector', format: 1, createdAt: 0, solanaAddress: fixture.owner, evmAddress: '',
    salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) }
})
afterEach(() => vi.unstubAllGlobals())
function scan(mode = 'funded', selected = record, passphrase = password) {
  const methods: string[] = []
  const send = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/rhp4rjefsk\.execute-api\.us-east-1\.amazonaws\.com\/v1\/spr\//)
    const method = String(url).split('/').at(-1)!
    methods.push(method)
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer fixture.jwt' })
    const body = JSON.parse(String(init?.body))
    expect(Object.keys(body)).toEqual(['params'])
    const p = body.params
    if (mode === 'network') throw new TypeError('fixture offline')
    if (mode === 'unconfigured') return Response.json({ error: 'spr_unconfigured' }, { status: 503 })
    if (mode === 'quota') return Response.json({ error: 'spr_quota_exceeded' }, { status: 429 })
    const context = { slot: mode === 'stale' ? 2 : 3, blockTime: 3 }
    const groups = fixture.transactionGroups.data
    let result
    if (method === 'getUserRecords') {
      expect(p).toEqual({ owners: [fixture.owner] })
      const rotated = { owner: fixture.owner, nullifierPubkey: fixture.owner,
        viewingPubkey: btoa(String.fromCharCode(4, ...new Uint8Array(32).fill(1))), mergeEncryption: 0 }
      result = { context, records: [mode === 'rotated' ? rotated : null] }
    } else {
      expect(p.minContextSlot).toBe(3)
      expect(p.filters.slot.lte).toBe(3)
      expect(p.limit).toBeLessThanOrEqual(16)
      const data = mode === 'empty' ? [] : groups.filter(g => g.events.some(e =>
        method === 'getShieldedTransactionsByTags' ? e.outputSlots.some(o => p.tags.includes(o.viewTag)) :
        method === 'getShieldedTransactionsByNullifiers' && e.nullifiers.some(n => p.nullifiers.includes(n))))
      result = { context, data, paginationToken: null }
    }
    return Response.json({ network: mode === 'wrong-chain' ? 'devnet' : 'mainnet', method, result })
  })
  const rpcFetch = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    expect(body.method).toBe('getSlot')
    // Kit omits finalized on the wire because it is Solana's default.
    expect(body.params).toEqual([])
    return Response.json({ jsonrpc: '2.0', id: body.id, result: 3 })
  })
  vi.stubGlobal('fetch', rpcFetch)
  const rpc = createSolanaRpc('http://127.0.0.1:8899')
  return { read: () => readPrivateSnapshot({ record: selected, passphrase, token: 'fixture.jwt' }, new AbortController().signal, rpc, send),
    methods, rpcFetch }
}
describe('on-device SPR cold read', () => {
  it('recovers quantities and confirmed history after both spends using upstream codecs and accounting', async () => {
    const test = scan()
    const result = await test.read()
    expect(result.slot).toBe(3)
    expect(result.balances).toEqual([{ mint: '11111111111111111111111111111111', baseUnits: '42' }])
    expect(result.history).toEqual(fixture.expected.history.map(h => ({
      signature: h.signature, index: h.index, slot: h.slot, kind: h.kind, direction: h.direction, mint: h.asset, baseUnits: h.amount,
    })))
    expect(new Set(test.methods)).toEqual(new Set(['getUserRecords', 'getEncryptedUtxosByTags',
      'getShieldedTransactionsByTags', 'getShieldedTransactionsByNullifiers']))
  }, 90_000) // Cold WASM initialization and Ed25519/Poseidon verification use the same budget as the UI.
  it('renders genuine absence only after a successful account/transaction/proofless scan', async () => {
    const test = scan('empty')
    expect(await test.read()).toEqual({ slot: 3, balances: [], history: [] })
    expect(test.methods).toContain('getEncryptedUtxosByTags')
  })
  it.each([['rotated', 'unsupported'], ['stale', 'stale'], ['network', 'unavailable'], ['unconfigured', 'unavailable'],
    ['wrong-chain', 'invalid'], ['quota', 'quota']])('fails closed for %s', async (mode, code) => {
    const test = scan(mode)
    await expect(test.read()).rejects.toMatchObject({ code })
    expect(test.methods).toEqual(['getUserRecords'])
  }, 90_000)
  it('performs no remote read for a wrong password or mismatched local address', async () => {
    for (const test of [scan('funded', record, 'bad password'), scan('funded', { ...record, solanaAddress: '11111111111111111111111111111111' })]) {
      await expect(test.read()).rejects.toMatchObject({ code: 'unlock' })
      expect(test.methods).toEqual([])
      expect(test.rpcFetch).not.toHaveBeenCalled()
    }
  }, 90_000) // Two independent vault unlocks and local derivation can exceed the default CI timeout.
  it('rejects unapproved methods, fields and endpoints before dispatch', async () => {
    const send = vi.fn<typeof fetch>()
    for (const [method, params, url] of [
      ['getMerkleProofs', {}, `${sprEndpoint}/getMerkleProofs`],
      ['getUserRecords', { passphrase: 'fixture' }, `${sprEndpoint}/getUserRecords`],
      ['getUserRecords', { owners: [fixture.owner] }, 'https://invalid.example/getUserRecords'],
    ] as const) {
      const gateway = createSprReadGateway('fixture.jwt', 3, new AbortController().signal, send)
      await expect(gateway.transport(url, { body: JSON.stringify({ id: 1, method, params }) })).rejects.toMatchObject({ code: 'invalid' })
      expect(send).not.toHaveBeenCalled()
    }
  })
  it('never creates a worker after cancellation during token acquisition', async () => {
    let settle!: (token: string) => void
    const getToken = () => new Promise<string>(resolve => { settle = resolve })
    const worker = vi.fn()
    vi.stubGlobal('Worker', worker)
    const abort = new AbortController()
    const operation = startPrivateRead(record, password, new URL(sprEndpoint).origin, getToken, abort.signal)
    abort.abort()
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
    settle('offline-fixture-token')
    expect(worker).not.toHaveBeenCalled()
  })
  it('terminates an active worker on relock and ignores a late snapshot', async () => {
    const terminate = vi.fn()
    let ready!: () => void
    const dispatched = new Promise<void>(resolve => { ready = resolve })
    let deliver: ((data: unknown) => void) | undefined
    class FixtureWorker {
      onmessage?: (event: { data: unknown }) => void
      terminate = terminate
      postMessage() { deliver = data => this.onmessage?.({ data }); ready() }
    }
    vi.stubGlobal('Worker', FixtureWorker)
    const abort = new AbortController()
    const operation = startPrivateRead(record, password, new URL(sprEndpoint).origin,
      async () => 'offline-fixture-token', abort.signal)
    await dispatched
    abort.abort()
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
    expect(terminate).toHaveBeenCalledOnce()
    deliver?.({ snapshot: { slot: 3, balances: [], history: [] } })
  })
})
