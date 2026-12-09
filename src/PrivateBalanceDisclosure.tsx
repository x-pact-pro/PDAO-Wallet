import { useAuth0 } from '@auth0/auth0-react'
import { ChevronDown, Shield } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { WalletRecord } from './lib/walletVault'
import { startPrivateRead } from './lib/sprReadSession'
import { privateReadMessages, PrivateReadError, type PrivateAsset, type PrivateReadFailure, type PrivateSnapshot } from './lib/sprReadGateway'

export type PrivateBalanceDisclosureProps = {
  records: readonly WalletRecord[]
  accountScope: string
  onAuthorize?: () => void
  initiallyOpen?: boolean
}

export function PrivateBalanceDisclosure({ records, accountScope, onAuthorize, initiallyOpen = false }: PrivateBalanceDisclosureProps) {
  const { isAuthenticated, user } = useAuth0()
  const [open, setOpen] = useState(initiallyOpen)
  const [selected, setSelected] = useState('')
  const summary = useRef<HTMLElement>(null)
  const solanaRecords = records.filter(r => r.solanaAddress)
  const record = solanaRecords.find(r => r.id === selected) ?? solanaRecords[0]
  const authenticated = Boolean(isAuthenticated && user?.sub && user.sub === accountScope && accountScope !== 'guest')
  useLayoutEffect(() => {
    if (initiallyOpen) {
      setOpen(true)
      summary.current?.focus()
    }
  }, [initiallyOpen])

  return <details id="private-ring-balances" className="wallet-disclosure card-surface" open={open}
    onToggle={e => setOpen(e.currentTarget.open)}>
    <summary ref={summary}><Shield size={17} aria-hidden="true" /> Private balance and history <ChevronDown size={16} aria-hidden="true" /></summary>
    {open && <div className="wallet-exchange-entry-summary" style={{ display: 'grid', gap: '.75rem', overflowWrap: 'anywhere' }}>
      <p>Read shielded Solana balances from an on-device wallet. Amounts and history are decrypted on this device.</p>
      {!record && <p>Create or restore an on-device wallet to read its private activity.</p>}
      {record && !authenticated && <div><p>Sign in to use the private Mainnet indexer.</p>
        {onAuthorize && <button type="button" className="button-secondary" onClick={onAuthorize}>Sign in for private balance</button>}</div>}
      {record && authenticated && <>
        <label className="modal-field">On-device Solana account<select value={record.id} onChange={e => setSelected(e.target.value)}>
          {solanaRecords.map((r, i) => <option key={r.id} value={r.id}>Wallet {i + 1} · {r.solanaAddress.slice(0, 6)}…{r.solanaAddress.slice(-6)}</option>)}
        </select></label>
        <bdi dir="ltr">{record.solanaAddress}</bdi>
        <PrivateReadForm key={`${accountScope}:${record.id}:${record.solanaAddress}:${record.ciphertext}`} record={record} onAuthorize={onAuthorize} />
      </>}
    </div>}
  </details>
}

function PrivateReadForm({ record, onAuthorize }: { record: WalletRecord; onAuthorize?: () => void }) {
  const { getAccessTokenSilently } = useAuth0()
  const [passphrase, setPassphrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PrivateReadFailure>()
  const [snapshot, setSnapshot] = useState<PrivateSnapshot>()
  const active = useRef<AbortController | null>(null)
  const lock = useCallback(() => {
    active.current?.abort()
    active.current = null
    setSnapshot(undefined)
    setFailure(undefined)
    setPassphrase('')
    setBusy(false)
  }, [])
  useLayoutEffect(() => () => { active.current?.abort(); active.current = null }, [])
  useEffect(() => {
    const hide = () => { if (document.hidden) lock() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', lock)
    return () => { document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', lock) }
  }, [lock])

  async function read() {
    if (active.current || !passphrase) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setFailure(undefined); setSnapshot(undefined); setPassphrase('')
    const timeout = setTimeout(() => {
      if (active.current === controller) { lock(); setFailure('unavailable') }
    }, 90_000)
    try {
      const result = await startPrivateRead(record, passphrase, window.PDAO_CONFIG?.walletApi?.origin, getAccessTokenSilently, controller.signal)
      if (active.current === controller) setSnapshot(result)
    } catch (error) {
      if (active.current === controller) setFailure(error instanceof PrivateReadError ? error.code : 'runtime')
    } finally {
      clearTimeout(timeout)
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }

  return <div>
    {!snapshot && !busy && <form onSubmit={e => { e.preventDefault(); void read() }}>
      <label className="modal-field">Private balance unlock passphrase<input type="password" value={passphrase}
        autoComplete="off" required onChange={e => setPassphrase(e.target.value)} /></label>
      <button type="submit" className="button-secondary">Unlock and read private balance</button>
    </form>}
    {busy && <p role="status">Reading private Mainnet activity…</p>}
    {(busy || snapshot) && <button type="button" className="button-secondary" onClick={lock}>{busy ? 'Cancel private read' : 'Lock private balance'}</button>}
    {failure && <p role="alert">{privateReadMessages[failure]}</p>}
    {failure === 'authorize' && onAuthorize && <button type="button" className="button-secondary" onClick={onAuthorize}>Authorize private balance access</button>}
    {snapshot && <PrivateReadResult snapshot={snapshot} />}
  </div>
}

function Quantity({ asset }: { asset: PrivateAsset }) {
  if (asset.mint === '11111111111111111111111111111111') {
    const padded = asset.baseUnits.padStart(10, '0')
    const fraction = padded.slice(-9).replace(/0+$/, '')
    return <bdi>{padded.slice(0, -9)}{fraction && `.${fraction}`} SOL</bdi>
  }
  return <><bdi>{asset.baseUnits} base units</bdi> · <bdi dir="ltr">{asset.mint}</bdi></>
}

const activityLabel: Record<string, string> = {
  deposit: 'Deposit', privateTransfer: 'Private transfer', ringEntry: 'Ring entry', publicWithdrawal: 'Public withdrawal',
  split: 'Split', merge: 'Merge', inbound: 'Received', outbound: 'Sent', selfTransfer: 'Within this wallet',
}
function PrivateReadResult({ snapshot }: { snapshot: PrivateSnapshot }) {
  return <section aria-label="Private balance results">
    <p>Solana Mainnet · finalized through slot <bdi>{snapshot.slot}</bdi></p>
    <h3>Shielded balances</h3>
    {snapshot.balances.length ? <ul>{snapshot.balances.map(asset => <li key={`${asset.ring ?? ''}:${asset.mint}`}>
      <Quantity asset={asset} />{asset.ring && <> · Ring <bdi dir="ltr">{asset.ring}</bdi></>}
    </li>)}</ul> : <p>No unspent shielded balance found.</p>}
    <h3>Private activity</h3>
    {snapshot.history.length ? <ol>{snapshot.history.map(row => <li key={`${row.signature}:${row.index}`}>
      {activityLabel[row.kind]} · {activityLabel[row.direction]} · <Quantity asset={row} />
      <details><summary>Transaction at slot {row.slot}</summary><bdi dir="ltr">{row.signature}</bdi></details>
    </li>)}</ol> : <p>No private activity found through this slot.</p>}
  </section>
}
