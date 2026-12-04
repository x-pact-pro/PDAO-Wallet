import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import { createNativeRpc } from './lib/nativeSend'
import {
  isNativeWalletConnectHandoffAvailable, listNativeWalletConnectWallets, openNativeWalletConnectWallet,
} from './lib/nativeWalletConnectHandoff'
import { walletConnectProjectId } from './lib/walletConnectAccountImport'
import { walletConnectMetadataOrigin } from './lib/walletConnectionModes'
import { connectWalletConnectSigner, type WalletConnectSignerHandle } from './lib/walletConnectSigner'
import type { EvmNetwork } from './lib/nativeSend'

const signingNetworks: { id: EvmNetwork; label: string }[] = [
  { id: 'ethereum', label: 'Ethereum Mainnet' },
  { id: 'base', label: 'Base Mainnet' },
  { id: 'arbitrum', label: 'Arbitrum One' },
  { id: 'robinhood', label: 'Robinhood Chain' },
  { id: 'arc', label: 'Arc Mainnet' },
]

type Props = {
  projectId?: string
  accountScope: string
  onSession: (handle: WalletConnectSignerHandle) => Promise<void>
}
type NativeWallet = Awaited<ReturnType<typeof listNativeWalletConnectWallets>>[number]
type Attempt = { controller: AbortController; handingOff: boolean }

function connectionFailure(error: unknown) {
  if (typeof error === 'object' && error !== null) {
    if ('name' in error && error.name === 'TimeoutError') return 'WalletConnect timed out. Start a new connection to try again.'
    if ('code' in error && [4001, 5000, 5001, 5002, 5003].some(code => code === error.code)) {
      return 'The wallet declined the signing connection. You can try again.'
    }
  }
  // SDK and native errors can include the private pairing link.
  return 'Could not connect. Choose a wallet that supports the selected EVM network and try again.'
}

export default function WalletConnectSigning({ projectId, accountScope, onSession }: Props) {
  const configuredProject = walletConnectProjectId(projectId)
  if (!configuredProject) return <p className="wallet-provider-context">WalletConnect signing is unavailable in this deployment.</p>
  return <SigningChooser key={`${configuredProject}:${accountScope}`} projectId={configuredProject} onSession={onSession} />
}

function SigningChooser({ projectId, onSession }: { projectId: string; onSession: Props['onSession'] }) {
  const current = useRef<Attempt | null>(null)
  const [phase, setPhase] = useState<'idle' | 'pairing' | 'handoff'>('idle')
  const [qr, setQr] = useState('')
  const [notice, setNotice] = useState('')
  const [localWallets, setLocalWallets] = useState<NativeWallet[]>([])
  const [nativeAvailable, setNativeAvailable] = useState(false)
  const [scanRequested, setScanRequested] = useState(false)
  const [network, setNetwork] = useState<EvmNetwork>('ethereum')

  useLayoutEffect(() => () => {
    const attempt = current.current
    current.current = null
    if (attempt && !attempt.handingOff) attempt.controller.abort()
  }, [])

  useEffect(() => { setNativeAvailable(isNativeWalletConnectHandoffAvailable()) }, [])
  useEffect(() => {
    if (!scanRequested) return
    let active = true
    void listNativeWalletConnectWallets().then(wallets => {
      if (!active || current.current) return
      setLocalWallets(wallets)
      setNotice(wallets.length ? 'Choose the installed wallet you want to connect.' : 'No compatible installed wallet was found. You can scan from another device.')
    }, () => {
      if (active && !current.current) setNotice('Could not list installed wallets. You can scan from another device.')
    }).finally(() => { if (active) setScanRequested(false) })
    return () => { active = false }
  }, [scanRequested])

  function cancel() {
    const attempt = current.current
    if (!attempt || attempt.handingOff) return
    current.current = null
    attempt.controller.abort()
    setQr('')
    setPhase('idle')
    setNotice('Signing connection cancelled.')
  }

  async function connect(wallet?: NativeWallet) {
    if (current.current) return
    const appOrigin = walletConnectMetadataOrigin()
    if (!appOrigin) {
      setNotice('Open PDAO over HTTPS to connect a signing wallet.')
      return
    }
    const attempt: Attempt = { controller: new AbortController(), handingOff: false }
    current.current = attempt
    const { signal } = attempt.controller
    setScanRequested(false)
    setPhase('pairing')
    const networkLabel = signingNetworks.find(item => item.id === network)!.label
    setNotice(`Starting the ${networkLabel} signing connection…`)
    let expiry = Infinity
    let launchFailed = false
    let approved: WalletConnectSignerHandle | undefined
    try {
      const rpc = createNativeRpc({ solana: [], evm: [
        window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://cloudflare-eth.com', 'https://ethereum-rpc.publicnode.com',
      ], evmByNetwork: {
        ethereum: [window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://ethereum-rpc.publicnode.com'],
        base: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
        arbitrum: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
        robinhood: ['https://rpc.mainnet.chain.robinhood.com'],
        arc: [window.PDAO_CONFIG.publicRpc.arcRpc],
      } })
      approved = await connectWalletConnectSigner({
        projectId, appOrigin, network, signal,
        readEthereum: (method, params) => rpc.read('evm', method, params, value => value, false, false, network),
        async showPairing(uri, expiresAt) {
          signal.throwIfAborted()
          expiry = expiresAt
          if (Date.now() >= expiry) throw new DOMException('Pairing expired', 'TimeoutError')
          if (wallet) {
            setNotice(`Review the connection in ${wallet.name}, then return to PDAO using Back or Recent apps.`)
            try {
              await openNativeWalletConnectWallet(wallet.id, uri, signal)
            } catch (error) {
              launchFailed = true
              throw error
            }
          } else {
            const code = qrcode(0, 'M')
            code.addData(uri)
            code.make()
            setQr(code.createDataURL(5, 20))
            setNotice('Scan the code with a WalletConnect wallet on another device and review the connection there.')
          }
        },
        hidePairing() { if (current.current === attempt) setQr('') },
      })
      signal.throwIfAborted()
      if (Date.now() >= expiry) throw new DOMException('Pairing expired', 'TimeoutError')
      if (!approved.isActive()) throw new Error('Session expired')
      // Pairing has finished. Changing routes during App's account check must leave its handle usable.
      attempt.handingOff = true
      setPhase('handoff')
      setNotice('Checking the approved account…')
      await onSession(approved)
      if (current.current === attempt) setNotice('Wallet approved the signing connection.')
    } catch (error) {
      void approved?.close().catch(() => {})
      if (current.current === attempt) {
        setNotice(launchFailed ? 'Could not open the selected wallet. Try another wallet or scan from another device.'
          : attempt.handingOff ? 'Could not verify the approved wallet account. Connect again to try again.' : connectionFailure(error))
      }
    } finally {
      if (current.current === attempt) {
        current.current = null
        setQr('')
        setPhase('idle')
      }
    }
  }

  return <div className="wallet-provider-group" role="group" aria-label="WalletConnect signing">
    <div className="wallet-provider-title"><b>WalletConnect signing</b></div>
    <div className="walletconnect-import wallet-provider-context">
      <p>Choose one EVM Mainnet. Review each transfer, swap or USDC bridge action in PDAO, then open your wallet to approve or decline that exact transaction.</p>
      {phase === 'idle' && <>
        <label className="walletconnect-network">Signing network
          <select value={network} onChange={event => setNetwork(event.target.value as EvmNetwork)}>
            {signingNetworks.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        {nativeAvailable && <button type="button" className="button-secondary" disabled={scanRequested} onClick={() => {
          setLocalWallets([])
          setNotice('Checking for installed wallets…')
          setScanRequested(true)
        }}>{localWallets.length ? 'Refresh installed wallets' : 'Choose an installed wallet'}</button>}
        {localWallets.length > 0 && <div className="native-wallet-targets" role="group" aria-label="Installed signing wallets">
          {localWallets.map(wallet => <button key={wallet.id} type="button" className="button-secondary" onClick={() => void connect(wallet)}>Connect with {wallet.name}</button>)}
        </div>}
        <button type="button" className="button-secondary" onClick={() => void connect()}>Connect by QR from another device</button>
      </>}
      <p role="status">{notice}</p>
      {qr && <div className="walletconnect-pairing"><img src={qr} alt={`WalletConnect pairing code for ${signingNetworks.find(item => item.id === network)!.label} signing`} /></div>}
      {phase === 'pairing' && <button type="button" className="button-secondary" autoFocus onClick={cancel}>Cancel signing connection</button>}
    </div>
  </div>
}
