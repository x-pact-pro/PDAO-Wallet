import { verifyAsync } from '@noble/ed25519'
import { VersionedTransaction } from '@solana/web3.js'
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from '@solana/wallet-standard-features'
import { getWallets } from '@wallet-standard/app'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from '@wallet-standard/features'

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

function accountOnChain(accounts: Wallet['accounts'], chains: Wallet['chains'], chain: SolanaChain): WalletAccount | undefined {
  return chains.includes(chain) ? accounts.find(account => account.address && account.chains.includes(chain)) : undefined
}

export function subscribeToStandardAccountChanges(
  wallet: Wallet,
  listener: (account: WalletAccount | null) => void,
  chain: SolanaChain = 'solana:mainnet',
): () => void {
  const events = wallet.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents] | undefined
  let { accounts, chains } = wallet
  let active = true
  const off = typeof events?.on === 'function' ? events.on('change', change => {
    accounts = change.accounts ?? accounts
    chains = change.chains ?? chains
    if (active && (change.accounts !== undefined || change.chains !== undefined)) {
      listener(accountOnChain(accounts, chains, chain) ?? null)
    }
  }) : undefined
  queueMicrotask(() => { if (active) listener(accountOnChain(accounts, chains, chain) ?? null) })
  return () => { active = false; off?.() }
}

export async function connectSolanaWallet(
  wallet: Wallet,
  options?: boolean | { silent?: boolean; authorizedNetworks?: Partial<Record<SolanaNetwork, boolean>> },
): Promise<SolanaConnection> {
  const connect = wallet.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect] | undefined
  if (typeof connect?.connect !== 'function') {
    throw new Error(`${wallet.name} does not expose the standard wallet connection feature.`)
  }
  const { silent, authorizedNetworks } = typeof options === 'boolean' ? { silent: options, authorizedNetworks: undefined } : options ?? {}
  const { accounts } = await connect.connect(silent ? { silent: true } : {})
  const requested: SolanaChain[] = []
  if (authorizedNetworks?.mainnet !== false) requested.push('solana:mainnet')
  if (authorizedNetworks?.devnet) requested.push('solana:devnet')
  if (authorizedNetworks?.testnet) requested.push('solana:testnet')
  for (const chain of requested) {
    const account = accountOnChain(accounts, wallet.chains, chain)
    if (account) return withSolanaAccount({ name: wallet.name, icon: wallet.icon, wallet, solanaChain: chain }, account)
  }
  throw new Error(`${wallet.name} did not authorize a Solana account on ${requested.join(', ') || 'an enabled network'}.`)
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
  prepared: { transactionBase64: string; version: 'legacy' | 'v0'; requiredSigners: readonly string[] },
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
  const account = accountOnChain(wallet.accounts, wallet.chains, chain)
  if (!checkAccount(account)) throw new Error('The selected Solana account or network is no longer authorized.')
  let authorizationChanged = false
  const unsubscribe = subscribeToStandardAccountChanges(wallet, next => { authorizationChanged ||= !checkAccount(next) }, chain)
  try {
    const [signed, extra] = await feature.signTransaction({ account, transaction: wire.slice(), chain })
    if (extra || !(signed?.signedTransaction instanceof Uint8Array)) throw new Error(`${connected.name} did not return one signed transaction.`)
    const signedWire = signed.signedTransaction.slice()
    const result = readTransaction(signedWire, version)
    if (!sameBytes(original.message, result.message)) throw new Error('The wallet changed the transaction after it was prepared.')
    if (original.signatures.some((signature, index) => index !== signerIndex && !sameBytes(signature, result.signatures[index]))) {
      throw new Error('The wallet changed another signer’s signature slot.')
    }
    const signature = result.signatures[signerIndex]
    if (!hasSignature(signature) || !await verify(signature, signerIndex)) throw new Error('The wallet returned an invalid signature for the selected account.')
    if (authorizationChanged || !checkAccount(accountOnChain(wallet.accounts, wallet.chains, chain))) {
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
    if (!active || typeof provider?.request !== 'function' || !info?.uuid || typeof info.name !== 'string' ||
        typeof info.icon !== 'string' || typeof info.rdns !== 'string' || seen.get(provider) === 'announced') return
    seen.set(provider, 'announced')
    listener({ provider, info: { uuid: info.uuid, name: info.name, icon: info.icon, rdns: info.rdns } })
  }
  window.addEventListener('eip6963:announceProvider', announce)

  const refresh = () => {
    if (!active) return
    window.dispatchEvent(new Event('eip6963:requestProvider'))
    const provider = (window as Window & { ethereum?: Eip1193Provider }).ethereum
    if (typeof provider?.request === 'function' && !seen.has(provider)) {
      seen.set(provider, 'fallback')
      listener({ provider, info: { uuid: getWalletProviderId(provider), name: 'Injected Wallet', icon: '', rdns: 'window.ethereum' } })
    }
  }
  refresh()
  return { refresh, dispose: () => { active = false; window.removeEventListener('eip6963:announceProvider', announce) } }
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

async function readEvmAccount(option: EvmProviderOption, method: 'eth_accounts' | 'eth_requestAccounts'): Promise<EvmConnection> {
  const { provider, info: { name, icon } } = option
  const [address] = evmAccounts(await provider.request({ method }))
  if (!address) throw new Error(`${name} did not authorize a valid EVM account.`)
  const chainId = evmChainId(await provider.request({ method: 'eth_chainId' }))
  if (!chainId) throw new Error(`${name} did not return a valid EVM chain ID.`)
  return withEvmAccount({ provider, name, icon }, address, chainId)
}

export function connectEvmWallet(option: EvmProviderOption): Promise<EvmConnection> {
  return readEvmAccount(option, 'eth_requestAccounts')
}

export async function getExistingEvmAccount(option: EvmProviderOption): Promise<EvmConnection | null> {
  try { return await readEvmAccount(option, 'eth_accounts') } catch { return null }
}

function watchEvmWallet(wallet: EvmConnection, listener: (wallet: EvmConnection | null) => void): () => void {
  const { provider } = wallet
  let address: string | undefined = wallet.address
  let chainId: string | null = wallet.chainId
  let sawAccounts = false
  let sawChain = false
  let active = true
  const publish = () => { if (active) listener(address && chainId ? withEvmAccount(wallet, address, chainId) : null) }
  const cleanup = [
    subscribeToEip1193AccountChanges(provider, accounts => { sawAccounts = true; [address] = accounts; publish() }),
    subscribeEvm(provider, 'chainChanged', value => { sawChain = true; chainId = evmChainId(value); publish() }),
    subscribeEvm(provider, 'disconnect', () => { sawAccounts = true; sawChain = true; address = undefined; publish() }),
  ]
  // Reconcile changes that fell between explicit connect and listener setup. Each event supersedes its own pending read.
  const read = (method: string) => Promise.resolve().then(() => provider.request({ method }))
  void Promise.allSettled([read('eth_accounts'), read('eth_chainId')]).then(([accounts, chain]) => {
    if (!active) return
    if (!sawAccounts) [address] = accounts.status === 'fulfilled' ? evmAccounts(accounts.value) : []
    if (!sawChain) chainId = chain.status === 'fulfilled' ? evmChainId(chain.value) : null
    publish()
  })
  return () => { active = false; cleanup.forEach(off => off()) }
}

export function createExternalWalletSessions(listener: (wallets: ConnectedExternalWallet[]) => void) {
  const sessions = new Map<Wallet | Eip1193Provider, { wallet: ConnectedExternalWallet; stop: () => void }>()
  const publish = () => listener(Array.from(sessions.values(), session => session.wallet))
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
      sessions.get(provider)?.stop()
      const session = { wallet, stop: () => {} }
      sessions.set(provider, session)
      const update = (next: ConnectedExternalWallet | null) => {
        if (sessions.get(provider) !== session) return
        if (next) { session.wallet = next; publish() } else remove(provider)
      }
      session.stop = wallet.chain === 'solana'
        ? subscribeToStandardAccountChanges(wallet.wallet, account => update(account ? withSolanaAccount(wallet, account) : null), wallet.solanaChain)
        : watchEvmWallet(wallet, update)
      if (sessions.get(provider) !== session) session.stop()
      publish()
    },
    remove,
    removeMatching(matches: (wallet: ConnectedExternalWallet) => boolean) {
      for (const [provider, session] of sessions) if (matches(session.wallet)) remove(provider)
    },
    dispose() {
      for (const session of sessions.values()) session.stop()
      sessions.clear()
    },
  }
}
