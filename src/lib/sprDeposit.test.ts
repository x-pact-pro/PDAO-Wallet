import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initializePoseidon, SHIELDED_POOL_PROGRAM_ID, TREE_ACCOUNT_SIZE, USER_REGISTRY_PROGRAM_ID } from '@heliuslabs/spr/interface'
import { bytes32, SigningKey } from '@heliuslabs/spr/keypair'
import { LocalShieldedKeys } from '@heliuslabs/spr/wallet'
import { getUserRecordAddress } from '@heliuslabs/spr/addresses'
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit'
import { Transaction } from '@solana/web3.js'
import bs58 from 'bs58'
import fixture from '../../scripts/fixtures/spr-indexed-history.json'
import { createNativeRpc } from './nativeSend'
import { deriveLocalReadAuthority, type WalletRecord } from './walletVault'
import {
  clearSettledSprDeposit, observeSprDeposit, parseSprDepositAmount, prepareSprDeposit, readSprDepositPending,
  SPR_DEPOSIT_PENDING_KEY, SPR_DEPOSIT_TREE, submitSprDeposit,
} from './sprDeposit'

const mocked = vi.hoisted(() => ({ listWallets: vi.fn() }))
vi.mock('./walletVault', async original => ({ ...await original<typeof import('./walletVault')>(), listWallets: mocked.listWallets }))

const password = 'fixture passphrase only'
const blockhash = '11111111111111111111111111111111'
const context = { slot: 123 }
let record: WalletRecord
let registryAddress: string
let registryBytes: Uint8Array

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const storage = () => {
  const entries = new Map<string, string>()
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    removeItem: (key: string) => { entries.delete(key) },
  }
}
const locks = { request: async (_name: string, _options: unknown, callback: (lock: object) => unknown) => callback({}) } as unknown as LockManager

beforeAll(async () => {
  const salt = new Uint8Array(16).fill(1), iv = new Uint8Array(12).fill(2), enc = new TextEncoder()
  const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const phrase = [...Array(11).fill('abandon'), 'about'].join(' ')
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ phrase })))
  record = { id: 'public-fixture-wallet', format: 1, createdAt: 0, solanaAddress: fixture.owner, evmAddress: '',
    salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) }
  await initializePoseidon()
  const identity = await deriveLocalReadAuthority(record, password, new AbortController().signal, seed => {
    const checked = bytes32(seed), signing = SigningKey.fromEd25519Bytes(checked)
    checked.fill(0)
    try {
      const seed = signing.derivationSeed()
      try {
        const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: address(record.solanaAddress), derivationSeed: seed })
        try {
          const identity = keys.address()
          return { nullifier: Uint8Array.from(identity.nullifierPublicKey), viewing: Uint8Array.from(identity.viewingPublicKey.toBytes()) }
        } finally { keys.destroy() }
      } finally { seed.fill(0) }
    } finally { signing.destroy() }
  })
  registryAddress = await getUserRecordAddress(address(record.solanaAddress))
  const [derived, bump] = await getProgramDerivedAddress({
    programAddress: USER_REGISTRY_PROGRAM_ID,
    seeds: [enc.encode('zolana/registry/v0'), getAddressEncoder().encode(address(record.solanaAddress))],
  })
  expect(derived).toBe(registryAddress)
  registryBytes = new Uint8Array(100)
  registryBytes[0] = 1
  registryBytes.set(bs58.decode(record.solanaAddress), 1)
  registryBytes[33] = bump
  registryBytes.set(identity.nullifier, 34)
  registryBytes.set(identity.viewing, 66)
}, 90_000)

beforeEach(() => mocked.listWallets.mockResolvedValue([record]))

function rpcFixture(mode = 'success', saved = storage()) {
  const methods: string[] = []
  let sendCount = 0
  const tree = new Uint8Array(TREE_ACCOUNT_SIZE)
  tree[0] = 1
  const rpcFetch = vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    const method: string = request.method
    methods.push(method)
    let result: unknown
    if (method === 'getGenesisHash') result = mode === 'wrong-network' ? 'wrong' : '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
    else if (method === 'getAccountInfo') {
      const key: string = request.params[0]
      const isRegistry = key === registryAddress
      expect(isRegistry || key === SPR_DEPOSIT_TREE).toBe(true)
      const data = isRegistry ? Uint8Array.from(registryBytes) : Uint8Array.from(tree)
      if (isRegistry && mode === 'mismatched-registry') data[34] ^= 1
      if (!isRegistry && mode === 'bad-tree') data[2] = 1
      result = { context, value: {
        owner: isRegistry ? USER_REGISTRY_PROGRAM_ID : mode === 'wrong-owner' ? USER_REGISTRY_PROGRAM_ID : SHIELDED_POOL_PROGRAM_ID,
        executable: false, lamports: 1_000_000, data: [b64(data), 'base64'],
      } }
    } else if (method === 'getLatestBlockhash') result = { context, value: { blockhash, lastValidBlockHeight: 1000 } }
    else if (method === 'getFeeForMessage') result = { context, value: mode === 'high-fee' ? 1_000_001 : 5000 }
    else if (method === 'getBalance') result = { context, value: mode === 'insufficient' ? 1 : 1_000_000_000 }
    else if (method === 'isBlockhashValid') result = { context, value: mode !== 'stale-blockhash' }
    else if (method === 'simulateTransaction') {
      const tx = Transaction.from(Buffer.from(request.params[0], 'base64'))
      const units = Number(new DataView(tx.instructions[0].data.buffer, tx.instructions[0].data.byteOffset).getBigUint64(69, true))
      result = { context, value: { err: mode === 'simulation-fails' ? { InstructionError: [0, 'fixture'] } : null,
        accounts: [{ lamports: 1_000_000_000 - units - 5000 - (mode === 'extra-debit' ? 1 : 0) }] } }
    } else if (method === 'sendTransaction') {
      sendCount++
      const pending = readSprDepositPending(saved)
      expect(pending).not.toBeNull()
      const tx = Transaction.from(Buffer.from(request.params[0], 'base64'))
      expect(bs58.encode(tx.signatures[0].signature!)).toBe(pending?.reference)
      if (mode === 'lost-response') throw new TypeError('fixture response lost after dispatch')
      result = pending?.reference
    } else if (method === 'getSignatureStatuses') {
      result = { context, value: [mode === 'confirmed' ? { confirmationStatus: 'confirmed', slot: 125, err: null }
        : mode === 'failed' ? { confirmationStatus: 'finalized', slot: 125, err: { InstructionError: [0, 'fixture'] } } : null] }
    } else if (method === 'getBlockHeight') result = 1001
    else throw new Error(`Unexpected fixture method ${method}`)
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
  return { rpc: createNativeRpc({ solana: ['https://fixture.invalid'], evm: [] }, rpcFetch),
    methods, rpcFetch, saved, sendCount: () => sendCount }
}

const signal = () => new AbortController().signal

describe('SPR public-to-private SOL deposit', () => {
  it('rejects malformed and zero amounts', () => {
    for (const value of ['0', '-1', '1e3', '0.0000000001', '01', '18446744074']) {
      expect(() => parseSprDepositAmount(value)).toThrow()
    }
    expect(parseSprDepositAmount('0.000000001')).toBe(1n)
  })

  it('builds and simulates the SDK deposit with one program and a disclosed exact fee', async () => {
    const test = rpcFixture()
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const tx = Transaction.from(Buffer.from(quote.unsigned, 'base64'))
    expect(quote.units).toBe(10_000_000n)
    expect(quote.fee).toBe(5000n)
    expect(quote.identity.signingPublicKey).toEqual(bs58.decode(record.solanaAddress))
    expect(tx.instructions).toHaveLength(1)
    expect(tx.instructions[0].programId.toBase58()).toBe(SHIELDED_POOL_PROGRAM_ID)
    expect(test.methods).toContain('simulateTransaction')
    expect(test.sendCount()).toBe(0)
  }, 90_000)

  it.each(['wrong-network', 'mismatched-registry', 'bad-tree', 'wrong-owner', 'high-fee', 'insufficient', 'simulation-fails', 'extra-debit'])(
    'rejects %s before signing or submission', async mode => {
      const test = rpcFixture(mode)
      await expect(prepareSprDeposit(record, password, '0.01', signal(), test.rpc)).rejects.toThrow()
      expect(test.sendCount()).toBe(0)
    }, 90_000)

  it('persists the local signature before one broadcast and blocks a second attempt', async () => {
    const test = rpcFixture()
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const update = vi.fn()
    const pending = await submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: test.saved, locks, onPending: update })
    expect(test.sendCount()).toBe(1)
    expect(pending.acknowledged).toBe(true)
    expect(readSprDepositPending(test.saved)?.reference).toBe(pending.reference)
    await expect(submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: test.saved, locks, onPending: update })).rejects.toThrow('outstanding')
    expect(test.sendCount()).toBe(1)
  }, 90_000)

  it('rejects changed reviewed transaction data before signing or sending', async () => {
    const test = rpcFixture()
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const tx = Transaction.from(Buffer.from(quote.unsigned, 'base64'))
    tx.instructions[0].data[5] ^= 1
    const unsigned = b64(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
    await expect(submitSprDeposit({ quote: { ...quote, unsigned }, record, passphrase: password,
      signal: signal(), rpc: test.rpc, storage: test.saved, locks, onPending: () => {} })).rejects.toThrow('unexpected instruction')
    expect(test.sendCount()).toBe(0)
    expect(readSprDepositPending(test.saved)).toBeNull()
  }, 90_000)

  it('never sends if the signature reference cannot be saved', async () => {
    const test = rpcFixture()
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const brokenStorage = { ...test.saved, setItem: () => { throw new Error('storage unavailable') } }
    await expect(submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: brokenStorage, locks, onPending: () => {} })).rejects.toThrow('storage unavailable')
    expect(test.sendCount()).toBe(0)
  }, 90_000)

  it('rejects an expired review or a changed wallet without submitting', async () => {
    const test = rpcFixture()
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    await expect(submitSprDeposit({ quote: { ...quote, createdAt: Date.now() - 31_000 }, record, passphrase: password,
      signal: signal(), rpc: test.rpc, storage: test.saved, locks, onPending: () => {} })).rejects.toThrow('expired')
    mocked.listWallets.mockResolvedValueOnce([{ ...record, ciphertext: 'changed' }])
    await expect(submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: test.saved, locks, onPending: () => {} })).rejects.toThrow('wallet changed')
    expect(test.sendCount()).toBe(0)
  }, 90_000)

  it('keeps an unresolved signature after a lost broadcast response', async () => {
    const test = rpcFixture('lost-response')
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const pending = await submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: test.saved, locks, onPending: () => {} })
    expect(test.sendCount()).toBe(1)
    expect(pending.acknowledged).toBe(false)
    expect(readSprDepositPending(test.saved)?.reference).toBe(pending.reference)
    const status = await observeSprDeposit(pending, test.rpc)
    expect(status).toBe('expired-unverified')
    expect(test.methods).not.toContain('getTransaction')
    expect(() => clearSettledSprDeposit(test.saved, pending, status)).toThrow()
    expect(test.saved.getItem(SPR_DEPOSIT_PENDING_KEY)).not.toBeNull()
  }, 90_000)

  it.each(['confirmed', 'failed'] as const)('only clears a %s positive chain result', async state => {
    const saved = storage(), test = rpcFixture(state, saved)
    const quote = await prepareSprDeposit(record, password, '0.01', signal(), test.rpc)
    const pending = await submitSprDeposit({ quote, record, passphrase: password, signal: signal(), rpc: test.rpc,
      storage: saved, locks, onPending: () => {} })
    const status = await observeSprDeposit(pending, test.rpc)
    expect(status).toBe(state)
    expect(test.methods).not.toContain('getTransaction')
    clearSettledSprDeposit(saved, pending, status)
    expect(readSprDepositPending(saved)).toBeNull()
  }, 90_000)
})
