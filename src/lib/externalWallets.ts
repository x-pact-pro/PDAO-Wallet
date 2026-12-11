import { verifyAsync } from '@noble/ed25519'
import { VersionedTransaction } from '@solana/web3.js'
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from '@solana/wallet-standard-features'
import { getWallets } from '@wallet-standard/app'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from '@wallet-standard/features'
import bs58 from 'bs58'

type Eip1193Event = 'accountsChanged' | 'chainChanged' | 'disconnect'
export type Eip1193Provider = {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>
  on?(event: string, listener: (...args: unknown[]) => void): void
  removeListener?(event: string, listener: (...args: unknown[]) => void): void
}

export type EvmProviderInfo = { uuid: string; name: string; icon: string; rdns: string }
export type EvmProviderOption = { info: EvmProviderInfo; provider: Eip1193Provider }
export type EvmWalletDiscovery = { refresh: () => void; dispose: () => void }
type SolanaNetwork = 'mainnet' | 'devnet' | 'testnet'
type SolanaChain = `solana:${SolanaNetwork}`
type SolanaConnection = {
  id: string; chain: 'solana'; name: string; address: string; icon: string; wallet: Wallet; account: WalletAccount
  solanaChain?: SolanaChain
}
type EvmConnection = { id: string; chain: 'evm'; name: string; address: string; icon: string; chainId: string; provider: Eip1193Provider }
export type ConnectedExternalWallet = SolanaConnection | EvmConnection

export function canSignMainnetSwap(connection: ConnectedExternalWallet): connection is SolanaConnection {
  if (connection.chain !== 'solana' || (connection.solanaChain ?? 'solana:mainnet') !== 'solana:mainnet') return false
  const wallet = connection.wallet
  const feature = wallet.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction] | undefined
  return typeof feature?.signTransaction === 'function' && feature.supportedTransactionVersions?.includes(0) &&
    wallet.chains.includes('solana:mainnet') && wallet.accounts.some(account => account.address === connection.address &&
      account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignTransaction))
}

const providerIds = new WeakMap<object, string>()
let providerSequence = 0

export function getWalletProviderId(provider: Wallet | Eip1193Provider): string {
  let id = providerIds.get(provider)
  if (!id) {
    id = `provider-${++providerSequence}`
    providerIds.set(provider, id)
  }
  return id
}

export function getExternalWalletProvider(wallet: ConnectedExternalWallet): Wallet | Eip1193Provider {
  return wallet.chain === 'solana' ? wallet.wallet : wallet.provider
}

export function discoverSolanaWallets(): readonly Wallet[] {
  return getWallets().get()
}

export function onSolanaWalletsChanged(listener: (wallets: readonly Wallet[]) => void): () => void {
  const wallets = getWallets()
  const offRegister = wallets.on('register', () => listener(wallets.get()))
  const offUnregister = wallets.on('unregister', () => listener(wallets.get()))
  return () => {
    offRegister()
    offUnregister()
  }
}

function accountsOnChain(accounts: Wallet['accounts'], chains: Wallet['chains'], chain: SolanaChain): WalletAccount[] {
  if (!chains.includes(chain) || !Array.isArray(accounts)) return []
  const seen = new Set<string>()
  return accounts.filter(account => {
    if (!account?.chains?.includes(chain) || !(account.publicKey instanceof Uint8Array) ||
        account.publicKey.length !== 32 || bs58.encode(account.publicKey) !== account.address || seen.has(account.address)) return false
    seen.add(account.address)
    return true
  })
}

function connectionError(error: unknown, name: string): Error {
  let cause = error
  for (let depth = 0; depth < 5 && cause && typeof cause === 'object'; depth++) {
    const { code, name: kind, cause: nested } = cause as { code?: unknown; name?: unknown; cause?: unknown }
    if (code === 4001 || code === 'ERROR_ASSOCIATION_CANCELLED' ||
        (kind === 'SolanaMobileWalletAdapterProtocolError' && code === -1)) {
      return new Error(`${name} connection was declined or cancelled. You can try again.`, { cause: error })
    }
    if (code === -32002 || code === 'ERROR_ASSOCIATION_PENDING') return new Error(`${name} already has a pending request. Open the wallet to approve or cancel it.`, { cause: error })
    if (code === 4100) return new Error(`${name} did not grant this app account access. Review permissions in the wallet and try again.`, { cause: error })
    if (code === 4900 || code === 4901) return new Error(`${name} is disconnected. Open the wallet and try again.`, { cause: error })
    if (code === 'ERROR_ANDROID_IDENTITY') {
      return new Error(`${name} requires verification of this Android app. Try another installed Solana wallet or watch a public address.`, { cause: error })
    }
    if (kind === 'SolanaMobileWalletAdapterProtocolError' && code === -100) {
      return new Error(`${name} requires app identity verification. Choose another detected wallet or watch a public address.`, { cause: error })
    }
    if (code === 'ERROR_WALLET_NOT_FOUND' || code === 'ERROR_SESSION_TIMEOUT' || code === 'ERROR_SESSION_CLOSED') {
      return new Error(`${name} could not complete pairing. Unlock a compatible wallet and try again.`, { cause: error })
    }
    if (code === 'ERROR_LOOPBACK_ACCESS_BLOCKED') {
      return new Error('Allow local network access in this browser to connect your Solana mobile wallet.', { cause: error })
    }
    cause = nested
  }
  return new Error(`Could not connect ${name}. Open the wallet and try again.`, { cause: error })
}

export function subscribeToStandardAccountChanges(
  wallet: Wallet,
  listener: (account: WalletAccount | null) => void,
  chain: SolanaChain = 'solana:mainnet',
): () => void {
  return subscribeToStandardAccountsChanges(wallet, accounts => listener(accounts[0] ?? null), chain)
}

export function subscribeToStandardAccountsChanges(
  wallet: Wallet,
  listener: (accounts: WalletAccount[]) => void,
  chain: SolanaChain = 'solana:mainnet',
): () => void {
  const events = wallet.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents] | undefined
  let { accounts, chains } = wallet
  let active = true
  const off = typeof events?.on === 'function' ? events.on('change', change => {
    accounts = change.accounts ?? accounts
    chains = change.chains ?? chains
    if (active && (change.accounts !== undefined || change.chains !== undefined)) {
      listener(accountsOnChain(accounts, chains, chain))
    }
  }) : undefined
  queueMicrotask(() => { if (active) listener(accountsOnChain(accounts, chains, chain)) })
  return () => { active = false; off?.() }
}

export async function connectSolanaWalletAccounts(
  wallet: Wallet,
  options?: boolean | { silent?: boolean; authorizedNetworks?: Partial<Record<SolanaNetwork, boolean>> },
): Promise<SolanaConnection[]> {
  const connect = wallet.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect] | undefined
  if (typeof connect?.connect !== 'function') {
    throw new Error(`${wallet.name} does not expose the standard wallet connection feature.`)
  }
  const { silent, authorizedNetworks } = typeof options === 'boolean' ? { silent: options, authorizedNetworks: undefined } : options ?? {}
  const requested: SolanaChain[] = []
  if (authorizedNetworks?.mainnet !== false) requested.push('solana:mainnet')
  if (authorizedNetworks?.devnet) requested.push('solana:devnet')
  if (authorizedNetworks?.testnet) requested.push('solana:testnet')
  const available = requested.filter(chain => wallet.chains.includes(chain))
  if (!available.length) {
    throw new Error(`${wallet.name} does not support ${requested.join(', ') || 'an enabled Solana network'}.`)
  }
  let accounts: Wallet['accounts']
  try {
    ({ accounts } = await connect.connect(silent ? { silent: true } : {}))
  } catch (error) {
    throw connectionError(error, wallet.name)
  }
  for (const chain of available) {
    const authorized = accountsOnChain(accounts, wallet.chains, chain)
    if (authorized.length) {
      return authorized.map(account => withSolanaAccount({ name: wallet.name, icon: wallet.icon, wallet, solanaChain: chain }, account))
    }
  }
  throw new Error(`${wallet.name} did not authorize a Solana account on ${requested.join(', ') || 'an enabled network'}.`)
}

export async function connectSolanaWallet(
  wallet: Wallet,
  options?: boolean | { silent?: boolean; authorizedNetworks?: Partial<Record<SolanaNetwork, boolean>> },
): Promise<SolanaConnection> {
  return (await connectSolanaWalletAccounts(wallet, options))[0]
}

function withSolanaAccount(connection: Pick<SolanaConnection, 'wallet' | 'name' | 'icon' | 'solanaChain'> & { id?: string }, account: WalletAccount): SolanaConnection {
  const prefix = connection.id?.startsWith('embedded:') ? 'embedded:' : ''
  return {
    ...connection, chain: 'solana', account, address: account.address,
    id: `${prefix}solana:${getWalletProviderId(connection.wallet)}:${account.address}`,
    icon: account.icon ?? connection.wallet.icon,
  }
}

export async function disconnectSolanaWallet(wallet: Wallet): Promise<void> {
  const disconnect = wallet.features[StandardDisconnect] as StandardDisconnectFeature[typeof StandardDisconnect] | undefined
  if (typeof disconnect?.disconnect === 'function') await disconnect.disconnect()
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}

function sameBytes(left: Uint8Array, right: ArrayLike<number>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function readTransaction(wire: Uint8Array, version: 'legacy' | 0) {
  const transaction = VersionedTransaction.deserialize(wire)
  if (transaction.version !== version || !sameBytes(transaction.serialize(), wire)) {
    throw new Error('The Solana transaction has an unexpected version or wire encoding.')
  }
  return {
    signatures: transaction.signatures,
    signers: transaction.message.staticAccountKeys.slice(0, transaction.signatures.length),
    message: transaction.message.serialize(),
  }
}

const hasSignature = (signature: Uint8Array) => signature.some(byte => byte !== 0)

export async function signWithExternalSolanaWallet(
  connected: SolanaConnection,
  prepared: { transactionBase64: string; version: 'legacy' | 'v0'; requiredSigners: readonly string[]; allowWalletTransactionChanges?: boolean },
): Promise<string> {
  const { wallet } = connected
  const feature = wallet.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction] | undefined
  const chain = connected.solanaChain ?? 'solana:mainnet'
  const version = prepared.version === 'legacy' ? 'legacy' : 0
  if (typeof feature?.signTransaction !== 'function' || !feature.supportedTransactionVersions?.includes(version)) {
    throw new Error(`${connected.name} cannot sign ${prepared.version} Solana transactions through Wallet Standard.`)
  }

  const encoded = prepared.transactionBase64.trim()
  const wire = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
  if (encodeBase64(wire) !== encoded) throw new Error('The provider transaction is not canonical Base64.')
  const original = readTransaction(wire, version)
  const addresses: string[] = original.signers.map(key => key.toBase58())
  const signerIndex = addresses.indexOf(connected.address)
  const reviewed = new Set(prepared.requiredSigners)
  if (signerIndex < 0 || !reviewed.has(connected.address)) {
    throw new Error('The connected account is not an authorized signer in this provider transaction.')
  }
  if (addresses.length !== original.signatures.length || addresses.length !== new Set(addresses).size ||
      reviewed.size !== addresses.length || reviewed.size !== prepared.requiredSigners.length || !addresses.every(address => reviewed.has(address))) {
    throw new Error('The transaction signer set does not match the provider review.')
  }
  const publicKeys = original.signers.map(key => key.toBytes())
  const signerKey = publicKeys[signerIndex]
  const verify = (signature: Uint8Array, index: number) => verifyAsync(signature, original.message, publicKeys[index], { zip215: false })
  for (const [index, signature] of original.signatures.entries()) {
    if (hasSignature(signature) && !await verify(signature, index)) throw new Error('The prepared Solana transaction contains an invalid signature.')
  }

  const checkAccount = (account: WalletAccount | null | undefined): account is WalletAccount => account?.address === connected.address &&
    sameBytes(signerKey, account.publicKey) && account.features.includes(SolanaSignTransaction)
  const account = accountsOnChain(wallet.accounts, wallet.chains, chain).find(candidate => candidate.address === connected.address)
  if (!checkAccount(account)) throw new Error('The selected Solana account or network is no longer authorized.')
  let authorizationChanged = false
  const unsubscribe = subscribeToStandardAccountsChanges(wallet, next => {
    authorizationChanged ||= !next.some(checkAccount)
  }, chain)
  try {
    const [signed, extra] = await feature.signTransaction({ account, transaction: wire.slice(), chain })
    if (extra || !(signed?.signedTransaction instanceof Uint8Array)) throw new Error(`${connected.name} did not return one signed transaction.`)
    const signedWire = signed.signedTransaction.slice()
    const result = readTransaction(signedWire, version)
    const messageChanged = !sameBytes(original.message, result.message)
    if (messageChanged && !prepared.allowWalletTransactionChanges) throw new Error('The wallet changed the transaction after it was prepared.')
    if (result.signers.length !== original.signers.length || result.signers.some((key, index) => !key.equals(original.signers[index]))) {
      throw new Error('The wallet changed the transaction signer set.')
    }
    if (original.signatures.some((signature, index) => index !== signerIndex && !sameBytes(signature, result.signatures[index]))) {
      throw new Error('The wallet changed another signer’s signature slot.')
    }
    const signature = result.signatures[signerIndex]
    if (!hasSignature(signature) || !await verifyAsync(signature, result.message, result.signers[signerIndex].toBytes(), { zip215: false })) {
      throw new Error('The wallet returned an invalid signature for the selected account.')
    }
    for (const [index, resultSignature] of result.signatures.entries()) {
      if (index !== signerIndex && hasSignature(resultSignature) &&
          !await verifyAsync(resultSignature, result.message, result.signers[index].toBytes(), { zip215: false })) {
        throw new Error('The wallet changed another signer’s signature for the transaction.')
      }
    }
    if (authorizationChanged || !checkAccount(accountsOnChain(wallet.accounts, wallet.chains, chain).find(candidate => candidate.address === connected.address))) {
      throw new Error('The selected Solana account or network changed during signing.')
    }
    return encodeBase64(signedWire)
  } finally {
    unsubscribe()
  }
}

export function discoverEvmWallets(listener: (option: EvmProviderOption) => void): EvmWalletDiscovery {
  const seen = new Map<Eip1193Provider, 'announced' | 'fallback'>()
  let active = true
  const announce = (event: Event) => {
    const detail = (event as CustomEvent<Partial<EvmProviderOption>>).detail
    const { provider, info } = detail ?? {}
    if (!active || typeof provider?.request !== 'function' || typeof info?.uuid !== 'string' || !info.uuid ||
        typeof info.name !== 'string' || !info.name.trim() || typeof info.rdns !== 'string' || seen.get(provider) === 'announced') return
    seen.set(provider, 'announced')
    const icon = typeof info.icon === 'string' && /^data:image\/[\w.+-]+[;,]/i.test(info.icon) ? info.icon : ''
    listener({ provider, info: { uuid: info.uuid, name: info.name, icon, rdns: info.rdns } })
  }
  window.addEventListener('eip6963:announceProvider', announce)

  const readInjected = () => {
    if (!active) return
    const ethereum = (window as Window & { ethereum?: Eip1193Provider & { providers?: unknown } }).ethereum
    const listed = Array.isArray(ethereum?.providers) ? ethereum.providers.filter(isEip1193Provider) : []
    const candidates = [...new Set(listed.length ? listed : isEip1193Provider(ethereum) ? [ethereum] : [])]
    candidates.forEach((provider, index) => {
      if (seen.has(provider)) return
      seen.set(provider, 'fallback')
      const name = candidates.length > 1 ? `Injected Wallet ${index + 1}` : 'Injected Wallet'
      listener({ provider, info: { uuid: getWalletProviderId(provider), name, icon: '', rdns: 'window.ethereum' } })
    })
  }
  const refresh = () => {
    if (!active) return
    window.dispatchEvent(new Event('eip6963:requestProvider'))
    readInjected()
  }
  window.addEventListener('ethereum#initialized', readInjected)
  window.addEventListener('focus', refresh)
  refresh()
  return { refresh, dispose: () => {
    active = false
    window.removeEventListener('eip6963:announceProvider', announce)
    window.removeEventListener('ethereum#initialized', readInjected)
    window.removeEventListener('focus', refresh)
  } }
}

function isEip1193Provider(value: unknown): value is Eip1193Provider {
  return typeof value === 'object' && value !== null && 'request' in value && typeof value.request === 'function'
}

function subscribeEvm(provider: Eip1193Provider, event: Eip1193Event, listener: (...args: unknown[]) => void): () => void {
  if (typeof provider.on !== 'function' || typeof provider.removeListener !== 'function') return () => {}
  let active = true
  const handler = (...args: unknown[]) => { if (active) listener(...args) }
  provider.on(event, handler)
  return () => { active = false; provider.removeListener?.(event, handler) }
}

function evmAccounts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((address): address is string => typeof address === 'string' && /^0x[0-9a-f]{40}$/i.test(address)) : []
}

function uniqueEvmAccounts(value: unknown): string[] {
  const seen = new Set<string>()
  return evmAccounts(value).filter(address => {
    const normalized = address.toLowerCase()
    if (seen.has(normalized)) return false
    seen.add(normalized)
    return true
  })
}

function evmChainId(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) > 0n ? `0x${BigInt(value).toString(16)}` : null
}

export function subscribeToEip1193AccountChanges(provider: Eip1193Provider, listener: (accounts: string[]) => void): () => void {
  return subscribeEvm(provider, 'accountsChanged', accounts => listener(evmAccounts(accounts)))
}

export function subscribeToEip1193ChainChanges(provider: Eip1193Provider, listener: (chainId: string) => void): () => void {
  return subscribeEvm(provider, 'chainChanged', value => {
    const chainId = evmChainId(value)
    if (chainId) listener(chainId)
  })
}

function withEvmAccount(connection: Pick<EvmConnection, 'provider' | 'name' | 'icon'> & { id?: string }, address: string, chainId: string): EvmConnection {
  const prefix = connection.id?.startsWith('embedded:') ? 'embedded:' : ''
  return { ...connection, chain: 'evm', address, chainId, id: `${prefix}evm:${getWalletProviderId(connection.provider)}:${address.toLowerCase()}` }
}

async function readEvmAccounts(option: EvmProviderOption, method: 'eth_accounts' | 'eth_requestAccounts'): Promise<EvmConnection[]> {
  const { provider, info: { name, icon } } = option
  const request = async (rpcMethod: typeof method | 'eth_chainId') => {
    try { return await provider.request({ method: rpcMethod }) } catch (error) { throw connectionError(error, name) }
  }
  const addresses = uniqueEvmAccounts(await request(method))
  if (!addresses.length) throw new Error(`${name} did not authorize a valid EVM account.`)
  const chainId = evmChainId(await request('eth_chainId'))
  if (!chainId) throw new Error(`${name} did not return a valid EVM chain ID.`)
  return addresses.map(address => withEvmAccount({ provider, name, icon }, address, chainId))
}

export function connectEvmWalletAccounts(option: EvmProviderOption): Promise<EvmConnection[]> {
  return readEvmAccounts(option, 'eth_requestAccounts')
}

export async function connectEvmWallet(option: EvmProviderOption): Promise<EvmConnection> {
  return (await connectEvmWalletAccounts(option))[0]
}

export async function getExistingEvmAccount(option: EvmProviderOption): Promise<EvmConnection | null> {
  try { return (await readEvmAccounts(option, 'eth_accounts'))[0] ?? null } catch { return null }
}

export async function getExistingEvmAccounts(option: EvmProviderOption): Promise<EvmConnection[]> {
  try { return await readEvmAccounts(option, 'eth_accounts') } catch { return [] }
}

function watchEvmWallet(wallet: EvmConnection, listener: (wallets: EvmConnection[]) => void): () => void {
  const { provider } = wallet
  let addresses = [wallet.address]
  let chainId: string | null = wallet.chainId
  let sawAccounts = false
  let sawChain = false
  let active = true
  const publish = () => {
    if (active) listener(chainId ? addresses.map(address => withEvmAccount(wallet, address, chainId!)) : [])
  }
  const cleanup = [
    subscribeToEip1193AccountChanges(provider, accounts => {
      sawAccounts = true
      addresses = uniqueEvmAccounts(accounts)
      publish()
    }),
    subscribeEvm(provider, 'chainChanged', value => { sawChain = true; chainId = evmChainId(value); publish() }),
    subscribeEvm(provider, 'disconnect', () => { sawAccounts = true; sawChain = true; addresses = []; publish() }),
  ]
  // Reconcile changes that fell between explicit connect and listener setup. Each event supersedes its own pending read.
  const read = (method: string) => Promise.resolve().then(() => provider.request({ method }))
  void Promise.allSettled([read('eth_accounts'), read('eth_chainId')]).then(([accounts, chain]) => {
    if (!active) return
    if (!sawAccounts) addresses = accounts.status === 'fulfilled'
      ? uniqueEvmAccounts(accounts.value)
      : []
    if (!sawChain) chainId = chain.status === 'fulfilled' ? evmChainId(chain.value) : null
    publish()
  })
  return () => { active = false; cleanup.forEach(off => off()) }
}

export function createExternalWalletSessions(listener: (wallets: ConnectedExternalWallet[]) => void) {
  const sessions = new Map<Wallet | Eip1193Provider, { wallets: ConnectedExternalWallet[]; stop: () => void }>()
  const publish = () => listener(Array.from(sessions.values()).flatMap(session => session.wallets))
  const remove = (provider: Wallet | Eip1193Provider) => {
    const session = sessions.get(provider)
    if (!session) return
    sessions.delete(provider)
    session.stop()
    publish()
  }
  return {
    add(wallet: ConnectedExternalWallet) {
      const provider = getExternalWalletProvider(wallet)
      const existing = sessions.get(provider)
      existing?.stop()
      const session = { wallets: [wallet], stop: () => {} }
      sessions.set(provider, session)
      const update = (next: ConnectedExternalWallet[]) => {
        if (sessions.get(provider) !== session) return
        if (next.length) { session.wallets = next; publish() } else remove(provider)
      }
      session.stop = wallet.chain === 'solana'
        ? subscribeToStandardAccountsChanges(wallet.wallet, accounts => update(accounts.map(account => withSolanaAccount(wallet, account))), wallet.solanaChain)
        : watchEvmWallet(wallet, update)
      if (sessions.get(provider) !== session) session.stop()
      publish()
    },
    addMany(wallets: ConnectedExternalWallet[]) {
      if (!wallets.length) return
      const provider = getExternalWalletProvider(wallets[0])
      if (wallets.some(wallet => getExternalWalletProvider(wallet) !== provider)) {
        throw new Error('One wallet session can only contain accounts from the same provider.')
      }
      const existing = sessions.get(provider)
      existing?.stop()
      const session = { wallets: [...new Map(wallets.map(wallet => [wallet.id, wallet])).values()], stop: () => {} }
      sessions.set(provider, session)
      const update = (next: ConnectedExternalWallet[]) => {
        if (sessions.get(provider) !== session) return
        if (next.length) { session.wallets = next; publish() } else remove(provider)
      }
      const first = session.wallets[0]
      session.stop = first.chain === 'solana'
        ? subscribeToStandardAccountsChanges(first.wallet, accounts => update(accounts.map(account => withSolanaAccount(first, account))), first.solanaChain)
        : watchEvmWallet(first, update)
      if (sessions.get(provider) !== session) session.stop()
      publish()
    },
    remove,
    removeMatching(matches: (wallet: ConnectedExternalWallet) => boolean) {
      for (const [provider, session] of sessions) if (session.wallets.some(matches)) remove(provider)
    },
    dispose() {
      for (const session of sessions.values()) session.stop()
      sessions.clear()
    },
  }
}
