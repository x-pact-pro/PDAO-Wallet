import { getAddress } from 'ethers/address'
import type { SignClient } from '@walletconnect/sign-client'
import type { Eip1193Provider, EvmProviderOption } from './externalWallets'
import type { EvmNetwork } from './nativeSend'
import { ARC_MIN_MAX_FEE_PER_GAS } from './evmFees'
import { pairingLifetimeMs, walletConnectProjectId } from './walletConnectAccountImport'
import { createEncryptedWalletConnectStorage } from './encryptedWalletConnectStorage'

const chainByNetwork: Record<EvmNetwork, { reference: string; hex: string; label: string }> = {
  ethereum: { reference: 'eip155:1', hex: '0x1', label: 'Ethereum Mainnet' },
  base: { reference: 'eip155:8453', hex: '0x2105', label: 'Base Mainnet' },
  arbitrum: { reference: 'eip155:42161', hex: '0xa4b1', label: 'Arbitrum One' },
  robinhood: { reference: 'eip155:4663', hex: '0x1237', label: 'Robinhood Chain' },
  arc: { reference: 'eip155:5042', hex: '0x13b2', label: 'Arc Mainnet' },
}
const sendMethod = 'eth_sendTransaction'
const permissionEvents = ['accountsChanged', 'chainChanged']
const disconnected = { code: 6000, message: 'User disconnected.' }
const requestSeconds = 300
const outcomeUnknown = 'Wallet approval outcome is unknown. Check the original transaction in your wallet.'

type SignerClient = Pick<Awaited<ReturnType<typeof SignClient.init>>, 'connect' | 'disconnect' | 'request' | 'session' | 'core' | 'on' | 'off'>
type SigningSession = Awaited<ReturnType<Awaited<ReturnType<SignerClient['connect']>>['approval']>>
type Listener = (...args: unknown[]) => void

const readMethods = [
  'eth_estimateGas', 'eth_gasPrice', 'eth_getBalance', 'eth_getTransactionCount',
  'eth_getBlockByNumber', 'eth_maxPriorityFeePerGas',
] as const
export type WalletConnectEthereumReadMethod = typeof readMethods[number]

export type WalletConnectSignerOptions = {
  projectId: string
  walletId: string
  appOrigin: string
  network: EvmNetwork
  signal: AbortSignal
  showPairing: (uri: string, expiresAt: number) => void | Promise<void>
  hidePairing?: () => void
  openWalletForRequest?: () => void | Promise<void>
  readEthereum: (method: WalletConnectEthereumReadMethod, params: unknown[]) => Promise<unknown>
}

export type WalletConnectSignerHandle = Readonly<{
  option: EvmProviderOption
  isActive(): boolean
  onInvalidated(listener: () => void): () => void
  close(): Promise<void>
}>

const signerProviders = new WeakSet<Eip1193Provider>()
const reviewedTransactionAuthorizers = new WeakMap<Eip1193Provider, (transaction: unknown, expiresAt: number) => void>()
export function isWalletConnectSigner(provider: Eip1193Provider): boolean {
  return signerProviders.has(provider)
}

/**
 * Permit one exact contract transaction built and reviewed by a wallet-owned flow.
 * The WalletConnect session itself still receives only eth_sendTransaction.
 */
export function authorizeWalletConnectTransaction(provider: Eip1193Provider, transaction: unknown, expiresAt: number) {
  const authorize = reviewedTransactionAuthorizers.get(provider)
  if (!authorize) throw new Error('This wallet does not support reviewed WalletConnect transactions.')
  authorize(transaction, expiresAt)
}

function rpcError(code: number, message: string) {
  return Object.assign(new Error(message), { code })
}

function address(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return
  try { return getAddress(value) } catch { return }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function approvedAccount(value: unknown, network: EvmNetwork) {
  const chain = chainByNetwork[network]
  const namespaces = object(value)
  const keys = Object.keys(namespaces ?? {})
  if (keys.length !== 1 || (keys[0] !== 'eip155' && keys[0] !== chain.reference)) return
  const scope = object(namespaces?.[keys[0]])
  if (!scope || Object.keys(scope).some(key => !['accounts', 'chains', 'methods', 'events'].includes(key))) return
  const { chains, accounts, methods, events } = scope
  if (chains !== undefined && (!Array.isArray(chains) || chains.length !== 1 || chains[0] !== chain.reference)) return
  if (!Array.isArray(methods) || methods.length !== 1 || methods[0] !== sendMethod) return
  if (!Array.isArray(events) || events.some(event => !permissionEvents.includes(event)) || new Set(events).size !== events.length) return
  if (!Array.isArray(accounts) || accounts.length !== 1 || typeof accounts[0] !== 'string' || !accounts[0].startsWith(`${chain.reference}:`)) return
  return address(accounts[0].slice(chain.reference.length + 1))
}

function boundQuantity(value: unknown, width: number): value is string {
  return typeof value === 'string' && value.length <= width + 2 && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value)
}

function validFeeFields(tx: Record<string, unknown>, network: EvmNetwork) {
  if (network === 'arc') {
    return tx.type === '0x2' && !Object.hasOwn(tx, 'gasPrice') &&
      boundQuantity(tx.maxFeePerGas, 64) && BigInt(tx.maxFeePerGas) >= ARC_MIN_MAX_FEE_PER_GAS &&
      boundQuantity(tx.maxPriorityFeePerGas, 64) && BigInt(tx.maxPriorityFeePerGas) > 0n &&
      BigInt(tx.maxPriorityFeePerGas) <= BigInt(tx.maxFeePerGas)
  }
  return (tx.type === undefined || tx.type === '0x0') &&
    !Object.hasOwn(tx, 'maxFeePerGas') && !Object.hasOwn(tx, 'maxPriorityFeePerGas') &&
    boundQuantity(tx.gasPrice, 64) && BigInt(tx.gasPrice) > 0n
}

function nativePayment(params: unknown[], account: string, network: EvmNetwork) {
  const chain = chainByNetwork[network]
  const tx = { ...object(params[0]) }
  if (params.length !== 1 || Object.keys(tx).some(key => ![
    'from', 'to', 'value', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId', 'data', 'type',
  ].includes(key)) ||
      address(tx.from) !== account || !address(tx.to) || !boundQuantity(tx.value, 64) || BigInt(tx.value) === 0n ||
      !boundQuantity(tx.gas, 16) || BigInt(tx.gas) === 0n || !validFeeFields(tx, network) ||
      !boundQuantity(tx.nonce, 16) || tx.chainId !== chain.hex || (tx.data !== undefined && tx.data !== '0x')) {
    throw rpcError(4200, `WalletConnect supports only reviewed ${chain.label} native transfers.`)
  }
  return tx
}

function reviewedContractTransaction(value: unknown, account: string, network: EvmNetwork) {
  const chain = chainByNetwork[network]
  const tx = object(value)
  const keys = Object.keys(tx ?? {})
  const allowed = ['from', 'to', 'value', 'data', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId', 'type']
  const target = address(tx?.to)
  if (!tx || Object.getPrototypeOf(value) !== Object.prototype || keys.some(key => !allowed.includes(key)) ||
      keys.length < 8 || keys.length > allowed.length || address(tx.from) !== account || !target || /^0x0{40}$/i.test(target) ||
      !boundQuantity(tx.value, 64) || !boundQuantity(tx.gas, 16) || BigInt(tx.gas) === 0n ||
      !validFeeFields(tx, network) || !boundQuantity(tx.nonce, 16) || tx.chainId !== chain.hex ||
      typeof tx.data !== 'string' || tx.data.length > 65_538 || !/^0x(?:[0-9a-fA-F]{2})+$/.test(tx.data) ||
      (network !== 'arc' && Object.hasOwn(tx, 'type') && tx.type !== '0x0')) {
    throw rpcError(4200, `WalletConnect requires one exact, reviewed ${chain.label} contract transaction.`)
  }
  return {
    tx,
    fingerprint: JSON.stringify([
      address(tx.from)?.toLowerCase(), target.toLowerCase(), tx.value, tx.data.toLowerCase(),
      tx.gas, tx.gasPrice ?? null, tx.maxFeePerGas ?? null, tx.maxPriorityFeePerGas ?? null,
      tx.nonce, tx.chainId, tx.type ?? null,
    ]),
  }
}

function nativeReadParams(method: WalletConnectEthereumReadMethod, params: unknown[], account: string): unknown[] | undefined {
  if (method === 'eth_gasPrice') return params.length === 0 ? [] : undefined
  if (method === 'eth_maxPriorityFeePerGas') return params.length === 0 ? [] : undefined
  if (method === 'eth_getBlockByNumber') return params.length === 2 && params[0] === 'latest' && params[1] === false ? params : undefined
  if (method !== 'eth_estimateGas') {
    return params.length === 2 && address(params[0]) === account && params[1] === 'pending' ? [account, 'pending'] : undefined
  }
  const tx = { ...object(params[0]) }
  if (params.length === 1 && Object.keys(tx).every(key => ['from', 'to', 'value'].includes(key)) &&
      address(tx.from) === account && address(tx.to) !== undefined && boundQuantity(tx.value, 64)) return [tx]
}

function pairingDetails(uri: string | undefined) {
  const match = uri?.match(/^wc:([a-f0-9]{64})@2\?([^#]{1,350})$/)
  const fields = new URLSearchParams(match?.[2])
  const stamp = fields.get('expiryTimestamp') ?? ''
  const expiresAt = Number(stamp) * 1000
  const now = Date.now()
  if (!match || fields.size !== 3 || fields.get('relay-protocol') !== 'irn' ||
      !/^[a-f0-9]{64}$/.test(fields.get('symKey') ?? '') || !/^\d{1,10}$/.test(stamp) ||
      expiresAt <= now || expiresAt > now + pairingLifetimeMs) throw new Error('WalletConnect returned an invalid or expired pairing.')
  return { topic: match[1], expiresAt }
}

function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function deadline<T>(operation: Promise<T>, ms: number, reason: Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const elapsed = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(reason), ms) })
  return Promise.race([operation, elapsed]).finally(() => clearTimeout(timer))
}

const initializedClients = new Map<string, Promise<SignerClient>>()
const clientStorageKeys = new WeakMap<object, string>()
const activeSignerHandles = new WeakMap<object, Set<string>>()

async function createClient(projectId: string, origin: string, walletId: string) {
  const cacheKey = `${projectId}:${origin}:${walletId}`
  const cached = initializedClients.get(cacheKey)
  if (cached) return cached
  const initialization = (async () => {
    const { SignClient } = await import('@walletconnect/sign-client')
    const storage = await createEncryptedWalletConnectStorage(walletId)
    const client = await SignClient.init({
      projectId, relayUrl: 'wss://relay.walletconnect.org', storage,
      customStoragePrefix: `pdao-eth-sign-v1-${encodeURIComponent(walletId)}`,
      telemetryEnabled: false, logger: 'silent',
      metadata: {
        name: 'PDAO Wallet', url: origin, description: 'Review and approve transactions on a selected supported EVM Mainnet.',
        icons: [`${origin}/icons/pdao-128.png`],
      },
    })
    clientStorageKeys.set(client as object, cacheKey)
    return client
  })()
  initializedClients.set(cacheKey, initialization)
  initialization.catch(() => { if (initializedClients.get(cacheKey) === initialization) initializedClients.delete(cacheKey) })
  return initialization
}

async function closeClient(client: SignerClient, targets?: { sessionTopics: string[]; pairingTopics: string[] }) {
  const failure = new Error('WalletConnect closed in PDAO. Check your wallet to confirm that remote access ended.')
  let sessionsClosed = true
  let pairingsClosed = true
  try {
    const sessionTopics = targets?.sessionTopics ?? client.session.getAll().map(({ topic }) => topic)
    const closes = await deadline(Promise.allSettled(sessionTopics.map(topic => client.disconnect({ topic, reason: disconnected }))), 8_000, failure)
    sessionsClosed = closes.every(result => result.status === 'fulfilled')
  } catch { /* Continue revoking the pairing and closing the transport. */ }
  try {
    const pairingTopics = (targets?.pairingTopics ?? client.core.pairing.pairings.keys)
      .filter(topic => !client.session.getAll().some(session => session.pairingTopic === topic))
    const closes = await deadline(Promise.allSettled(pairingTopics.map(topic => client.core.pairing.disconnect({ topic }))), 8_000, failure)
    pairingsClosed = closes.every(result => result.status === 'fulfilled')
  } catch { /* The wallet may still show the pairing. */ }
  const stillInUse = (activeSignerHandles.get(client as object)?.size ?? 0) > 0
  if (stillInUse) {
    if (!sessionsClosed || !pairingsClosed) throw failure
    return
  }
  try {
    client.core.heartbeat.stop()
  } finally {
    try { await deadline(client.core.relayer.transportClose(), 5_000, failure) } catch { /* Local access was already disabled. */ }
  }
  const cacheKey = clientStorageKeys.get(client as object)
  if (cacheKey) {
    const cached = initializedClients.get(cacheKey)
    if (cached) {
      try {
        if (await cached === client && initializedClients.get(cacheKey) === cached) initializedClients.delete(cacheKey)
      } catch { /* A failed initialization already removes itself from the cache. */ }
    }
  }
  if (!sessionsClosed || !pairingsClosed) throw failure
}

function signerHandle(client: SignerClient, session: SigningSession, account: string, options: WalletConnectSignerOptions): WalletConnectSignerHandle {
  const { topic } = session
  const chain = chainByNetwork[options.network]
  const initialExpiry = session.expiry * 1000
  const callbacks = new Set<() => void>()
  const listeners = new Map<string, Set<Listener>>()
  let active = true
  let pending = false
  let reviewedTransaction: { fingerprint: string; expiresAt: number } | undefined
  let expiryTimer: ReturnType<typeof setTimeout>
  let closing: Promise<void> | undefined

  function close() {
    if (closing) return closing
    active = false
    reviewedTransaction = undefined
    activeSignerHandles.get(client as object)?.delete(topic)
    closing = Promise.resolve().then(() => closeClient(client, { sessionTopics: [topic], pairingTopics: [session.pairingTopic] }))
    clearTimeout(expiryTimer)
    options.signal.removeEventListener('abort', invalidate)
    client.off('session_update', update)
    client.off('session_event', event)
    client.off('session_delete', deleteOrExpire)
    client.off('session_expire', deleteOrExpire)
    for (const listener of callbacks) notify(listener)
    for (const listener of listeners.get('accountsChanged') ?? []) notify(() => listener([]))
    for (const listener of listeners.get('disconnect') ?? []) notify(() => listener(rpcError(4900, 'WalletConnect is disconnected.')))
    callbacks.clear()
    listeners.clear()
    return closing
  }

  function notify(listener: () => void) {
    try { listener() } catch { /* A subscriber cannot interrupt local revocation. */ }
  }

  function invalidate() { void close().catch(() => {}) }

  function deleteOrExpire(event: { topic: string }) {
    if (event.topic === topic) invalidate()
  }

  function update(event: { topic: string; params: { namespaces: unknown } }) {
    if (event.topic === topic && approvedAccount(event.params?.namespaces, options.network) !== account) invalidate()
  }

  function event({ topic: eventTopic, params }: { topic: string; params: { chainId: string; event: { name: string; data: unknown } } }) {
    if (eventTopic !== topic) return
    const { name, data } = params?.event ?? {}
    if (!name || params.chainId !== chain.reference ||
       (name === 'accountsChanged' && (!Array.isArray(data) || data.length !== 1 || address(data[0]) !== account)) ||
       (name === 'chainChanged' && ![Number(BigInt(chain.hex)), String(Number(BigInt(chain.hex))), chain.hex, chain.reference].includes(data as string | number))) invalidate()
  }

  function isActive() {
    if (!active) return false
    const stored = client.session.getAll().find(item => item.topic === topic)
    if (options.signal.aborted || Date.now() >= initialExpiry || !stored || stored.acknowledged !== true || stored.pairingTopic !== session.pairingTopic ||
        !(stored.expiry * 1000 > Date.now()) || approvedAccount(stored.namespaces, options.network) !== account) invalidate()
    return active
  }

  async function send(params: unknown[]) {
    if (pending) throw rpcError(-32002, 'A WalletConnect wallet approval is already pending.')
    const intent = reviewedTransaction
    reviewedTransaction = undefined
    const supplied = params.length === 1 ? object(params[0]) : undefined
    const tx = typeof supplied?.data === 'string' && supplied.data !== '0x'
      ? (() => {
        const reviewed = reviewedContractTransaction(params[0], account, options.network)
        if (!intent || Date.now() >= intent.expiresAt || reviewed.fingerprint !== intent.fingerprint)
          throw rpcError(4200, 'This WalletConnect contract transaction was not authorized by its current wallet review.')
        return { ...reviewed.tx }
      })()
      : nativePayment(params, account, options.network)
    pending = true
    const request = { method: sendMethod, params: [tx] }
    const sent = (notice: { topic: string; chainId: string; request: unknown }) => {
      if (notice.topic !== topic || notice.chainId !== chain.reference || notice.request !== request) return
      client.off('session_request_sent', sent)
      if (pending && options.openWalletForRequest && isActive()) {
        void Promise.resolve().then(() => { if (pending && isActive()) return options.openWalletForRequest?.() }).catch(() => {})
      }
    }
    try {
      client.on('session_request_sent', sent)
      const result = await deadline(client.request<unknown>({ topic, chainId: chain.reference, request, expiry: requestSeconds }),
        requestSeconds * 1000, rpcError(-32000, outcomeUnknown))
      if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result) || /^0x0{64}$/i.test(result)) throw rpcError(-32000, outcomeUnknown)
      return result
    } catch (error) {
      const code = object(error)?.code
      if (code === 4001 || code === 5000) throw rpcError(4001, 'The wallet declined the transaction.')
      throw rpcError(-32000, outcomeUnknown)
    } finally {
      client.off('session_request_sent', sent)
      pending = false
    }
  }

  function authorizeTransaction(transaction: unknown, expiresAt: number) {
    if (!isActive()) throw rpcError(4900, 'WalletConnect is disconnected.')
    if (pending || reviewedTransaction) throw rpcError(-32002, 'Another WalletConnect transaction approval is already pending.')
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + requestSeconds * 1000)
      throw rpcError(4200, 'The reviewed WalletConnect transaction has an invalid expiry.')
    const reviewed = reviewedContractTransaction(transaction, account, options.network)
    reviewedTransaction = { fingerprint: reviewed.fingerprint, expiresAt }
  }

  const provider: Eip1193Provider = {
    async request({ method, params = [] }) {
      const connected = isActive()
      if (method === 'eth_accounts' && Array.isArray(params) && !params.length) return connected ? [account] : []
      if (!connected) throw rpcError(4900, 'WalletConnect is disconnected.')
      if (!Array.isArray(params)) throw rpcError(4200, 'Invalid WalletConnect request parameters.')
      if (method === 'eth_requestAccounts' && !params.length) return [account]
      if (method === 'eth_chainId' && !params.length) return chain.hex
      if (method === sendMethod) return send(params)
      const read = readMethods.find(allowed => allowed === method)
      if (read) {
        const safe = nativeReadParams(read, params, account)
        if (safe) {
          const result = await options.readEthereum(read, safe)
          if (!isActive()) throw rpcError(4900, 'WalletConnect is disconnected.')
          return result
        }
      }
      throw rpcError(4200, 'This method is outside the reviewed EVM transaction connection.')
    },
    on(event, listener) {
      if (!active) return
      const current = listeners.get(event) ?? new Set<Listener>()
      current.add(listener)
      listeners.set(event, current)
    },
    removeListener(event, listener) { listeners.get(event)?.delete(listener) },
  }
  signerProviders.add(provider)
  reviewedTransactionAuthorizers.set(provider, authorizeTransaction)
  client.on('session_update', update)
  client.on('session_event', event)
  client.on('session_delete', deleteOrExpire)
  client.on('session_expire', deleteOrExpire)
  options.signal.addEventListener('abort', invalidate, { once: true })
  function scheduleExpiry() {
    expiryTimer = setTimeout(() => { if (isActive()) scheduleExpiry() }, Math.max(0, Math.min(initialExpiry - Date.now(), 2_147_483_647)))
  }
  scheduleExpiry()
  const activeTopics = activeSignerHandles.get(client as object) ?? new Set<string>()
  activeTopics.add(topic)
  activeSignerHandles.set(client as object, activeTopics)
  return Object.freeze({
    option: { provider, info: { uuid: crypto.randomUUID(), name: 'WalletConnect', icon: `${options.appOrigin}/icons/pdao-128.png`, rdns: 'com.walletconnect' } },
    isActive,
    onInvalidated(listener: () => void) {
      if (isActive()) callbacks.add(listener)
      else notify(listener)
      return () => { callbacks.delete(listener) }
    },
    close,
  })
}

export async function connectWalletConnectSigner(options: WalletConnectSignerOptions, initialize: (projectId: string, origin: string, walletId: string) => Promise<SignerClient> = createClient): Promise<WalletConnectSignerHandle> {
  if (!walletConnectProjectId(options.projectId)) throw new Error('WalletConnect signing is unavailable in this deployment.')
  if (!Object.hasOwn(chainByNetwork, options.network)) throw new Error('Choose a supported EVM Mainnet.')
  const url = new URL(options.appOrigin)
  if (url.protocol !== 'https:' || url.origin !== options.appOrigin) throw new Error('WalletConnect signing requires the configured HTTPS identity origin.')
  options.signal.throwIfAborted()
  const startup = AbortSignal.any([options.signal, AbortSignal.timeout(45_000)])
  if (typeof options.walletId !== 'string' || options.walletId.length < 1 || options.walletId.length > 256) {
    throw new Error('Choose and unlock a local EVM wallet to protect saved WalletConnect sessions.')
  }
  const initialization = initialize(options.projectId, url.origin, options.walletId)
  let client: SignerClient
  try {
    client = await until(initialization, startup)
  } catch (error) {
    void initialization.then(client => closeClient(client, { sessionTopics: [], pairingTopics: [] })).catch(() => {})
    throw error
  }

  const existing = client.session.getAll().filter(session => {
    const account = approvedAccount(session.namespaces, options.network)
    return /^[a-f0-9]{64}$/.test(session.topic) && /^[a-f0-9]{64}$/.test(session.pairingTopic) &&
      session.topic !== session.pairingTopic && session.acknowledged === true &&
      Number.isSafeInteger(session.expiry) && session.expiry * 1000 > Date.now() && Boolean(account)
  })
  if (existing.length > 1) {
    throw new Error('More than one saved WalletConnect account matches this network. Disconnect the old connection before reconnecting.')
  }
  if (existing.length === 1) {
    const session = existing[0]
    const account = approvedAccount(session.namespaces, options.network)!
    return signerHandle(client, session, account, options)
  }

  const attempt = Promise.resolve().then(() => {
    startup.throwIfAborted()
    const chain = chainByNetwork[options.network]
    return client.connect({ optionalNamespaces: { eip155: { chains: [chain.reference], methods: [sendMethod], events: [...permissionEvents] } } })
  })
  const settlement = attempt.then(({ approval }) => approval())
  void settlement.catch(() => {})
  let handle: WalletConnectSignerHandle | undefined
  let pairingTopic: string | undefined
  let approvedTopic: string | undefined
  try {
    const { uri } = await until(attempt, startup)
    const { topic, expiresAt } = pairingDetails(uri)
    pairingTopic = topic
    if (!client.core.pairing.pairings.keys.includes(topic)) throw new Error('WalletConnect did not register the proposed pairing.')
    const expiry = AbortSignal.any([options.signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))])
    expiry.throwIfAborted()
    const display = Promise.resolve().then(() => { expiry.throwIfAborted(); return options.showPairing(uri!, expiresAt) })
    await until(display, expiry)
    const session = await until(settlement, expiry)
    approvedTopic = session.topic
    expiry.throwIfAborted()
    if (Date.now() >= expiresAt) throw new Error('The WalletConnect pairing has expired.')
    const account = approvedAccount(session.namespaces, options.network)
    if (session.pairingTopic !== topic || !/^[a-f0-9]{64}$/.test(session.topic) || topic === session.topic || !account ||
        session.acknowledged !== true || !Number.isSafeInteger(session.expiry) || session.expiry * 1000 <= Date.now()) {
      throw new Error(`WalletConnect did not approve the requested single-account ${chainByNetwork[options.network].label} transaction permissions.`)
    }
    handle = signerHandle(client, session, account, options)
    if (!handle.isActive()) throw rpcError(4900, 'WalletConnect permissions changed before connection finished.')
    return handle
  } catch (error) {
    // The SDK needs the pairing to receive a racing approval. Drain and close this isolated client without exposing it.
    if (!handle) {
      void until(settlement, AbortSignal.timeout(pairingLifetimeMs + 10_000)).then(
        lateSession => closeClient(client, {
          sessionTopics: approvedTopic ? [approvedTopic] : [lateSession.topic],
          pairingTopics: pairingTopic ? [pairingTopic] : [lateSession.pairingTopic],
        }),
        () => closeClient(client, { sessionTopics: [], pairingTopics: pairingTopic ? [pairingTopic] : [] }),
      ).catch(() => {})
    }
    throw error
  } finally {
    try { options.hidePairing?.() } catch { /* A presentation failure cannot change the session outcome. */ }
  }
}
