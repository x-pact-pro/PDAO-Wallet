import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getUserRecordAddress } from '@heliuslabs/spr/addresses'
import { USER_REGISTRY_PROGRAM_ID } from '@heliuslabs/spr/interface'
import { verifyAsync } from '@noble/ed25519'
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit'
import { SystemProgram, Transaction } from '@solana/web3.js'
import bs58 from 'bs58'
import fixture from '../../scripts/fixtures/spr-indexed-history.json'
import { createNativeRpc } from './nativeSend'
import { deriveSprPublicIdentity, type SprPublicIdentity } from './sprDeposit'
import { clearRetryableRegistration, readRegistrationReceipt, reconcileRegistration, registrationStorageKey,
  reviewSprRegistration, submitSprRegistration, type RegistrationReview, type RegistrationReceipt } from './sprRegistration'
import type { WalletRecord } from './walletVault'

vi.mock('./sprDeposit', async original => {
  const module = await original<typeof import('./sprDeposit')>()
  return { ...module, deriveSprPublicIdentity: vi.fn(module.deriveSprPublicIdentity) }
})
let publicIdentity: SprPublicIdentity
const vault = vi.hoisted(() => ({ listWallets: vi.fn() }))
vi.mock('./walletVault', async original => ({ ...await original<typeof import('./walletVault')>(), listWallets: vault.listWallets }))
const password = 'synthetic local wallet'
const owner = fixture.owner
const blockhash = bs58.encode(new Uint8Array(32).fill(12))
const rent = 1_586_880, fee = 5000, lastHeight = 2000
const signal = () => new AbortController().signal
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')
const locks = { request: async (_key: string, options: unknown, fn?: (lock: object) => unknown) =>
  fn ? fn({}) : (options as (lock: object) => unknown)({}) } as unknown as LockManager
let record: WalletRecord
let registryAddress: string
let registryBytes: Uint8Array

beforeAll(async () => {
  const enc = new TextEncoder(), salt = new Uint8Array(16).fill(4), iv = new Uint8Array(12).fill(6)
  const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const phrase = [...Array<string>(11).fill('abandon'), 'about'].join(' ')
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ phrase })))
  record = { id: 'spr-registration-fixture', format: 1, createdAt: 0, solanaAddress: owner, evmAddress: '',
    salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(encrypted)) }
  const keys = await deriveSprPublicIdentity(record, password, signal())
  publicIdentity = keys
  registryAddress = await getUserRecordAddress(address(owner))
  const [pda, bump] = await getProgramDerivedAddress({ programAddress: USER_REGISTRY_PROGRAM_ID,
    seeds: [enc.encode('zolana/registry/v0'), getAddressEncoder().encode(address(owner))] })
  expect(pda).toBe(registryAddress)
  registryBytes = Uint8Array.of(1, ...bs58.decode(owner), bump, ...keys.nullifier, ...keys.viewing, 0)
}, 90_000)
beforeEach(() => {
  vault.listWallets.mockResolvedValue([record])
  vi.mocked(deriveSprPublicIdentity).mockResolvedValue(publicIdentity)
})

function memoryStorage() {
  const data = new Map<string, string>()
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) } }
}
function account(program: string, bytes: Uint8Array, lamports: number) {
  return { executable: false, owner: program, lamports, data: [b64(bytes), 'base64'] }
}
function setup() {
  const saved = memoryStorage(), methods: string[] = [], wires: string[] = []
  const settings = { record: null as ReturnType<typeof account> | null, simData: registryBytes.slice(), simOvercharge: 0,
    simError: false, storageAtSend: null as RegistrationReceipt | null, balance: 10_000_000, fee, rent,
    status: null as { confirmationStatus: string; err: unknown; slot: number } | null,
    blockHeight: 1999, stateSlot: 500, valid: true, mainnet: true }
  const value = (v: unknown, slot = 500) => ({ context: { slot }, value: v })
  const rpc = createNativeRpc({ solana: ['https://fixture.invalid'], evm: [] }, async (_url, init) => {
    const request = JSON.parse(String(init?.body)), method: string = request.method
    methods.push(method)
    let result: unknown
    switch (method) {
      case 'getGenesisHash': result = settings.mainnet ? '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' : 'fixture-devnet'; break
      case 'getAccountInfo':
        expect(request.params[0]).toBe(registryAddress)
        expect(request.params[1].commitment).toBe('finalized')
        result = value(settings.record, settings.stateSlot); break
      case 'getMinimumBalanceForRentExemption': expect(request.params[0]).toBe(100); result = settings.rent; break
      case 'getLatestBlockhash': result = value({ blockhash, lastValidBlockHeight: lastHeight }); break
      case 'getFeeForMessage': result = value(settings.fee); break
      case 'getBalance': expect(request.params[0]).toBe(owner); result = value(settings.balance); break
      case 'isBlockhashValid': result = value(settings.valid); break
      case 'simulateTransaction': {
        expect(request.params[1].accounts.addresses).toEqual([owner, registryAddress])
        const after = settings.balance - settings.rent - settings.fee - settings.simOvercharge
        result = value({ err: settings.simError ? 'fixture-failure' : null, accounts: [
          after === 0 ? null : account(SystemProgram.programId.toBase58(), new Uint8Array(), after),
          account(USER_REGISTRY_PROGRAM_ID, settings.simData, settings.rent),
        ] }); break
      }
      case 'sendTransaction':
        wires.push(request.params[0]); settings.storageAtSend = readRegistrationReceipt(owner, saved)
        throw new TypeError('Synthetic lost acknowledgement')
      case 'getSignatureStatuses': result = value([settings.status]); break
      case 'getEpochInfo': result = { absoluteSlot: 499, blockHeight: settings.blockHeight }; break
      default: throw Error(`Unexpected fixture method ${method}`)
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
  const review = () => reviewSprRegistration(record, password, signal(), rpc)
  const quote = async () => { const q = await review(); if (q.kind !== 'review') throw Error('Expected new review'); return q }
  const submit = (q: RegistrationReview, storage = saved) => submitSprRegistration({ quote: q, passphrase: password, signal: signal(), storage, rpc, locks })
  return { settings, saved, rpc, methods, wires, review, quote, submit }
}

describe('Default Ring registration', () => {
  it('reviews exactly one SDK registry instruction with the same owner and payer, rent and fee', async () => {
    const f = setup(), q = await f.quote(), tx = Transaction.from(Buffer.from(q.unsigned, 'base64'))
    expect(q).toMatchObject({ owner, rent: BigInt(rent), fee: BigInt(fee), recordAddress: registryAddress })
    expect(tx.compileMessage().header.numRequiredSignatures).toBe(1)
    expect(tx.feePayer?.toBase58()).toBe(owner)
    expect(tx.instructions).toHaveLength(1)
    expect(tx.instructions[0].programId.toBase58()).toBe(USER_REGISTRY_PROGRAM_ID)
    expect(tx.instructions[0].keys.map(meta => meta.pubkey.toBase58())).toEqual([registryAddress, owner, owner, SystemProgram.programId.toBase58()])
    expect(tx.instructions[0].data).toEqual(Uint8Array.of(0, ...registryBytes.slice(34, 99)))
    expect(f.wires).toHaveLength(0)
  })
  it('accepts an existing matching record, including merge-enabled, without signing or pricing', async () => {
    const f = setup(), data = registryBytes.slice(); data[99] = 1
    f.settings.record = account(USER_REGISTRY_PROGRAM_ID, data, rent)
    expect(await f.review()).toEqual({ kind: 'already-registered', owner })
    expect(f.methods).toEqual(['getGenesisHash', 'getAccountInfo'])
  })
  it.each([34, 66])('refuses an existing different registry key at byte %i', async offset => {
    const f = setup(), data = registryBytes.slice(); data[offset] ^= 1
    f.settings.record = account(USER_REGISTRY_PROGRAM_ID, data, rent)
    await expect(f.review()).rejects.toThrow(/different keys/)
    expect(f.methods).not.toContain('simulateTransaction')
  })
  it.each(['program', 'owner', 'bump', 'layout', 'tag', 'scheme', 'executable'])('validates registry %s', async defect => {
    const f = setup(), bytes = registryBytes.slice()
    if (defect === 'owner') bytes[1] ^= 1
    if (defect === 'bump') bytes[33] ^= 1
    if (defect === 'tag') bytes[0] = 0
    if (defect === 'scheme') bytes[99] = 3
    f.settings.record = account(defect === 'program' ? owner : USER_REGISTRY_PROGRAM_ID, defect === 'layout' ? bytes.slice(1) : bytes, rent)
    f.settings.record.executable = defect === 'executable'
    await expect(f.review()).rejects.toThrow(); expect(f.wires).toHaveLength(0)
  })
  it.each(['net', 'debit', 'wrong-key', 'merge', 'funds', 'simulation'])('rejects incorrect %s in pre-sign review', async defect => {
    const f = setup()
    if (defect === 'net') f.settings.mainnet = false
    if (defect === 'debit') f.settings.simOvercharge = 1
    if (defect === 'wrong-key') f.settings.simData[34] ^= 1
    if (defect === 'merge') f.settings.simData[99] = 1
    if (defect === 'funds') f.settings.balance = rent + fee - 1
    if (defect === 'simulation') f.settings.simError = true
    await expect(f.review()).rejects.toThrow(); expect(f.wires).toHaveLength(0)
  })
  it('supports funded payer spending exactly the reviewed rent and fee', async () => {
    const f = setup(); f.settings.balance = rent + fee
    expect((await f.quote()).rent).toBe(BigInt(rent))
  })
  it('refuses changed price, expired blockhash or newly occupied registry at confirmation', async () => {
    const f = setup(), q = await f.quote()
    f.settings.fee++
    await expect(f.submit(q)).rejects.toThrow(/costs changed/)
    f.settings.fee--; f.settings.valid = false
    await expect(f.submit(q)).rejects.toThrow(/mainnet RPC/)
    f.settings.valid = true; f.settings.record = account(USER_REGISTRY_PROGRAM_ID, registryBytes, rent)
    await expect(f.submit(q)).rejects.toThrow(/changed/)
    expect(f.wires).toHaveLength(0)
  })
  it('rejects unsigned wire substitution, cancellation, expired review and contending tab', async () => {
    const f = setup(), q = await f.quote()
    await expect(f.submit({ ...q, unsigned: q.unsigned + 'x' })).rejects.toThrow(/transaction changed/)
    await expect(f.submit({ ...q, expiresAt: Date.now() - 1 })).rejects.toThrow(/expired/)
    const input = { quote: q, passphrase: password, signal: AbortSignal.abort(), storage: f.saved, rpc: f.rpc, locks }
    await expect(submitSprRegistration(input)).rejects.toThrow()
    const occupied = { request: (_key: string, _options: unknown, cb: (lock: null) => unknown) => cb(null) } as unknown as LockManager
    await expect(submitSprRegistration({ ...input, signal: signal(), locks: occupied })).rejects.toThrow(/Another tab/)
    expect(f.wires).toHaveLength(0)
  })
  it('restores the locally verified original signature after lost acknowledgement and checks finalized registry before success', async () => {
    const actual = await vi.importActual<typeof import('./sprDeposit')>('./sprDeposit')
    vi.mocked(deriveSprPublicIdentity).mockImplementation(actual.deriveSprPublicIdentity)
    const f = setup(), q = await f.quote(), original = await f.submit(q)
    expect(f.settings.storageAtSend).toEqual(original)
    expect(f.wires).toHaveLength(1)
    const signed = Transaction.from(Buffer.from(f.wires[0], 'base64'))
    expect(bs58.encode(signed.signature!)).toBe(original.signature)
    expect(await verifyAsync(signed.signature!, signed.compileMessage().serialize(), bs58.decode(owner))).toBe(true)
    const reopened = memoryStorage(); reopened.setItem(registrationStorageKey(owner), f.saved.getItem(registrationStorageKey(owner))!)
    const restored = readRegistrationReceipt(owner, reopened)!
    expect(await f.submit(q, reopened)).toEqual(original); expect(f.wires).toHaveLength(1)
    expect(await reconcileRegistration(restored, f.rpc)).toBe('pending')
    f.settings.record = account(USER_REGISTRY_PROGRAM_ID, registryBytes, rent)
    expect(await reconcileRegistration(restored, f.rpc)).toBe('matched-without-confirmation')
    f.settings.status = { err: null, confirmationStatus: 'finalized', slot: 500 }
    expect(await reconcileRegistration(restored, f.rpc)).toBe('registered')
    f.settings.stateSlot = 499; await expect(reconcileRegistration(restored, f.rpc)).rejects.toThrow(/stale/)
    f.settings.stateSlot = 500; const other = registryBytes.slice(); other[66] ^= 1
    f.settings.record = account(USER_REGISTRY_PROGRAM_ID, other, rent)
    expect(await reconcileRegistration(restored, f.rpc)).toBe('different')
    await expect(clearRetryableRegistration(restored, reopened, f.rpc, locks)).rejects.toThrow(/original registration/)
    expect(f.wires).toHaveLength(1)
  }, 90_000)
  it('requires finalized failure or proved expiry with an empty registry before explicit fresh review', async () => {
    const f = setup(), q = await f.quote(), original = await f.submit(q)
    f.settings.status = { err: { InstructionError: [0, 'fixture'] }, slot: 500, confirmationStatus: 'confirmed' }
    expect(await reconcileRegistration(original, f.rpc)).toBe('pending')
    f.settings.status.confirmationStatus = 'finalized'; expect(await reconcileRegistration(original, f.rpc)).toBe('failed')
    f.settings.status = null; f.settings.blockHeight = lastHeight + 1
    f.settings.stateSlot = 498; await expect(clearRetryableRegistration(original, f.saved, f.rpc, locks)).rejects.toThrow(/stale/)
    f.settings.stateSlot = 500; expect(await reconcileRegistration(original, f.rpc)).toBe('expired-absent')
    await clearRetryableRegistration(original, f.saved, f.rpc, locks)
    expect(readRegistrationReceipt(owner, f.saved)).toBeNull(); expect(f.wires).toHaveLength(1)
  })
  it('refuses submission when signature storage cannot be read back', async () => {
    const f = setup(), q = await f.quote(); f.saved.setItem = () => {}
    await expect(f.submit(q)).rejects.toThrow(/storage/); expect(f.wires).toHaveLength(0)
  })
})
