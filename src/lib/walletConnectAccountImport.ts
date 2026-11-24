import type { SignClient } from '@walletconnect/sign-client'
import { importWatchAddress, type ImportedExchangeRecord } from './exchangeAccountImport'
import { walletConnectMetadataOrigin } from './walletConnectionModes'

type WatchRecord = Extract<ImportedExchangeRecord, { kind: 'watch-address' }>
type InitOptions = NonNullable<Parameters<typeof SignClient.init>[0]>
type AccountClient = Pick<Awaited<ReturnType<typeof SignClient.init>>, 'connect' | 'disconnect' | 'core' | 'session'>

const ethereum = 'eip155:1'
const solana = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const relayUrl = 'wss://relay.walletconnect.org'
export const pairingLifetimeMs = 5 * 60_000
const optionalNamespaces = {
  eip155: { chains: [ethereum], methods: [], events: [] },
  solana: { chains: [solana], methods: [], events: [] },
}

class AccountImportError extends Error {}

export function accountImportMessage(error: unknown): string {
  if (error instanceof AccountImportError) return error.message
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 5000) {
    return 'The wallet declined public account access. You can try again.'
  }
  return 'WalletConnect could not finish. Check your connection and try a wallet that supports account-only approval.'
}

export function walletConnectProjectId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value : undefined
}

const clients = new Map<string, Promise<AccountClient>>()
export function getAccountClient(projectId: string): Promise<AccountClient> {
  if (!walletConnectProjectId(projectId)) return Promise.reject(new Error('WalletConnect setup is unavailable.'))
  let client = clients.get(projectId)
  if (!client) {
    const memory = new Map<string, unknown>()
    const storage: NonNullable<InitOptions['storage']> = {
      async getKeys() { return [...memory.keys()] },
      async getEntries<T>() { return [...memory.entries()] as [string, T][] },
      async getItem<T>(key: string) { return memory.get(key) as T | undefined },
      async setItem(key, value) { memory.set(key, value) },
      async removeItem(key) { memory.delete(key) },
    }
    const metadataOrigin = walletConnectMetadataOrigin()
    if (!metadataOrigin) return Promise.reject(new Error('Open PDAO over HTTPS to import an account.'))
    client = import('@walletconnect/sign-client').then(({ SignClient: Client }) => Client.init({
      projectId, relayUrl, storage, customStoragePrefix: `pdao-watch-${crypto.randomUUID()}`,
      telemetryEnabled: false, logger: 'silent',
      metadata: {
        name: 'PrivateDAO Wallet', url: metadataOrigin,
        description: 'Import a public address for read-only viewing.', icons: [`${metadataOrigin}/icons/pdao-128.png`],
      },
    })).catch(error => { clients.delete(projectId); throw error })
    clients.set(projectId, client)
  }
  return client
}

export function approvedWatchRecords(namespaces: unknown, accountScope: string): WatchRecord[] {
  if (!namespaces || typeof namespaces !== 'object' || Array.isArray(namespaces)) throw new AccountImportError('The wallet returned invalid account permissions.')
  const records = new Map<string, WatchRecord>()
  for (const [namespace, value] of Object.entries(namespaces)) {
    const chain = namespace === 'eip155' || namespace === ethereum ? ethereum
      : namespace === 'solana' || namespace === solana ? solana : undefined
    if (!chain || !value || typeof value !== 'object' || !Array.isArray(value.methods) || value.methods.length ||
        !Array.isArray(value.events) || value.events.length || !Array.isArray(value.accounts) ||
        (value.chains !== undefined && (!Array.isArray(value.chains) || value.chains.some((id: unknown) => id !== chain)))) {
      throw new AccountImportError('The wallet returned permissions beyond the requested read-only mainnet accounts.')
    }
    if (value.accounts.length > 50) throw new AccountImportError('The wallet returned too many accounts. Select fewer accounts and retry.')
    for (const account of value.accounts) {
      if (typeof account !== 'string' || !account.startsWith(`${chain}:`)) throw new AccountImportError('The wallet returned an account outside the requested network.')
      const network = chain === ethereum ? 'ethereum-mainnet' : 'solana-mainnet'
      const record = importWatchAddress({
        accountScope, provider: 'other', label: 'WalletConnect', network, address: account.slice(chain.length + 1),
      })
      if (record.kind === 'watch-address') records.set(`${network}:${record.address}`, record)
    }
  }
  if (!records.size) throw new AccountImportError('The wallet did not share a supported mainnet account. It must support account-only approval.')
  return [...records.values()]
}

function pairingDetails(uri: string, now: number) {
  const match = /^wc:([a-f0-9]{64})@2\?([^#]{1,350})$/.exec(uri)
  if (!match) throw new AccountImportError('WalletConnect did not supply a valid pairing link.')
  const query = new URLSearchParams(match[2])
  const expiresAt = Number(query.get('expiryTimestamp')) * 1000
  if (query.get('relay-protocol') !== 'irn' || !/^[a-f0-9]{64}$/i.test(query.get('symKey') ?? '') ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + pairingLifetimeMs) {
    throw new AccountImportError('WalletConnect did not supply a valid pairing link.')
  }
  return { topic: match[1], expiresAt }
}

const disconnected = { code: 6000, message: 'User disconnected.' }
const activeClients = new WeakMap<AccountClient, symbol>()

async function closeSession(client: AccountClient, topic: string) {
  try {
    await client.disconnect({ topic, reason: disconnected })
  } catch {
    const session = client.session.getAll().find(item => item.topic === topic)
    if (!session) return
    const { core } = client
    core.expirer.del(topic)
    await Promise.allSettled([
      client.session.delete(topic, disconnected),
      core.crypto.deleteSymKey(topic),
      core.crypto.deleteKeyPair(session.self.publicKey),
    ])
    throw new AccountImportError('The relay could not confirm that the wallet session closed. Check your wallet for the session.')
  }
}

export async function importWalletConnectAccounts({ client, accountScope, signal, showPairing, hidePairing }: {
  client: AccountClient
  accountScope: string
  signal: AbortSignal
  showPairing: (uri: string, expiresAt: number) => void | Promise<void>
  hidePairing: () => void
}): Promise<WatchRecord[]> {
  signal.throwIfAborted()
  if (activeClients.has(client)) throw new AccountImportError('The previous WalletConnect pairing is still closing. Try again shortly.')
  const attempt = Symbol()
  activeClients.set(client, attempt)
  const release = () => { if (activeClients.get(client) === attempt) activeClients.delete(client) }
  const previousPairings = new Set(client.core.pairing.pairings.keys)
  let topics: string[] | undefined
  let sessionTopic: string | undefined
  const createdPairings = () => client.core.pairing.pairings.keys.filter(key => !previousPairings.has(key))
  const closeSessionTopics = async (sessions: Set<string>) => {
    const outcomes = await Promise.allSettled([...sessions].map(topic => closeSession(client, topic)))
    const failed = outcomes.find(outcome => outcome.status === 'rejected')
    if (failed) throw failed.reason
  }
  try {
    const { uri, approval } = await client.connect({ optionalNamespaces })
    topics = createdPairings()
    // Keep receiving approval after cancellation. The SDK needs the pairing to finish settling.
    const settlement = approval()
    void settlement.catch(() => {})
    let expiresAt: number
    let pairingTopic: string
    try {
      if (!uri) throw new Error('WalletConnect did not supply a fresh pairing link.')
      const details = pairingDetails(uri, Date.now())
      if (!topics.includes(details.topic)) throw new Error('WalletConnect did not register the pairing.')
      pairingTopic = details.topic
      expiresAt = details.expiresAt
      if (signal.aborted) release()
      else {
        signal.addEventListener('abort', release, { once: true })
        await showPairing(uri, expiresAt)
      }
    } catch (error) {
      // A proposal with an unusable link still needs to drain.
      const session = await settlement
      if (topics.includes(session.pairingTopic)) sessionTopic = session.topic
      throw error
    }
    const session = await settlement
    if (session.pairingTopic !== pairingTopic) {
      throw new AccountImportError('WalletConnect returned approval for a different pairing. Try again.')
    }
    sessionTopic = session.topic
    signal.throwIfAborted()
    if (Date.now() >= expiresAt) throw new AccountImportError('WalletConnect pairing expired.')
    return approvedWatchRecords(session.namespaces, accountScope)
  } finally {
    hidePairing()
    signal.removeEventListener('abort', release)
    const pairings = topics ?? createdPairings()
    const sessions = new Set(client.session.getAll().filter(session => pairings.includes(session.pairingTopic)).map(session => session.topic))
    if (sessionTopic) sessions.add(sessionTopic)
    try {
      try {
        await closeSessionTopics(sessions)
      } finally {
        await Promise.all(pairings.filter(topic => client.core.pairing.pairings.keys.includes(topic))
          .map(topic => client.core.pairing.disconnect({ topic })))
      }
    } finally {
      release()
    }
  }
}
