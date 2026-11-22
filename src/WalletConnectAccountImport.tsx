import { useEffect, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import { saveExchangeImport, type ImportedExchangeRecord } from './lib/exchangeAccountImport'
import { accountImportMessage, getAccountClient, importWalletConnectAccounts } from './lib/walletConnectAccountImport'

type WatchRecord = Extract<ImportedExchangeRecord, { kind: 'watch-address' }>

export default function WalletConnectAccountImport({ projectId, accountScope, onToast }: {
  projectId: string
  accountScope: string
  onToast: (message: string) => void
}) {
  const pending = useRef<AbortController>(null)
  const [pairing, setPairing] = useState<{ uri: string; image: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  const [records, setRecords] = useState<WatchRecord[]>([])
  const [selected, setSelected] = useState('')

  useEffect(() => () => { pending.current?.abort(); pending.current = null }, [])

  const cancel = (message = 'WalletConnect import cancelled.') => {
    pending.current?.abort()
    pending.current = null
    setPairing(null)
    setWorking(false)
    setRecords([])
    setSelected('')
    setNotice(message)
  }

  const begin = async () => {
    if (pending.current) return
    const attempt = new AbortController()
    pending.current = attempt
    setWorking(true)
    setNotice('Starting WalletConnect…')
    const timeout = (message: string) => {
      if (pending.current === attempt) cancel(message)
    }
    let timer = window.setTimeout(() => timeout('WalletConnect did not start. Check your connection and retry.'), 45_000)
    attempt.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
    try {
      const client = await getAccountClient(projectId)
      const accounts = await importWalletConnectAccounts({
        client, accountScope, signal: attempt.signal,
        showPairing(uri, expiresAt) {
          const qr = qrcode(0, 'M')
          qr.addData(uri)
          qr.make()
          setPairing({ uri, image: qr.createDataURL(5, 20) })
          setNotice('Approve sharing a public account in a compatible wallet.')
          window.clearTimeout(timer)
          timer = window.setTimeout(() => timeout('WalletConnect pairing expired. Start a new pairing to try again.'), Math.max(0, expiresAt - Date.now()))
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

  return <div className="walletconnect-import wallet-provider-context">
    <p>Use WalletConnect to import a public Ethereum or Solana mainnet address for watching.</p>
    {!working && !records.length && <button type="button" className="button-secondary" onClick={() => void begin()}>Import with WalletConnect</button>}
    {pairing && <div className="walletconnect-pairing">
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
