/// <reference types="chrome" />
import { useEffect, useRef, useState } from 'react'
import { importWatchAddress, saveExchangeImport, type ImportedExchangeRecord } from '../lib/exchangeAccountImport'
import { readBrowserWallets, type BrowserWalletOption } from './chromeWalletDiscovery'

type Session = { tabId: number; url: string; documentId?: string }

export function ChromeWalletAccountImport(props: { accountScope: string; onToast: (message: string) => void }) {
  return <AccountPicker key={props.accountScope} {...props} />
}

function AccountPicker({ accountScope, onToast }: { accountScope: string; onToast: (message: string) => void }) {
  const active = useRef<Session | null>(null)
  const generation = useRef(0)
  const [busy, setBusy] = useState(false)
  const [providers, setProviders] = useState<BrowserWalletOption[]>([])
  const [accounts, setAccounts] = useState<ImportedExchangeRecord[]>([])
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState('')

  function release() {
    generation.current++
    active.current = null
  }
  useEffect(() => () => release(), [])

  function reset() {
    release()
    setProviders([]); setAccounts([]); setSelected(''); setBusy(false); setNotice('')
  }

  async function search() {
    reset()
    const attempt = generation.current
    setBusy(true)
    try {
      // Request only the script injection capability from this direct click.
      // `activeTab` is granted temporarily when the user opens the extension
      // from the toolbar, so no persistent permission for the site is needed.
      const granted = await chrome.permissions.request({ permissions: ['scripting'] })
      if (!granted) throw new Error('Chrome needs your approval to inspect wallet providers on the active site.')
      // Extension tabs can identify themselves directly. A Side Panel document
      // is not a tab, so fall back to the active website tab in that window.
      const current = await chrome.tabs.getCurrent()
      const home = current?.id !== undefined
        ? current
        : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]
      if (generation.current !== attempt) return
      if (home?.id === undefined) throw new Error('Open the site where you want to find a wallet, then retry.')
      let homeUrl: URL
      try { homeUrl = new URL(home.url ?? '') } catch {
        throw new Error('Open the site where you want to find a wallet, then retry.')
      }
      if (homeUrl.protocol !== 'http:' && homeUrl.protocol !== 'https:') {
        throw new Error('Open a dApp or website first. Wallet discovery does not scan browser settings pages.')
      }
      if (homeUrl.origin === 'https://pdaowallet.com') {
        throw new Error('Open the dApp where the other wallet is connected, then retry. This scans the active site directly.')
      }
      if (typeof chrome.scripting?.executeScript !== 'function') throw new Error('Wallet discovery is unavailable in this browser.')
      const session: Session = { tabId: home.id, url: homeUrl.href }
      if (generation.current !== attempt) return
      active.current = session
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: session.tabId, frameIds: [0] }, world: 'MAIN', func: readBrowserWallets, args: [session.url, null],
      })
      if (generation.current !== attempt) return
      const result = response?.result
      const options = Array.isArray(result?.providers) ? result.providers.filter(p =>
        p && ['solana-mainnet', 'ethereum-mainnet'].includes(p.network) &&
        typeof p.name === 'string' && p.name.length > 0 && p.name.length <= 80 &&
        typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 80).slice(0, 25) : []
      if (!response?.documentId || !options.length)
        throw new Error('No compatible browser wallet was detected on this site. Unlock or enable a wallet extension, then retry.')
      session.documentId = response.documentId
      setProviders(options)
    } catch (error) {
      if (generation.current !== attempt) return
      active.current = null
      if (generation.current === attempt) setNotice(error instanceof Error ? error.message : 'Browser wallet search failed.')
    } finally { if (generation.current === attempt) setBusy(false) }
  }

  async function connect(provider: BrowserWalletOption) {
    const session = active.current
    if (!session?.documentId || busy) return
    const attempt = generation.current
    setBusy(true); setNotice('')
    try {
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: session.tabId, documentIds: [session.documentId] }, world: 'MAIN',
        func: readBrowserWallets, args: [session.url, provider],
      })
      if (generation.current !== attempt) return
      const result = response?.result
      if (result?.error || !Array.isArray(result?.addresses) || !result.addresses.length)
        throw new Error(result?.error || 'The wallet shared no accounts. You can retry.')
      const records = [...new Set(result.addresses)].map(address => importWatchAddress({
        accountScope, provider: 'other', label: provider.name, network: provider.network, address,
      }))
      setAccounts(records); setSelected(records[0].id); setProviders([])
    } catch (error) {
      if (generation.current === attempt) setNotice(error instanceof Error ? error.message : 'Wallet connection failed.')
    } finally {
      if (generation.current === attempt) setBusy(false)
    }
  }

  function save() {
    const record = accounts.find(account => account.id === selected)
    if (!record) return
    try {
      saveExchangeImport(localStorage, accountScope, record)
      window.dispatchEvent(new CustomEvent('pdao:exchange-imports-changed', { detail: { accountScope } }))
      reset(); setNotice('Public address saved under watched addresses.'); onToast('Public address imported.')
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save the address.') }
  }
  return <div className="chrome-wallet-import wallet-provider-context">
    <p>Find a wallet already enabled on the active dApp or website, then save its public address in PDAO for watching.</p>
    {!accounts.length && <button type="button" className="button-secondary" onClick={() => void search()} disabled={busy}>Find browser wallets</button>}
    {providers.map(p => <button type="button" className="button-secondary" key={`${p.network}:${p.id}`} disabled={busy} onClick={() => void connect(p)}>
      {p.name} · {p.network === 'solana-mainnet' ? 'Solana' : 'Ethereum'}</button>)}
    {!!accounts.length && <fieldset><legend>Choose the public address to watch</legend>
      {accounts.map(a => a.kind === 'watch-address' && <label key={a.id}><input type="radio" name="chrome-watch-address" checked={a.id === selected} onChange={() => setSelected(a.id)} /><bdi dir="ltr">{a.address}</bdi></label>)}
      <button type="button" className="button-primary" onClick={save}>Save watched address</button></fieldset>}
    {(busy || !!providers.length || !!accounts.length) && <button type="button" className="button-secondary" onClick={reset}>Cancel import</button>}
    <p aria-live="polite">{busy ? 'Waiting for Chrome or your wallet…' : notice}</p>
  </div>
}
