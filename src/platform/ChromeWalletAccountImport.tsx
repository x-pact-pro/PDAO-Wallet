/// <reference types="chrome" />
import { useEffect, useRef, useState } from 'react'
import { importWatchAddress, saveExchangeImport, type ImportedExchangeRecord } from '../lib/exchangeAccountImport'
import { hostedWalletConnectionsUrl } from '../lib/walletConnectionModes'
import { readBrowserWallets, type BrowserWalletOption } from './chromeWalletDiscovery'

type Session = { homeTab: number; hostTab: number; url: string; documentId?: string }

async function closePicker(session: Session) {
  try {
    const tab = await chrome.tabs.get(session.hostTab)
    if (tab.url === session.url || tab.pendingUrl === session.url) await chrome.tabs.remove(session.hostTab)
  } catch { /* The user can close the picker tab first. */ }
}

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
    const session = active.current
    active.current = null
    if (session) void closePicker(session)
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
      const url = new URL(hostedWalletConnectionsUrl)
      const granted = await chrome.permissions.request({ permissions: ['scripting'], origins: [`${url.origin}/*`] })
      if (!granted) throw new Error('Chrome needs access to the PrivateDAO connection page to find browser wallets.')
      if (typeof chrome.scripting?.executeScript !== 'function') throw new Error('Browser wallet import is unavailable in this browser.')
      const home = await chrome.tabs.getCurrent()
      if (generation.current !== attempt) return
      if (home?.id === undefined) throw new Error('Open PrivateDAO in its own extension tab and retry.')
      url.searchParams.set('pdao_import', crypto.randomUUID())
      const host = await chrome.tabs.create({ url: url.href, active: false, windowId: home.windowId })
      if (host.id === undefined) throw new Error('Chrome could not open the connection page.')
      const session: Session = { homeTab: home.id, hostTab: host.id, url: url.href }
      if (generation.current !== attempt) { await closePicker(session); return }
      active.current = session
      const deadline = Date.now() + 20_000
      while (true) {
        if (generation.current !== attempt) return
        const tab = await chrome.tabs.get(host.id)
        if (tab.status === 'complete' && tab.url === session.url) break
        if (Date.now() >= deadline) throw new Error('The PrivateDAO connection page did not load. Check the connection and retry.')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: host.id, frameIds: [0] }, world: 'MAIN', func: readBrowserWallets, args: [session.url, null],
      })
      if (generation.current !== attempt) return
      const result = response?.result
      const options = Array.isArray(result?.providers) ? result.providers.filter(p =>
        p && ['solana-mainnet', 'ethereum-mainnet'].includes(p.network) &&
        typeof p.name === 'string' && p.name.length > 0 && p.name.length <= 80 &&
        typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 80).slice(0, 25) : []
      if (!response?.documentId || !options.length)
        throw new Error('No compatible browser wallet was detected. Enable the wallet extension on the PrivateDAO page and retry.')
      session.documentId = response.documentId
      setProviders(options)
    } catch (error) {
      if (generation.current !== attempt) return
      const session = active.current
      active.current = null
      if (session) await closePicker(session)
      if (generation.current === attempt) setNotice(error instanceof Error ? error.message : 'Browser wallet search failed.')
    } finally { if (generation.current === attempt) setBusy(false) }
  }

  async function connect(provider: BrowserWalletOption) {
    const session = active.current
    if (!session?.documentId || busy) return
    const attempt = generation.current
    setBusy(true); setNotice('')
    try {
      await chrome.tabs.update(session.hostTab, { active: true })
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: session.hostTab, documentIds: [session.documentId] }, world: 'MAIN',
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
      await closePicker(session)
      active.current = null
    } catch (error) {
      if (generation.current === attempt) setNotice(error instanceof Error ? error.message : 'Wallet connection failed.')
    } finally {
      if (generation.current === attempt) {
        setBusy(false)
        await chrome.tabs.update(session.homeTab, { active: true }).catch(() => {})
      }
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
    <p>Import a public address from an installed browser wallet and save it in PDAO for watching.</p>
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
