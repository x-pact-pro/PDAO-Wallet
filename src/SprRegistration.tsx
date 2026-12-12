import { useAuth0 } from '@auth0/auth0-react'
import { useEffect, useRef, useState } from 'react'
import { sprDepositAmountLabel } from './lib/sprDeposit'
import {
  clearRetryableRegistration, readRegistrationReceipt, reconcileRegistration, registrationStorageKey,
  reviewSprRegistration, submitSprRegistration, type RegistrationReceipt, type RegistrationReview, type RegistrationStatus,
} from './lib/sprRegistration'
import { createAlchemyFirstNativeRpc } from './lib/nativeSend'
import type { WalletRecord } from './lib/walletVault'

const statusText: Record<RegistrationStatus, string> = {
  registered: 'Registration finalized. The registry matches this wallet. You can continue to deposit.',
  'matched-without-confirmation': 'The registry matches this wallet. The original transaction has no verified successful finalization.',
  pending: 'Check the original signature and registry for a finalized result.',
  failed: 'The original transaction failed on Solana. The registry is still empty.',
  'expired-absent': 'The blockhash expired and the finalized registry is empty.',
  different: 'The registry contains different keys. This wallet cannot replace them here.',
}

function RegistrationForm({ record }: { record: WalletRecord }) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = createAlchemyFirstNativeRpc(getAccessTokenSilently)
  const [receipt, setReceipt] = useState<RegistrationReceipt | null>(null)
  const [ready, setReady] = useState(false)
  const [review, setReview] = useState<RegistrationReview>()
  const [status, setStatus] = useState<RegistrationStatus>('pending')
  const [existing, setExisting] = useState(false)
  const [password, setPassword] = useState('')
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    function load() {
      try { setReceipt(readRegistrationReceipt(record.solanaAddress, localStorage)); setReady(true) }
      catch { setReady(false); setError('The saved registration receipt cannot be read. Check browser storage before continuing.') }
    }
    function changed(event: StorageEvent) {
      if (event.key !== null && event.key !== registrationStorageKey(record.solanaAddress)) return
      active.current?.abort(); active.current = null
      setBusy(false); setReview(undefined); setPassword(''); setAccepted(false); setExisting(false); setStatus('pending'); setError('')
      load()
    }
    load()
    window.addEventListener('storage', changed)
    return () => { active.current?.abort(); active.current = null; window.removeEventListener('storage', changed) }
  }, [record.solanaAddress])

  useEffect(() => {
    if (!review) return
    const timeout = window.setTimeout(() => {
      setReview(undefined); setPassword(''); setAccepted(false); setError('The registration review expired. Review the current costs again.')
    }, Math.max(0, review.expiresAt - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [review])

  async function act(action: 'review' | 'sign' | 'status' | 'retry') {
    if (active.current || !ready) return
    const controller = new AbortController()
    active.current = controller
    const passphrase = password
    setPassword(''); setBusy(true); setError('')
    try {
      if (action === 'review' && passphrase && !receipt) {
        const next = await reviewSprRegistration(record, passphrase, controller.signal, rpc)
        controller.signal.throwIfAborted()
        setAccepted(false)
        if (next.kind === 'already-registered') setExisting(true)
        else setReview(next)
      } else if (action === 'sign' && review && accepted && passphrase && !receipt) {
        const original = await submitSprRegistration({ quote: review, passphrase, signal: controller.signal, storage: localStorage, rpc })
        controller.signal.throwIfAborted()
        setReview(undefined); setAccepted(false); setReceipt(original); setStatus('pending'); setError('')
      } else if (action === 'status' && receipt) {
        const checked = await reconcileRegistration(receipt, rpc)
        controller.signal.throwIfAborted(); setStatus(checked)
      } else if (action === 'retry' && receipt) {
        await clearRetryableRegistration(receipt, localStorage, rpc)
        controller.signal.throwIfAborted(); setReceipt(null); setStatus('pending')
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setReview(undefined); setAccepted(false)
        setError(reason instanceof Error ? reason.message : 'Registration is unavailable. Check the original status before continuing.')
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }

  return <>
    <p>Public owner and fee payer · <bdi dir="ltr">{record.solanaAddress}</bdi></p>
    {receipt ? <>
      <p>Original signature · <bdi dir="ltr">{receipt.signature}</bdi></p>
      <p role="status">{statusText[status]}</p>
      <button type="button" className="button-secondary" disabled={busy || !ready} onClick={() => void act('status')}>Check registration status</button>
      {(status === 'failed' || status === 'expired-absent') && <button type="button" className="button-secondary" disabled={busy || !ready} onClick={() => void act('retry')}>Start a fresh review</button>}
    </> : existing ? <p role="status">This wallet’s identity is already registered. You can continue to deposit.</p> : <>
      {review && <div className="send-review">
        <h3>Review registration</h3>
        <p>Solana Mainnet registry account · <bdi dir="ltr">{review.recordAddress}</bdi></p>
        <p>Account rent · {sprDepositAmountLabel(review.rent)}<br />Network fee · {sprDepositAmountLabel(review.fee)}<br />Total debit · {sprDepositAmountLabel(review.rent + review.fee)}</p>
        <label className="backup-confirm"><input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />I reviewed the public owner, rent and fee.</label>
      </div>}
      <label className="modal-field">Wallet passphrase
        <input type="password" autoComplete="current-password" disabled={busy} value={password} onChange={event => setPassword(event.target.value)} />
      </label>
      {review ? <>
        <button type="button" className="button-primary" disabled={!ready || busy || !password || !accepted} onClick={() => void act('sign')}>Sign and register</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => { setReview(undefined); setPassword(''); setAccepted(false) }}>Cancel review</button>
      </> : <button type="button" className="button-secondary" disabled={!ready || busy || !password} onClick={() => void act('review')}>Unlock and review registration</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </>
}

export function SprRegistration({ records }: { records: readonly WalletRecord[] }) {
  const solanaRecords = records.filter(item => item.solanaAddress)
  const [selected, setSelected] = useState('')
  const record = solanaRecords.find(item => item.id === selected) ?? solanaRecords[0]
  return <section className="card-surface bot-panel" aria-labelledby="spr-registration-heading">
    <h2 id="spr-registration-heading">Register a private wallet</h2>
    <p>Registration links your Solana address to its public shielded keys in the Default Ring registry.</p>
    {record ? <>
      <label className="modal-field">On-device registration account
        <select value={record.id} onChange={event => setSelected(event.target.value)}>
          {solanaRecords.map((item, index) => <option key={item.id} value={item.id}>Wallet {index + 1} · {item.solanaAddress.slice(0, 6)}…{item.solanaAddress.slice(-6)}</option>)}
        </select>
      </label>
      <RegistrationForm key={`${record.id}:${record.solanaAddress}`} record={record} />
    </> : <p>Create or restore an on-device wallet first.</p>}
  </section>
}
