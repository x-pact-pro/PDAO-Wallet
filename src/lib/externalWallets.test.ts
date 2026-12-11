import { getPublicKeyAsync, signAsync, verifyAsync } from '@noble/ed25519'
import { SolanaSignTransaction, type SolanaSignTransactionMethod, type SolanaTransactionVersion } from '@solana/wallet-standard-features'
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type Blockhash } from '@solana/web3.js'
import { getWallets } from '@wallet-standard/app'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectInput, type StandardEventsChangeProperties, type StandardEventsListeners } from '@wallet-standard/features'
import bs58 from 'bs58'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectEmbeddedWallet, disconnectEmbeddedWallet, subscribeToEmbeddedWalletChanges } from './embeddedWallet'
import { connectEvmWallet, connectEvmWalletAccounts, connectSolanaWallet, connectSolanaWalletAccounts, createExternalWalletSessions, discoverEvmWallets, disconnectSolanaWallet, getExistingEvmAccount, getWalletProviderId, onSolanaWalletsChanged, signWithExternalSolanaWallet, subscribeToStandardAccountChanges, type ConnectedExternalWallet, type Eip1193Provider, type EvmProviderOption } from './externalWallets'

const mainnet = ['solana:mainnet'] as const
const devnet = ['solana:devnet'] as const
const icon = 'data:image/png;base64,AA=='
const emptySignature = new Uint8Array(64)
const seed = (value: number) => new Uint8Array(32).fill(value)
const solanaAccount = async (value: number, chains: WalletAccount['chains'] = mainnet): Promise<WalletAccount> => {
  const publicKey = await getPublicKeyAsync(seed(value))
  return { address: bs58.encode(publicKey), chains, publicKey, features: [SolanaSignTransaction] }
}

function standardFixture(accounts: Wallet['accounts'], options: {
  chains?: Wallet['chains']; sign?: SolanaSignTransactionMethod; versions?: readonly SolanaTransactionVersion[]
} = {}) {
  let currentAccounts = accounts
  let currentChains = options.chains ?? mainnet
  const callbacks = new Set<StandardEventsListeners['change']>()
  const emit = (change: StandardEventsChangeProperties) => {
    currentAccounts = change.accounts ?? currentAccounts
    currentChains = change.chains ?? currentChains
    for (const listener of callbacks) listener(change)
  }
  const connect = vi.fn(async (_input?: StandardConnectInput) => ({ accounts: currentAccounts }))
  const disconnect = vi.fn(async () => emit({ accounts: [] }))
  const sign = vi.fn<SolanaSignTransactionMethod>(options.sign ?? (async () => []))
  const wallet: Wallet = {
    version: '1.0.0', name: 'Fixture Wallet', icon,
    get chains() { return currentChains }, get accounts() { return currentAccounts },
    features: {
      [StandardConnect]: { version: '1.0.0', connect },
      [StandardDisconnect]: { version: '1.0.0', disconnect },
      [StandardEvents]: {
        version: '1.0.0',
        on(_event: 'change', listener: StandardEventsListeners['change']) {
          callbacks.add(listener)
          return () => { callbacks.delete(listener) }
        },
      },
      [SolanaSignTransaction]: { version: '1.0.0', supportedTransactionVersions: options.versions ?? ['legacy', 0], signTransaction: sign },
    },
  }
  return { wallet, connect, disconnect, sign, emit, callbacks }
}

const addressA = '0x00000000000000000000000000000000000000AA'
const addressB = '0x00000000000000000000000000000000000000Bb'

function evmFixture(initialAccounts: unknown = [addressA]) {
  const callbacks = new Map<string, Set<(...args: unknown[]) => void>>()
  let accounts = initialAccounts
  let chain: unknown = '0x1'
  const provider = {
    request: vi.fn<Eip1193Provider['request']>(async ({ method }) => {
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return accounts
      if (method === 'eth_chainId') return chain
      throw new Error(`Unexpected fixture method ${method}`)
    }),
    on(event: string, listener: (...args: unknown[]) => void) {
      const listeners = callbacks.get(event) ?? new Set()
      listeners.add(listener)
      callbacks.set(event, listeners)
    },
    removeListener(event: string, listener: (...args: unknown[]) => void) { callbacks.get(event)?.delete(listener) },
  } satisfies Eip1193Provider
  const option: EvmProviderOption = { provider, info: { uuid: 'fixture-uuid', rdns: 'fixture.example', name: 'Fixture EVM', icon } }
  const emit = (event: string, data?: unknown) => {
    if (event === 'accountsChanged') accounts = data
    if (event === 'chainChanged') chain = data
    for (const listener of callbacks.get(event) ?? []) listener(data)
  }
  return { option, provider, callbacks, emit }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Fixture promise is unavailable') }
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const toBytes = (text: string) => Uint8Array.from(Buffer.from(text, 'base64'))

afterEach(() => { vi.unstubAllGlobals() })

it('selects mainnet by default, allows explicit devnet and passes through silent connect and disconnect', async () => {
  const account = await solanaAccount(1, devnet)
  const fixture = standardFixture([account], { chains: devnet })
  await expect(connectSolanaWallet(fixture.wallet)).rejects.toThrow('solana:mainnet')
  expect(fixture.connect).not.toHaveBeenCalled()
  await expect(connectSolanaWallet(fixture.wallet, { silent: true, authorizedNetworks: { mainnet: false, devnet: true } })).resolves.toMatchObject({ solanaChain: 'solana:devnet', account })
  expect(fixture.connect).toHaveBeenLastCalledWith({ silent: true })
  await disconnectSolanaWallet(fixture.wallet)
  expect(fixture.disconnect).toHaveBeenCalledOnce()
})

it('uses partial Standard change properties in order and detaches after unsubscribe', async () => {
  const a = await solanaAccount(1)
  const b = await solanaAccount(2)
  const fixture = standardFixture([a])
  const listener = vi.fn<(account: WalletAccount | null) => void>()
  const stop = subscribeToStandardAccountChanges(fixture.wallet, listener)
  await Promise.resolve()
  fixture.emit({ features: {} })
  fixture.emit({ accounts: [b] })
  fixture.emit({ chains: devnet })
  fixture.emit({ chains: mainnet })
  fixture.emit({ accounts: [] })
  stop()
  fixture.emit({ accounts: [a] })
  expect(listener.mock.calls).toEqual([[a], [b], [null], [b], [null]])
  expect(fixture.callbacks.size).toBe(0)
})

it('observes Standard registry registration and unregistration separately from session events', () => {
  vi.stubGlobal('window', new EventTarget())
  const { wallet } = standardFixture([])
  const listener = vi.fn<(wallets: readonly Wallet[]) => void>()
  const stop = onSolanaWalletsChanged(listener)
  const unregister = getWallets().register(wallet)
  expect(listener.mock.lastCall?.[0]).toContain(wallet)
  unregister()
  expect(listener.mock.lastCall?.[0]).not.toContain(wallet)
  stop()
})

it('keys sessions by wallet object and requires explicit reconnect after revocation', async () => {
  const a = await solanaAccount(1)
  const b = await solanaAccount(2)
  const first = standardFixture([a])
  const second = standardFixture([a])
  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const sessions = createExternalWalletSessions(listener)
  const original = await connectSolanaWallet(first.wallet)
  const other = await connectSolanaWallet(second.wallet)
  expect(original.id).not.toBe(other.id)
  sessions.add(original)
  sessions.add(other)
  first.emit({ accounts: [b] })
  expect(listener.mock.lastCall?.[0].map(wallet => wallet.address)).toEqual([b.address, a.address])
  first.emit({ chains: devnet })
  first.emit({ chains: mainnet })
  expect(listener.mock.lastCall?.[0]).toEqual([other])
  expect(first.callbacks.size).toBe(0)
  sessions.dispose()
  expect(second.callbacks.size).toBe(0)
})

it('keeps every user-authorized Solana account in the portfolio session', async () => {
  const a = await solanaAccount(31)
  const b = await solanaAccount(32)
  const fixture = standardFixture([a, b])
  const connected = await connectSolanaWalletAccounts(fixture.wallet)
  expect(connected.map(wallet => wallet.address)).toEqual([a.address, b.address])

  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const sessions = createExternalWalletSessions(listener)
  sessions.addMany(connected)
  await Promise.resolve()
  expect(listener.mock.lastCall?.[0].map(wallet => wallet.address)).toEqual([a.address, b.address])

  fixture.emit({ accounts: [b] })
  expect(listener.mock.lastCall?.[0].map(wallet => wallet.address)).toEqual([b.address])
  sessions.dispose()
})

it('dedupes injected objects across fallback and announcements, preserving independent providers with colliding metadata', () => {
  const first = evmFixture()
  const second = evmFixture()
  const window = Object.assign(new EventTarget(), { ethereum: first.provider })
  vi.stubGlobal('window', window)
  const options = new Map<Eip1193Provider, EvmProviderOption>()
  const listener = vi.fn((option: EvmProviderOption) => { options.set(option.provider, option) })
  const announce = (detail: EvmProviderOption) => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
  const discovery = discoverEvmWallets(listener)
  const id = getWalletProviderId(first.provider)
  expect(options.get(first.provider)?.info.name).toBe('Injected Wallet')
  announce(first.option)
  announce(first.option)
  announce(second.option)
  discovery.refresh()
  expect(listener).toHaveBeenCalledTimes(3)
  expect([...options.values()]).toEqual([first.option, second.option])
  expect(getWalletProviderId(first.provider)).toBe(id)
  expect(getWalletProviderId(second.provider)).not.toBe(id)
  discovery.dispose()
  announce(evmFixture().option)
  discovery.refresh()
  expect(listener).toHaveBeenCalledTimes(3)
  expect(first.provider.request).not.toHaveBeenCalled()
})

it('dedupes a synchronous announcement before fallback without losing its metadata', () => {
  const { provider, option } = evmFixture()
  const window = Object.assign(new EventTarget(), { ethereum: provider })
  vi.stubGlobal('window', window)
  window.addEventListener('eip6963:requestProvider', () => {
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: option }))
  })
  const listener = vi.fn<(option: EvmProviderOption) => void>()
  const discovery = discoverEvmWallets(listener)
  expect(listener.mock.calls).toEqual([[option]])
  discovery.dispose()
})

it('picks up late legacy injection and enumerates individual providers behind a shared wrapper', () => {
  const first = evmFixture()
  const second = evmFixture()
  const window = new EventTarget()
  vi.stubGlobal('window', window)
  const listener = vi.fn<(option: EvmProviderOption) => void>()
  const discovery = discoverEvmWallets(listener)
  expect(listener).not.toHaveBeenCalled()
  Object.assign(window, { ethereum: { request: first.provider.request, providers: [null, first.provider, second.provider, first.provider] } })
  window.dispatchEvent(new Event('ethereum#initialized'))
  window.dispatchEvent(new Event('focus'))
  expect(listener.mock.calls.map(([option]) => option.provider)).toEqual([first.provider, second.provider])
  expect(first.provider.request).not.toHaveBeenCalled()
  discovery.dispose()
})

it('keeps a provider discoverable without loading its remote icon', () => {
  const { option } = evmFixture()
  const window = new EventTarget()
  vi.stubGlobal('window', window)
  const listener = vi.fn<(option: EvmProviderOption) => void>()
  const discovery = discoverEvmWallets(listener)
  window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
    detail: { ...option, info: { ...option.info, icon: 'https://fixture.invalid/icon.png' } },
  }))
  expect(listener).toHaveBeenCalledWith({ ...option, info: { ...option.info, icon: '' } })
  discovery.dispose()
})

it('surfaces provider cancellation as a retryable error and requests accounts again only on retry', async () => {
  const { option, provider } = evmFixture()
  provider.request.mockRejectedValueOnce({ code: 4001, message: 'User denied' })
  await expect(connectEvmWallet(option)).rejects.toThrow('connection was declined or cancelled')
  expect(provider.request).toHaveBeenCalledTimes(1)
  await expect(connectEvmWallet(option)).resolves.toMatchObject({ address: addressA })
})

it('rejects a Solana account with mismatched public key and exposes nested MWA cancellation', async () => {
  const account = await solanaAccount(1)
  const mismatch = { ...account, publicKey: (await solanaAccount(2)).publicKey }
  const fixture = standardFixture([mismatch, account])
  fixture.connect.mockRejectedValueOnce(new Error('SDK encapsulated error', {
    cause: new Error('Inner SDK error', { cause: { code: 'ERROR_ASSOCIATION_CANCELLED' } }),
  }))
  await expect(connectSolanaWallet(fixture.wallet)).rejects.toThrow('connection was declined or cancelled')
  await expect(connectSolanaWallet(fixture.wallet)).resolves.toMatchObject({ account })
})

it('keeps native Android identity recovery inside the app', async () => {
  const fixture = standardFixture([])
  fixture.connect.mockRejectedValueOnce({ code: 'ERROR_ANDROID_IDENTITY' })
  await expect(connectSolanaWallet(fixture.wallet)).rejects.toThrow(
    'requires verification of this Android app. Try another installed Solana wallet or watch a public address.',
  )
  fixture.connect.mockRejectedValueOnce({ name: 'SolanaMobileWalletAdapterProtocolError', code: -100 })
  await expect(connectSolanaWallet(fixture.wallet)).rejects.toThrow('Choose another detected wallet or watch a public address.')
})

it('accepts valid EVM RPC responses, preserves address display and rejects malformed chain IDs', async () => {
  const { option, provider, emit } = evmFixture()
  expect(await getExistingEvmAccount(option)).toMatchObject({ address: addressA, chainId: '0x1' })
  expect(provider.request).not.toHaveBeenCalledWith({ method: 'eth_requestAccounts' })
  const initial = await connectEvmWallet(option)
  emit('accountsChanged', [addressA.toLowerCase()])
  emit('chainChanged', '0x000A')
  expect(await connectEvmWallet(option)).toMatchObject({ id: initial.id, chainId: '0xa' })
  emit('chainChanged', {})
  await expect(connectEvmWallet(option)).rejects.toThrow('valid EVM chain ID')
  await expect(getExistingEvmAccount(option)).resolves.toBeNull()
})

it('keeps every EVM account returned by the wallet and follows account changes', async () => {
  const { option, provider, emit } = evmFixture([addressA, addressB, addressA.toLowerCase()])
  const connected = await connectEvmWalletAccounts(option)
  expect(connected.map(wallet => wallet.address)).toEqual([addressA, addressB])

  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const sessions = createExternalWalletSessions(listener)
  sessions.addMany(connected)
  expect(listener.mock.lastCall?.[0].map(wallet => wallet.address)).toEqual([addressA, addressB])
  emit('accountsChanged', [addressB])
  expect(listener.mock.lastCall?.[0].map(wallet => wallet.address)).toEqual([addressB])
  sessions.dispose()
  expect(provider.removeListener).toBeDefined()
})

it('handles injected events, stale reads, explicit detach and rediscovery without reconnecting', async () => {
  const { option, provider, callbacks, emit } = evmFixture()
  const initial = await connectEvmWallet(option)
  const pending = deferred<unknown>()
  provider.request.mockImplementation(({ method }) => method === 'eth_accounts' ? pending.promise : Promise.resolve('0x1'))
  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const sessions = createExternalWalletSessions(listener)
  sessions.add(initial)
  emit('accountsChanged', [addressB])
  emit('chainChanged', '0xa')
  pending.resolve([addressA])
  await settle()
  expect(listener.mock.lastCall?.[0][0]).toMatchObject({ chainId: '0xa', address: addressB })
  sessions.remove(provider)
  emit('accountsChanged', [addressA])
  expect(listener.mock.lastCall?.[0]).toEqual([])
  expect([...callbacks.values()].every(listeners => !listeners.size)).toBe(true)
  const window = Object.assign(new EventTarget(), { ethereum: provider })
  vi.stubGlobal('window', window)
  provider.request.mockClear()
  const discovery = discoverEvmWallets(() => {})
  expect(provider.request).not.toHaveBeenCalled()
  discovery.dispose()
  sessions.dispose()
})

it.each(['disconnect', 'accountsChanged', 'chainChanged'] as const)('detaches and cannot resurrect a revoked injected session after %s', async event => {
  const { option, provider, emit } = evmFixture()
  const initial = await connectEvmWallet(option)
  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const sessions = createExternalWalletSessions(listener)
  sessions.add(initial)
  emit(event, event === 'accountsChanged' ? [] : undefined)
  await settle()
  emit('accountsChanged', [addressB])
  expect(listener.mock.lastCall?.[0]).toEqual([])
  sessions.dispose()
  expect(provider.request).toHaveBeenCalledWith({ method: 'eth_requestAccounts' })
})

async function transactionFixture(version: 'legacy' | 'v0', sponsor: 'signed' | 'empty' | 'invalid' = 'signed') {
  const payer = await solanaAccount(1)
  const user = await solanaAccount(2)
  const rehash = 'SysvarRent111111111111111111111111111111111' as Blockhash
  const message = new TransactionMessage({
    payerKey: new PublicKey(payer.address), recentBlockhash: rehash,
    instructions: [new TransactionInstruction({ programId: new PublicKey('11111111111111111111111111111111'), keys: [
      { pubkey: new PublicKey(user.address), isSigner: true, isWritable: false },
    ], data: new Uint8Array() })],
  })
  const transaction = new VersionedTransaction(version === 'legacy' ? message.compileToLegacyMessage() : message.compileToV0Message())
  if (sponsor === 'signed') transaction.signatures[0] = await signAsync(transaction.message.serialize(), seed(1))
  if (sponsor === 'invalid') transaction.signatures[0] = new Uint8Array(64).fill(7)
  const prepared = { transactionBase64: toBase64(transaction.serialize()), version, requiredSigners: [payer.address, user.address] }
  return { payer, user, transaction, prepared }
}

it('can select and sign with an authorized Solana account after the first account', async () => {
  const { payer, user, prepared } = await transactionFixture('v0')
  const fixture = standardFixture([payer, user], {
    sign: async ({ transaction, account }) => {
      const tx = VersionedTransaction.deserialize(transaction)
      const index = account.address === payer.address ? 0 : account.address === user.address ? 1 : -1
      if (index < 0) throw new Error('Unexpected signer account.')
      tx.signatures[index] = await signAsync(tx.message.serialize(), seed(index + 1))
      return [{ signedTransaction: tx.serialize() }]
    },
  })
  const accounts = await connectSolanaWalletAccounts(fixture.wallet)
  expect(accounts).toHaveLength(2)
  const signed = await signWithExternalSolanaWallet(accounts[1], prepared)
  const transaction = VersionedTransaction.deserialize(toBytes(signed))
  expect(transaction.signatures.every(signature => signature.some(byte => byte !== 0))).toBe(true)
  expect(fixture.sign).toHaveBeenCalledOnce()
})

const signUser: SolanaSignTransactionMethod = async ({ transaction }) => {
  const wire = VersionedTransaction.deserialize(transaction)
  wire.signatures[1] = await signAsync(wire.message.serialize(), seed(2))
  return [{ signedTransaction: wire.serialize() }]
}

describe.each(['legacy', 'v0'] as const)('%s transaction signing', version => {
  it.each(['signed', 'empty'] as const)('verifies the connected signature and preserves the %s sponsor slot', async sponsor => {
    const { user, transaction, prepared } = await transactionFixture(version, sponsor)
    const { wallet, sign } = standardFixture([user], { sign: signUser })
    const signed = await signWithExternalSolanaWallet(await connectSolanaWallet(wallet), prepared)
    const wire = VersionedTransaction.deserialize(toBytes(signed))
    expect(wire.message.serialize()).toEqual(transaction.message.serialize())
    expect(wire.signatures[0]).toEqual(transaction.signatures[0])
    expect(wire.signatures[1]).toEqual(await signAsync(wire.message.serialize(), seed(2)))
    expect(sign).toHaveBeenCalledWith({ account: user, transaction: toBytes(prepared.transactionBase64), chain: 'solana:mainnet' })
  })

  it.each(['forged', 'empty', 'sponsor removed', 'message changed'] as const)('rejects wallet response with %s', async mutation => {
    const { user, prepared } = await transactionFixture(version)
    const { wallet } = standardFixture([user], { sign: async input => {
      const [output] = await signUser(input)
      const wire = VersionedTransaction.deserialize(output.signedTransaction)
      if (mutation === 'forged') wire.signatures[1] = new Uint8Array(64).fill(1)
      if (mutation === 'empty') wire.signatures[1] = emptySignature
      if (mutation === 'sponsor removed') wire.signatures[0] = emptySignature
      if (mutation === 'message changed' && wire.message.version !== 1) {
        wire.message.recentBlockhash = '11111111111111111111111111111111' as Blockhash
      }
      return [{ signedTransaction: wire.serialize() }]
    } })
    await expect(signWithExternalSolanaWallet(await connectSolanaWallet(wallet), prepared)).rejects.toThrow(/invalid signature|signature slot|changed the transaction/)
  })

  it('rejects malformed review, version, prior signature and stale authorization before asking the wallet', async () => {
    const { user, prepared } = await transactionFixture(version, 'invalid')
    const { wallet, sign, emit } = standardFixture([user], { sign: signUser })
    const connected = await connectSolanaWallet(wallet)
    await expect(signWithExternalSolanaWallet(connected, { ...prepared, requiredSigners: [user.address] })).rejects.toThrow('signer set')
    await expect(signWithExternalSolanaWallet(connected, { ...prepared, requiredSigners: [...prepared.requiredSigners, user.address] })).rejects.toThrow('signer set')
    await expect(signWithExternalSolanaWallet(connected, { ...prepared, version: version === 'legacy' ? 'v0' : 'legacy' })).rejects.toThrow('version or wire encoding')
    await expect(signWithExternalSolanaWallet(connected, prepared)).rejects.toThrow('prepared Solana transaction contains an invalid signature')
    emit({ chains: devnet })
    await expect(signWithExternalSolanaWallet(connected, (await transactionFixture(version)).prepared)).rejects.toThrow('no longer authorized')
    expect(sign).not.toHaveBeenCalled()
  })
})

it('allows a caller-approved transaction modification while preserving signer identity and verifying the returned signature', async () => {
  const { user, prepared } = await transactionFixture('legacy', 'empty')
  const fixture = standardFixture([user], { sign: async ({ transaction }) => {
    const wire = VersionedTransaction.deserialize(transaction)
    wire.message.recentBlockhash = bs58.encode(new Uint8Array(32).fill(88)) as Blockhash
    wire.signatures[1] = await signAsync(wire.message.serialize(), seed(2))
    return [{ signedTransaction: wire.serialize() }]
  } })
  const connected = await connectSolanaWallet(fixture.wallet)
  await expect(signWithExternalSolanaWallet(connected, prepared)).rejects.toThrow('changed the transaction')
  const signed = await signWithExternalSolanaWallet(connected, { ...prepared, allowWalletTransactionChanges: true })
  const wire = VersionedTransaction.deserialize(toBytes(signed))
  expect(wire.message.recentBlockhash).toBe(bs58.encode(new Uint8Array(32).fill(88)))
  expect(await verifyAsync(wire.signatures[1], new Uint8Array(wire.message.serialize()), new Uint8Array(user.publicKey), { zip215: false })).toBe(true)
})

it('enforces wallet version negotiation and detects revocation during the approval prompt', async () => {
  const { user, prepared } = await transactionFixture('v0')
  const legacy = standardFixture([user], { versions: ['legacy'] })
  await expect(signWithExternalSolanaWallet(await connectSolanaWallet(legacy.wallet), prepared)).rejects.toThrow('cannot sign v0')
  const approval = deferred<void>()
  const prompted = deferred<void>()
  const fixture = standardFixture([user], { sign: async input => {
    prompted.resolve()
    await approval.promise
    return signUser(input)
  } })
  const signing = signWithExternalSolanaWallet(await connectSolanaWallet(fixture.wallet), prepared)
  await prompted.promise
  fixture.emit({ accounts: [] })
  fixture.emit({ accounts: [user] })
  approval.resolve()
  await expect(signing).rejects.toThrow('changed during signing')
  expect(fixture.callbacks.size).toBe(0)
})

const modal = vi.hoisted(() => ({ create: vi.fn<() => object>() }))
vi.mock('@web3auth/modal', () => ({
  Web3Auth: class { constructor() { return modal.create() } },
  WEB3AUTH_NETWORK: { SAPPHIRE_MAINNET: 'fixture-mainnet' },
}))

it('watches embedded provider replacement, invalidates pending reads on disconnect, and logs out the SDK', async () => {
  const standard = standardFixture([await solanaAccount(1)])
  const first = evmFixture()
  const second = evmFixture()
  type ConnectionFixture = { ethereumProvider: Eip1193Provider; solanaWallet: Wallet | null }
  type EmbeddedEvents = { connection_updated: (connection: ConnectionFixture) => void; disconnected: () => void }
  const listeners: { [K in keyof EmbeddedEvents]: Set<EmbeddedEvents[K]> } = { connection_updated: new Set(), disconnected: new Set() }
  let current: ConnectionFixture | null = { ethereumProvider: first.provider, solanaWallet: standard.wallet }
  const sdk = {
    get connection() { return current },
    init: vi.fn(async () => {}),
    connect: vi.fn(async () => current),
    logout: vi.fn(async () => { current = null; listeners.disconnected.forEach(listener => listener()) }),
    on<E extends keyof EmbeddedEvents>(event: E, listener: EmbeddedEvents[E]) { listeners[event].add(listener) },
    removeListener<E extends keyof EmbeddedEvents>(event: E, listener: EmbeddedEvents[E]) { listeners[event].delete(listener) },
  }
  modal.create.mockReturnValue(sdk)
  vi.stubGlobal('window', { PDAO_CONFIG: { web3auth: { enabled: true, clientId: 'fixture-client' } } })
  const initial = await connectEmbeddedWallet()
  expect(initial.map(wallet => wallet.chain)).toEqual(['solana', 'evm'])
  expect(initial.every(wallet => wallet.id.startsWith('embedded:'))).toBe(true)
  const listener = vi.fn<(wallets: ConnectedExternalWallet[]) => void>()
  const stop = subscribeToEmbeddedWalletChanges(listener, initial)
  current = { ethereumProvider: second.provider, solanaWallet: null }
  listeners.connection_updated.forEach(callback => callback(current!))
  await settle()
  expect(listener.mock.lastCall?.[0][0]).toMatchObject({ chain: 'evm', provider: second.provider })
  const stale = deferred<unknown>()
  first.provider.request.mockReturnValueOnce(stale.promise)
  current = { ethereumProvider: first.provider, solanaWallet: null }
  listeners.connection_updated.forEach(callback => callback(current!))
  await disconnectEmbeddedWallet()
  stale.resolve([addressA])
  await settle()
  expect(listener.mock.lastCall?.[0]).toEqual([])
  expect(sdk.logout).toHaveBeenCalledWith({ cleanup: true })
  stop()
  expect(listeners.connection_updated.size + listeners.disconnected.size).toBe(0)
})
