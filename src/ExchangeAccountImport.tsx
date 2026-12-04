import { useEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import { App as CapacitorApp } from '@capacitor/app'
import {
  createImportRequestGuard, importBalanceCsv, importWatchAddress, MAX_IMPORT_BYTES,
  parseBalanceCsv, readExchangeImports, removeExchangeImport, saveExchangeImport,
  type BalanceCsv, type CsvColumns,
  type ExchangeProvider, type ImportedExchangeRecord,
} from './lib/exchangeAccountImport'
import {
  accountImportAttemptKey, createExchangeAccountClient, EXCHANGE_ACCOUNT_API, EXCHANGE_ACCOUNT_AUDIENCE,
  COINBASE_CHROME_RETURN, COINBASE_FIREFOX_RETURN, COINBASE_NATIVE_RETURN, isAccountImportAttemptId,
  parseCoinbaseConsentMessage, parseCoinbaseConsentReturn, parseCoinbaseWebReturn,
  validateCoinbaseLaunch, type AccountImportAttempt,
} from './lib/exchangeAccountClient'
import type { PortfolioToken } from './lib/portfolio'
import { extensionIdentityRuntime, isExtensionRuntime } from './lib/chromeAuth'
import './ExchangeAccountImport.css'

export type ExchangeAccountImportProps = {
  accountScope: string
  onImport?: (record: ImportedExchangeRecord) => void
  onClose?: () => void
  onSignIn?: () => void
  initialMode?: 'file' | 'watch'
}
const providerNames: Record<ExchangeProvider, string> = {
  coinbase: 'Coinbase', binance: 'Binance', bitget: 'Bitget', kraken: 'Kraken', other: 'Other platform',
}
const message = (error: unknown) => error instanceof Error ? error.message : 'The import could not be completed.'
const kindLabel = (record: ImportedExchangeRecord) => record.kind === 'statement' ? 'User file · balance snapshot'
  : record.kind === 'authorized-account' ? 'Authorized API · saved read-only snapshot' : 'Public address · watch only'

/** An account change remounts all file, review and saved-record state immediately. */
export default function ExchangeAccountImport(props: ExchangeAccountImportProps) {
  return <ImportWorkspace key={`${props.accountScope}:${props.initialMode ?? 'file'}`} {...props} />
}

function ImportWorkspace({ accountScope, onImport, onClose, onSignIn, initialMode = 'file' }: ExchangeAccountImportProps) {
  const { isAuthenticated, user, getAccessTokenSilently } = useAuth0()
  const identity = useRef({ isAuthenticated, sub: user?.sub })
  identity.current = { isAuthenticated, sub: user?.sub }
  const [mode, setMode] = useState<'account' | 'file' | 'watch'>(initialMode)
  const [provider, setProvider] = useState<ExchangeProvider>(initialMode === 'watch' ? 'other' : 'coinbase')
  const [label, setLabel] = useState('My exchange portfolio')
  const [date, setDate] = useState('')
  const [csv, setCsv] = useState<BalanceCsv | null>(null)
  const [columns, setColumns] = useState<CsvColumns>({ asset: -1, amount: -1, account: null })
  const [network, setNetwork] = useState<'solana-mainnet' | 'ethereum-mainnet'>('solana-mainnet')
  const [address, setAddress] = useState('')
  const [preview, setPreview] = useState<ImportedExchangeRecord | null>(null)
  const [records, setRecords] = useState<ImportedExchangeRecord[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [storageProblem, setStorageProblem] = useState(false)
  const [attempt, setAttempt] = useState<AccountImportAttempt | null>(null)
  const [attemptId, setAttemptId] = useState('')
  const [consent, setConsent] = useState<{ attemptId: string; proof: string } | null>(null)
  const popup = useRef<Window | null>(null)
  const [watchResults, setWatchResults] = useState<Record<string, {
    amount: string | null; symbol: string; observedAt: string; tokens: PortfolioToken[]; notes: string[]; complete: boolean
  }>>({})
  const autoWatchStarted = useRef(new Set<string>())
  const guard = useRef(createImportRequestGuard())
  const currentScope = useRef(accountScope)
  const mounted = useRef(true)
  const acceptConsent = (value: { attemptId: string; proof: string } | null) => {
    if (!value || !mounted.current) return
    setConsent(value); setAttemptId(value.attemptId); setMode('account'); setProvider('coinbase')
    try { sessionStorage.setItem(accountImportAttemptKey(accountScope), value.attemptId) } catch { /* No consent proof is persisted. */ }
    setError(''); setNotice('Coinbase consent returned. Complete the account import in your signed-in PrivateDAO workspace to read balances.')
  }
  useEffect(() => {
    const returned = (event: MessageEvent) => acceptConsent(parseCoinbaseConsentMessage(event, popup.current))
    window.addEventListener('message', returned)
    const webReturn = parseCoinbaseWebReturn(window.location.href, window.location.origin)
    if (webReturn) {
      acceptConsent(webReturn)
      if (identity.current.isAuthenticated && identity.current.sub === accountScope)
        history.replaceState(history.state, '', window.location.pathname)
    }
    let active = true
    const nativeReturn = (url: string) => {
      if (active) acceptConsent(parseCoinbaseConsentReturn(url, COINBASE_NATIVE_RETURN))
    }
    const listener = Capacitor.isNativePlatform()
      ? CapacitorApp.addListener('appUrlOpen', ({ url }) => nativeReturn(url)) : null
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.getLaunchUrl().then(value => { if (value) nativeReturn(value.url) }).catch(() => {})
    }
    return () => {
      active = false
      window.removeEventListener('message', returned)
      void listener?.then(handle => handle.remove()).catch(() => {})
    }
  }, [])
  useEffect(() => {
    mounted.current = true
    const reload = () => {
      try { setRecords(readExchangeImports(localStorage, accountScope)); setStorageProblem(false) }
      catch { setStorageProblem(true); setError('Saved imports could not be read. Existing data was kept; no import has been overwritten.') }
    }
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ accountScope?: string }>).detail?.accountScope === accountScope) reload()
    }
    reload()
    window.addEventListener('pdao:exchange-imports-changed', changed)
    try {
      const previous = sessionStorage.getItem(accountImportAttemptKey(accountScope))
      if (isAccountImportAttemptId(previous)) setAttemptId(previous)
    } catch { /* A fresh explicit account import still works if session storage is unavailable. */ }
    return () => {
      mounted.current = false; guard.current.cancel()
      window.removeEventListener('pdao:exchange-imports-changed', changed)
    }
  }, [accountScope])

  const reset = () => {
    guard.current.cancel()
    setBusy(false); setPreview(null); setError(''); setNotice('')
  }
  const assertActive = (request: ReturnType<ReturnType<typeof createImportRequestGuard>['begin']>) => {
    request.assertCurrent(currentScope.current)
    if (!mounted.current) throw new Error('The import panel was closed.')
  }
  const accountClient = () => createExchangeAccountClient({ accountScope,
    surface: Capacitor.isNativePlatform() ? 'android'
      : window.location.protocol === 'chrome-extension:' ? 'chrome'
        : window.location.protocol === 'moz-extension:' ? 'firefox' : 'web',
    getIdentityToken: async signal => {
    const checkIdentity = () => {
      signal.throwIfAborted()
      if (!mounted.current || !identity.current.isAuthenticated || identity.current.sub !== accountScope)
        throw new Error('Sign in to the current PrivateDAO workspace before authorizing an account.')
    }
    checkIdentity()
    if (window.PDAO_CONFIG.walletApi.origin !== EXCHANGE_ACCOUNT_API) throw new Error('Unknown wallet account API.')
    const token = await getAccessTokenSilently({ authorizationParams: { audience: EXCHANGE_ACCOUNT_AUDIENCE } })
    checkIdentity()
    if (!token) throw new Error('PrivateDAO account authorization is unavailable. Sign in again.')
    return token
  } })
  const rememberAttempt = (value: AccountImportAttempt) => {
    setAttempt(value); setAttemptId(value.attemptId)
    try { sessionStorage.setItem(accountImportAttemptKey(accountScope), value.attemptId) } catch { /* memory-only fallback */ }
    if (value.snapshot) setPreview(value.snapshot)
    if (value.status === 'failed') setError('Coinbase did not return a complete read-only account snapshot. Start a new authorization to retry.')
    if (value.status === 'cancelled') setNotice('The account authorization was cancelled. Nothing was imported.')
  }
  const readFile = async (file?: File) => {
    reset(); setCsv(null)
    if (!file) return
    const request = guard.current.begin(accountScope)
    setBusy(true)
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error('Choose a CSV smaller than 256 KiB.')
      if (!file.name.toLowerCase().endsWith('.csv')) throw new Error('Choose a UTF-8 balance CSV file.')
      const contents = await file.text()
      assertActive(request)
      const parsed = parseBalanceCsv(contents)
      setCsv(parsed); setColumns(parsed.suggested)
      setNotice(`Read ${parsed.rows.length} balance rows locally. Map the columns and review before adding.`)
    } catch (reason) {
      if (!request.signal.aborted && mounted.current) setError(message(reason))
    } finally { if (!request.signal.aborted && mounted.current) setBusy(false) }
  }
  const review = () => {
    reset()
    try {
      if (mode === 'file') {
        if (!csv) throw new Error('Choose a balance snapshot CSV first.')
        setPreview(importBalanceCsv({ csv, columns, provider, label, date, accountScope }))
      } else setPreview(importWatchAddress({ provider, label, accountScope, network, address }))
    } catch (reason) { setError(message(reason)) }
  }
  const readAccount = async (resume = false) => {
    if (provider !== 'coinbase') return
    reset()
    const request = guard.current.begin(accountScope)
    setBusy(true)
    try {
      const client = accountClient()
      const value = resume && attemptId ? await client.status(attemptId, request.signal) : await client.start(request.signal)
      assertActive(request)
      rememberAttempt(value)
      if (consent && consent.attemptId !== value.attemptId) setConsent(null)
    } catch (reason) {
      if (!request.signal.aborted && mounted.current) setError(message(reason))
    } finally { if (!request.signal.aborted && mounted.current) setBusy(false) }
  }
  const cancelAccount = async () => {
    reset()
    if (!attemptId) return
    const request = guard.current.begin(accountScope)
    setBusy(true)
    try {
      await accountClient().cancel(attemptId, request.signal)
      assertActive(request)
      setAttempt(null); setAttemptId(''); setConsent(null)
      try { sessionStorage.removeItem(accountImportAttemptKey(accountScope)) } catch { /* memory state is cleared */ }
      setNotice('This account import is closed. No snapshot was added.')
    } catch (reason) {
      if (!request.signal.aborted && mounted.current) setError(message(reason))
    } finally { if (!request.signal.aborted && mounted.current) setBusy(false) }
  }
  const openConsent = async () => {
    if (!attempt?.launchUrl) return
    setError('')
    try {
      const url = validateCoinbaseLaunch(attempt.launchUrl, attempt.attemptId)
      if (Capacitor.isNativePlatform()) {
        if (window.PDAO_CONFIG.auth0.nativeRedirectUri !== COINBASE_NATIVE_RETURN)
          throw new Error('The native consent return does not match this wallet build.')
        await Browser.open({ url })
      } else if (isExtensionRuntime()) {
        const runtime = extensionIdentityRuntime()
        const expected = window.location.protocol === 'moz-extension:' ? COINBASE_FIREFOX_RETURN : COINBASE_CHROME_RETURN
        if (runtime?.identity?.getRedirectURL('coinbase-import') !== expected)
          throw new Error('The consent return does not match this wallet extension.')
        const returned = await runtime.identity.launchWebAuthFlow({ url, interactive: true })
        const result = returned && parseCoinbaseConsentReturn(returned, expected)
        if (!result || result.attemptId !== attempt.attemptId) throw new Error('Coinbase consent was cancelled or returned an unexpected account import.')
        acceptConsent(result)
      } else {
        // The trusted API callback sends its proof to this exact opener.
        popup.current = window.open(url, '_blank', 'popup,width=520,height=720')
        if (!popup.current) throw new Error('Allow this wallet to open a consent window, then retry.')
      }
    } catch (reason) { if (mounted.current) setError(message(reason)) }
  }
  const completeAccount = async () => {
    if (!consent) return
    reset()
    const request = guard.current.begin(accountScope)
    setBusy(true)
    try {
      const value = await accountClient().complete(consent.attemptId, consent.proof, request.signal)
      assertActive(request); rememberAttempt(value); setConsent(null)
    } catch (reason) {
      if (!request.signal.aborted && mounted.current) setError(message(reason))
    } finally { if (!request.signal.aborted && mounted.current) setBusy(false) }
  }
  const save = () => {
    if (!preview || busy || storageProblem) return
    try {
      const updated = saveExchangeImport(localStorage, accountScope, preview)
      setRecords(updated); setPreview(null); setError('')
      setNotice('Read-only import saved on this device. It is not available for signing or trading.')
      // Consumer errors do not turn a completed local save into a failed import.
      try { onImport?.(preview) } catch { setNotice('Import saved locally. The surrounding view could not refresh.') }
    } catch (reason) { setError(message(reason)) }
  }
  const remove = (id: string) => {
    try { setRecords(removeExchangeImport(localStorage, accountScope, id)); setNotice('Import removed from this workspace.'); setError('') }
    catch { setError('This import could not be removed. Existing data was kept.') }
  }
  const refreshWatch = async (record: ImportedExchangeRecord) => {
    if (record.kind !== 'watch-address') return
    reset()
    const request = guard.current.begin(accountScope)
    setBusy(true)
    // Clear earlier success while checking; never present a stale balance as a new read.
    setWatchResults(current => { const next = { ...current }; delete next[record.id]; return next })
    try {
      const { readPortfolioBalances, readPortfolioTokens } = await import('./lib/portfolio')
      assertActive(request)
      const solana = record.network === 'solana-mainnet' ? [record.address] : []
      const ethereum = record.network === 'ethereum-mainnet' ? [record.address] : []
      const getMarketToken = (options: { authorizationParams: { audience: string } }) =>
        identity.current.isAuthenticated && identity.current.sub === accountScope
          ? getAccessTokenSilently(options)
          : Promise.resolve(undefined)
      const [balances, initialTokens] = await Promise.all([
        readPortfolioBalances({ solana, ethereum }, getMarketToken, request.signal),
        readPortfolioTokens(solana, ethereum, request.signal, getMarketToken),
      ])
      assertActive(request)
      const balance = balances[0]
      if (!balance) throw new Error('No balance response was returned.')
      let tokens = initialTokens
      let pages = 0
      while (tokens.loadMore && pages < 100) {
        tokens = await tokens.loadMore()
        pages++
        assertActive(request)
      }
      const notes = [...tokens.notes]
      if (tokens.loadMore) notes.push('Automatic token paging reached its safety limit. Refresh to continue reading the remaining pages.')
      setWatchResults(current => ({
        ...current,
        [record.id]: { ...balance, tokens: tokens.tokens, notes, complete: tokens.complete && !tokens.loadMore },
      }))
    } catch (reason) {
      if (!request.signal.aborted && mounted.current) setError(message(reason))
    } finally { if (!request.signal.aborted && mounted.current) setBusy(false) }
  }
  useEffect(() => {
    if (busy) return
    const record = records.find(item => item.kind === 'watch-address' && !autoWatchStarted.current.has(item.id))
    if (!record || record.kind !== 'watch-address') return
    autoWatchStarted.current.add(record.id)
    void refreshWatch(record)
  }, [records, busy])
  useEffect(() => {
    const refreshDueWatch = () => {
      if (busy || document.visibilityState !== 'visible') return
      const now = Date.now()
      const record = records.find(item => item.kind === 'watch-address' &&
        (!watchResults[item.id] || now - Date.parse(watchResults[item.id].observedAt) >= 60_000))
      if (record?.kind === 'watch-address') void refreshWatch(record)
    }
    const timer = window.setInterval(refreshDueWatch, 60_000)
    window.addEventListener('focus', refreshDueWatch)
    window.addEventListener('online', refreshDueWatch)
    document.addEventListener('visibilitychange', refreshDueWatch)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshDueWatch)
      window.removeEventListener('online', refreshDueWatch)
      document.removeEventListener('visibilitychange', refreshDueWatch)
    }
  }, [records, busy, watchResults])
  const mapColumn = (key: keyof CsvColumns, value: string) => {
    setPreview(null); setColumns(current => ({ ...current, [key]: value === '' && key === 'account' ? null : Number(value) }))
  }
  return <section className="exchange-account-import card-surface" aria-labelledby="exchange-import-heading">
    <div className="exchange-import-header"><div><span className="small-label">READ-ONLY IMPORTS</span>
      <h2 id="exchange-import-heading" tabIndex={-1}>Import balances or watch an address</h2>
      <p>Bring account balances into a separate read-only view. Signing wallets and trading permissions stay separate.</p>
    </div>{onClose && <button type="button" className="button-secondary" onClick={() => { reset(); onClose() }}>Close import</button>}</div>
    <nav className="exchange-import-modes" aria-label="Import method">
      {([['file', 'Balance CSV'], ['watch', 'Watch address']] as const).map(([key, title]) =>
        <button key={key} type="button" aria-pressed={mode === key} onClick={() => { reset(); setMode(key) }}>{title}</button>)}
    </nav>
    <div className="exchange-import-fields">
      <label>Platform<select value={provider} onChange={event => { reset(); setProvider(event.target.value as ExchangeProvider) }}>
        {Object.entries(providerNames).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
      </select></label>
      {mode !== 'account' && <label>Import label<input value={label} maxLength={80} autoComplete="off"
        onChange={event => { setLabel(event.target.value); setPreview(null) }} /></label>}
    </div>
    {mode === 'account' && <div className="exchange-import-account">
      {provider === 'coinbase' ? <>
        <p>Coinbase authorization reads your profile identifier and account balances. Tokens stay on the wallet server; the result is a read-only snapshot. Trading and withdrawal permissions are not requested.</p>
        {!isAuthenticated || user?.sub !== accountScope ? <><p>Sign in to PrivateDAO to bind Coinbase consent to your workspace.</p>
          {onSignIn && <button className="button-primary" type="button" onClick={onSignIn}>Sign in for account import</button>}</>
          : <>
            <button className="button-primary" type="button" disabled={busy} onClick={() => void readAccount()}>
              {busy ? 'Checking account import…' : 'Start Coinbase account authorization'}</button>
            {attemptId && <div className="exchange-import-actions">
              <button className="button-secondary" type="button" disabled={busy} onClick={() => void readAccount(true)}>Check existing account import</button>
              <button className="button-secondary" type="button" disabled={busy} onClick={() => void cancelAccount()}>Close account authorization</button>
            </div>}
            {attempt && <p role="status">Account authorization: {attempt.status === 'complete' ? 'Ready for review'
              : attempt.status === 'awaiting_completion' ? 'Return from Coinbase to complete consent' : attempt.status}.
              {' '}Consent must return to your signed-in wallet before balances can be read.</p>}
            {attempt?.launchUrl && <button className="button-secondary" type="button" disabled={busy}
              onClick={() => void openConsent()}>Open Coinbase consent</button>}
            {consent && <button className="button-primary" type="button" disabled={busy}
              onClick={() => void completeAccount()}>Complete account import</button>}
          </>}
      </> : <>
        <p role="status">A direct {providerNames[provider]} account API connector is not implemented in this build.</p>
        <p>Installing the exchange app does not grant this wallet access to its account. No API key, password, or recovery phrase is needed for a file import.</p>
      </>}
      <button className="button-secondary" type="button" onClick={() => { reset(); setMode('file') }}>Import a balance CSV instead</button>
    </div>}
    {mode === 'file' && <>
      {provider === 'coinbase' && <p>Coinbase live account sync is not configured. No API key is needed here: import a balance-only CSV snapshot, or choose Watch address for a public Coinbase Wallet address. The CSV is read in this browser and saved only on this device; transaction-history files are not used to guess current balances.</p>}
      {provider === 'kraken' && <p>Kraken: open Documents → Create Export → Balances, choose a past date and CSV, then download.
        The documented fields are Currency/Symbol, Wallet and Quantity; the importer uses the native quantity, not its USD valuation.
        {' '}<a href="https://support.kraken.com/hc/en-us/articles/balance-export" target="_blank" rel="noreferrer">Kraken export instructions</a></p>}
      <p>Export a balance or account-position snapshot from your platform, then select its CSV here. Transaction history, tax reports, open orders, and trade amounts cannot establish your holdings.</p>
      <p>Map the asset and total-balance columns explicitly. Quantities must use a decimal point, without thousands separators. Use a separate account column for multiple portfolios.</p>
      <details><summary>Supported balance file example</summary><pre>{'asset,balance,account\nBTC,0.125,Spot\nUSDC,25.50,Spot'}</pre>
        <p>One row per asset and account. If your platform only provides transaction history, create a balance-only CSV from its account statement and verify each amount. This remains a user-supplied snapshot.</p>
      </details>
      <div className="exchange-import-fields">
        <label>Balance CSV file<input type="file" accept=".csv,text/csv" disabled={busy} onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; void readFile(file)
        }} /></label>
        <label>Snapshot date (UTC)<input type="date" value={date} max={new Date().toISOString().slice(0, 10)}
          onChange={event => { setDate(event.target.value); setPreview(null) }} /></label>
      </div>
      {csv && <div className="exchange-import-fields">
        {([['asset', 'Asset column'], ['amount', 'Balance column'], ['account', 'Account column (optional)']] as const).map(([key, title]) =>
          <label key={key}>{title}<select value={columns[key] ?? ''} onChange={event => mapColumn(key, event.target.value)}>
            <option value={key === 'account' ? '' : -1}>{key === 'account' ? 'Single portfolio' : 'Select column'}</option>
            {csv.headers.map((header, index) => <option value={index} key={index}>{header}</option>)}
          </select></label>)}
      </div>}
    </>}
    {mode === 'watch' && <>
      <p>A public address shows on-chain activity only. An exchange deposit address is not your exchange account balance and does not prove control or ownership.</p>
      <div className="exchange-import-fields">
        <label>Watch network<select value={network} onChange={event => { setNetwork(event.target.value as typeof network); setPreview(null) }}>
          <option value="solana-mainnet">Solana mainnet</option><option value="ethereum-mainnet">Ethereum mainnet</option>
        </select></label>
        <label>Public watch address<input value={address} autoComplete="off" spellCheck={false}
          onChange={event => { setAddress(event.target.value); setPreview(null) }} placeholder="Public address only" /></label>
      </div>
    </>}
    {mode !== 'account' && <button className="button-primary" type="button" disabled={busy || (mode === 'file' && !csv)}
      onClick={review}>Review read-only import</button>}
    {busy && <button className="button-secondary" type="button" onClick={() => { reset(); setNotice('Import cancelled. Nothing was saved.') }}>Cancel import</button>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {preview && <section className="exchange-import-preview" aria-label="Import review">
      <h3>Review before adding</h3><p>{kindLabel(preview)} · {providerNames[preview.provider]} · {preview.label}</p>
      <RecordContents record={preview} />
      <p>Saved only in this workspace on this device. This does not connect a signing wallet or enable live trading.</p>
      <div className="exchange-import-actions"><button className="button-primary" type="button" disabled={storageProblem} onClick={save}>Add read-only import</button>
        <button className="button-secondary" type="button" onClick={() => { setPreview(null); setNotice('Review cancelled. Nothing was saved.') }}>Cancel review</button></div>
    </section>}
    <section aria-label="Imported exchange accounts"><h3>Imported accounts and watch addresses</h3>
      {!records.length && <p>No read-only imports in this workspace.</p>}
      {records.map(record => <article className="exchange-import-record" key={record.id}>
        <h4>{record.label}</h4><p>{kindLabel(record)} · {providerNames[record.provider]}</p>
        <RecordContents record={record} />
        {record.kind === 'watch-address' && <>
          <button className="button-secondary" type="button" disabled={busy} onClick={() => void refreshWatch(record)}>
            {busy ? 'Reading balances…' : 'Refresh all public balances'}
          </button>
          <p>Reads native and token balances for this address. Watch-only imports cannot sign or trade.</p>
          {watchResults[record.id] && <div className="exchange-watch-results">
            <p role="status">{watchResults[record.id].amount === null
              ? `${watchResults[record.id].symbol} balance unavailable`
              : `${watchResults[record.id].amount} ${watchResults[record.id].symbol}`}
              {' · Checked '}{new Date(watchResults[record.id].observedAt).toLocaleString()}</p>
            {watchResults[record.id].tokens.length
              ? <div className="exchange-import-table"><table>
                <caption>{record.network === 'solana-mainnet' ? 'Token and Streamflow balances' : 'ERC-20 balances'}</caption>
                <thead><tr><th>Asset</th><th>Balance</th><th>Address</th></tr></thead>
                <tbody>{watchResults[record.id].tokens.map(token => <tr key={`${token.network}:${token.owner}:${token.contract}`}>
                  <td>{token.name || token.symbol || (token.streamflow ? 'Streamflow balance' : 'Token')}
                    {token.symbol && token.name && <small className="exchange-watch-symbol"> {token.symbol}</small>}
                    {token.streamflow && <small className="exchange-watch-symbol"> · Streamflow</small>}</td>
                  <td>{token.amount === null ? 'Amount unavailable' : token.amount}</td>
                  <td><code>{token.contract}</code></td>
                </tr>)}</tbody>
              </table></div>
              : <p role="status">{watchResults[record.id].complete
                ? 'No token balances were found in the completed inventory.'
                : 'Token inventory is incomplete; no token balances were confirmed in this read.'}</p>}
            {watchResults[record.id].notes.map((note, index) => <p className="exchange-watch-note" key={`${index}:${note}`}>{note}</p>)}
          </div>}
        </>}
        <button className="button-secondary" type="button" onClick={() => remove(record.id)} aria-label={`Remove import ${record.label}`}>Remove import</button>
      </article>)}
    </section>
  </section>
}

function RecordContents({ record }: { record: ImportedExchangeRecord }) {
  if (record.kind === 'watch-address') return <p>{record.network}<br /><code>{record.address}</code></p>
  return <><p>Snapshot: {record.asOf.slice(0, 10)} · {record.holdings.length} balances · no automatic refresh</p>
    <div className="exchange-import-table"><table><caption className="sr-only">Imported read-only balances</caption>
      <thead><tr><th>Asset</th><th>Balance</th><th>Account</th></tr></thead>
      <tbody>{record.holdings.map(row => <tr key={JSON.stringify([row.account, row.asset])}>
        <td>{row.asset}</td><td>{row.amount}</td><td>{row.account}</td></tr>)}</tbody></table></div></>
}
