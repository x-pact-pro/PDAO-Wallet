import { useEffect, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import qrcode from 'qrcode-generator'
import { saveExchangeImport, type ImportedExchangeRecord } from './lib/exchangeAccountImport'
import {
  isNativeWalletConnectHandoffAvailable, listNativeWalletConnectWallets, openNativeWalletConnectWallet,
} from './lib/nativeWalletConnectHandoff'
import { accountImportMessage, getAccountClient, importWalletConnectAccounts, walletConnectProjectId } from './lib/walletConnectAccountImport'

type WatchRecord = Extract<ImportedExchangeRecord, { kind: 'watch-address' }>
type NativeWallet = Awaited<ReturnType<typeof listNativeWalletConnectWallets>>[number]
type NativeDiscovery = { state: 'scanning' | 'unavailable' } | { state: 'ready'; wallets: NativeWallet[] }

export default function WalletConnectAccountImport({ projectId, accountScope, onToast, scanVersion = 0 }: {
  projectId: string
  accountScope: string
  onToast: (message: string) => void
  scanVersion?: number
}) {
  const pending = useRef<AbortController>(null)
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  const configuredProject = walletConnectProjectId(projectId)
  const [discovery, setDiscovery] = useState<NativeDiscovery>({ state: 'scanning' })
  const [pairing, setPairing] = useState<{ uri: string; image: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  const [records, setRecords] = useState<WatchRecord[]>([])
  const [selected, setSelected] = useState('')

  useEffect(() => () => { pending.current?.abort(); pending.current = null }, [])

  useEffect(() => {
    if (!nativeAndroid || !configuredProject) return
    let active = true
    setDiscovery({ state: 'scanning' })
    if (!isNativeWalletConnectHandoffAvailable()) {
      setDiscovery({ state: 'unavailable' })
      return
    }
    void listNativeWalletConnectWallets().then(
      wallets => { if (active) setDiscovery({ state: 'ready', wallets }) },
      () => { if (active) setDiscovery({ state: 'unavailable' }) },
    )
    return () => { active = false }
  }, [nativeAndroid, configuredProject, scanVersion])

  const cancel = (message = 'WalletConnect import cancelled.') => {
    pending.current?.abort()
    pending.current = null
    setPairing(null)
    setWorking(false)
    setRecords([])
    setSelected('')
    setNotice(message)
  }

  const begin = async (wallet?: NativeWallet) => {
    if (!configuredProject || pending.current || (nativeAndroid && !wallet)) return
    const attempt = new AbortController()
    pending.current = attempt
    setWorking(true)
    setNotice(wallet ? `Preparing to open ${wallet.name}…` : 'Starting WalletConnect…')
    const timeout = (message: string) => {
      if (pending.current === attempt) cancel(message)
    }
    let timer = window.setTimeout(() => timeout('WalletConnect did not start. Check your connection and retry.'), 45_000)
    attempt.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
    try {
      const client = await getAccountClient(configuredProject)
      const accounts = await importWalletConnectAccounts({
        client, accountScope, signal: attempt.signal,
        showPairing(uri, expiresAt) {
          window.clearTimeout(timer)
          timer = window.setTimeout(() => timeout('WalletConnect pairing expired. Start a new pairing to try again.'), Math.max(0, expiresAt - Date.now()))
          if (wallet) {
            setNotice(`Approve sharing an address in ${wallet.name}, then return to PDAO using Android Back or Recent apps.`)
            return openNativeWalletConnectWallet(wallet.id, uri, attempt.signal).catch(() => {
              // Native or provider errors may contain the pairing URI.
              timeout(`Could not open ${wallet.name}. Scan again and try another installed wallet.`)
            })
          }
          const qr = qrcode(0, 'M')
          qr.addData(uri)
          qr.make()
          setPairing({ uri, image: qr.createDataURL(5, 20) })
          setNotice('Approve sharing a public account in a compatible wallet.')
        },
        hidePairing() { if (pending.current === attempt) setPairing(null) },
      })
      if (pending.current !== attempt) return
      setRecords(accounts)
      setNotice('Review the public address before saving it.')
    } catch (error) {
      if (pending.current === attempt) {
        setNotice(accountImportMessage(error))
      }
    } finally {
      window.clearTimeout(timer)
      if (pending.current === attempt) {
        pending.current = null
        setWorking(false)
        setPairing(null)
      }
    }
  }

  const save = () => {
    const record = records.find(candidate => candidate.id === selected)
    if (!record) return
    try {
      saveExchangeImport(localStorage, accountScope, record)
      window.dispatchEvent(new CustomEvent('pdao:exchange-imports-changed', { detail: { accountScope } }))
      cancel('Public address saved under watched addresses.')
      onToast('Public address imported.')
    } catch {
      setNotice('Could not save this public address on this device.')
    }
  }

  if (!configuredProject) return <p className="wallet-provider-context">WalletConnect address import is unavailable in this deployment. You can still watch a public address.</p>

  return <div className="walletconnect-import wallet-provider-context">
    <p>{nativeAndroid ? 'Import an Ethereum or Solana mainnet address for watching. Imported addresses have no signing access.' : 'Use WalletConnect to import a public Ethereum or Solana mainnet address for watching.'}</p>
    {!working && !records.length && (nativeAndroid
      ? discovery.state === 'ready' && discovery.wallets.length > 0
        ? <div className="native-wallet-targets" role="group" aria-label="Installed WalletConnect wallets">
          {discovery.wallets.map(wallet => <button key={wallet.id} type="button" className="button-secondary"
            onClick={() => void begin(wallet)}>Import from {wallet.name}</button>)}
        </div>
        : <p role="status">{discovery.state === 'scanning' ? 'Checking for installed WalletConnect wallets…'
          : discovery.state === 'unavailable' ? 'Could not check for WalletConnect apps. Scan again or watch a public address.'
            : 'No compatible WalletConnect app was detected. Open PDAO in the same phone profile as your wallets, then scan again.'}</p>
      : <button type="button" className="button-secondary" onClick={() => void begin()}>Import with WalletConnect</button>)}
    {!nativeAndroid && pairing && <div className="walletconnect-pairing">
      <img src={pairing.image} alt="Scan this pairing QR code with a WalletConnect wallet" />
      <a className="button-secondary" href={pairing.uri}>Open a wallet on this device</a>
      <small>If no wallet opens, scan the QR code from a second device.</small>
    </div>}
    {records.length > 0 && <fieldset><legend>Choose the public address to watch</legend>
      {records.map(record => <label key={record.id}>
        <input type="radio" name="walletconnect-watch-address" checked={record.id === selected} onChange={() => setSelected(record.id)} />
        <span>{record.network === 'ethereum-mainnet' ? 'Ethereum mainnet' : 'Solana mainnet'}<bdi dir="ltr">{record.address}</bdi></span>
      </label>)}
      <button type="button" className="button-primary" disabled={!selected} onClick={save}>Save watched address</button>
    </fieldset>}
    {(working || records.length > 0) && <button type="button" className="button-secondary" onClick={() => cancel()}>Cancel WalletConnect import</button>}
    <p role="status" aria-live="polite">{notice}</p>
  </div>
}
