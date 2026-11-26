import type { Web3Auth } from '@web3auth/modal'
import { connectSolanaWallet, getExistingEvmAccount, type ConnectedExternalWallet } from './externalWallets'

type EmbeddedConnection = NonNullable<Web3Auth['connection']>
const name = 'PrivateDAO embedded wallet'
let sdk: Web3Auth | undefined
let initialization: Promise<Web3Auth> | undefined

class EmbeddedWalletConnectionError extends Error {}

export function embeddedWalletErrorMessage(reason: unknown): string {
  if (reason instanceof EmbeddedWalletConnectionError) return reason.message
  if (typeof reason === 'object' && reason !== null && 'code' in reason && reason.code === 4001) {
    return 'Embedded wallet connection was declined. You can try again when you’re ready.'
  }
  return 'Could not connect the embedded wallet. Check your connection and try again.'
}

async function initialize(): Promise<Web3Auth> {
  const config = window.PDAO_CONFIG.web3auth
  if (!config.enabled || !config.clientId) throw new EmbeddedWalletConnectionError('Embedded wallet sign-in is not configured for this release.')
  initialization ??= (async () => {
    const module = await import('@web3auth/modal')
    const wallet = new module.Web3Auth({
      clientId: config.clientId,
      web3AuthNetwork: module.WEB3AUTH_NETWORK.SAPPHIRE_MAINNET,
      modalConfig: { hideWalletDiscovery: true },
    })
    await wallet.init()
    sdk = wallet
    return wallet
  })().catch(error => { initialization = undefined; throw error })
  return initialization
}

async function readAccounts(connection: EmbeddedConnection, loadSolana: boolean): Promise<ConnectedExternalWallet[]> {
  const { solanaWallet, ethereumProvider } = connection
  const [solana, evm] = await Promise.all([
    solanaWallet && (loadSolana || solanaWallet.accounts.length)
      ? connectSolanaWallet(solanaWallet, { silent: true }).catch(() => null)
      : null,
    ethereumProvider && getExistingEvmAccount({
      provider: ethereumProvider,
      info: { uuid: 'embedded', rdns: '', name, icon: `${import.meta.env.BASE_URL}assets/PrivateDAO_Symbol_Vector_Reconstructed.svg` },
    }),
  ])
  return [solana, evm].flatMap(wallet => wallet ? [{ ...wallet, name, id: `embedded:${wallet.id}` }] : [])
}

export async function connectEmbeddedWallet(): Promise<ConnectedExternalWallet[]> {
  const wallet = await initialize()
  const connection = await wallet.connect()
  if (!connection) throw new EmbeddedWalletConnectionError('Embedded wallet connection was cancelled.')
  const accounts = await readAccounts(connection, true)
  if (!accounts.length) throw new EmbeddedWalletConnectionError('The embedded wallet did not return a supported public account.')
  return accounts
}

export function subscribeToEmbeddedWalletChanges(
  listener: (wallets: ConnectedExternalWallet[]) => void,
  initial: readonly ConnectedExternalWallet[],
): () => void {
  const wallet = sdk
  if (!wallet) return () => {}
  let revision = 0
  let active = true
  const initialSolana = initial.find(account => account.chain === 'solana')
  let solanaWallet: EmbeddedConnection['solanaWallet'] = initialSolana?.wallet ?? null
  const update = (connection: EmbeddedConnection) => {
    if (!active) return
    const captured = ++revision
    const loadSolana = connection.solanaWallet !== solanaWallet
    solanaWallet = connection.solanaWallet
    listener([])
    void readAccounts(connection, loadSolana).then(accounts => {
      if (active && captured === revision) listener(accounts)
    }).catch(() => undefined)
  }
  const disconnect = () => {
    if (!active) return
    stop()
    listener([])
  }
  const stop = () => {
    if (!active) return
    active = false
    wallet.removeListener('connection_updated', update)
    wallet.removeListener('disconnected', disconnect)
  }
  wallet.on('connection_updated', update)
  wallet.on('disconnected', disconnect)
  queueMicrotask(() => {
    if (!active || revision) return
    const connection = wallet.connection
    if (!connection) disconnect()
    else if (initial.some(account => account.chain === 'solana'
      ? account.wallet !== connection.solanaWallet
      : account.provider !== connection.ethereumProvider)) update(connection)
  })
  return stop
}

export async function disconnectEmbeddedWallet(): Promise<void> {
  if (sdk?.connection) await sdk.logout({ cleanup: true })
}
