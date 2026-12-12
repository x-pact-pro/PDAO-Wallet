import { useEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import {
  clearSettledSprDeposit, observeSprDeposit, parseSprDepositAmount, prepareSprDeposit, readSprDepositPending,
  SPR_DEPOSIT_PENDING_KEY, SPR_DEPOSIT_PROGRAM, SPR_DEPOSIT_TREE, SPR_SOL_MINT, sprDepositAmountLabel,
  submitSprDeposit, type SprDepositPending, type SprDepositQuote, type SprDepositStatus,
} from './lib/sprDeposit'
import { createAlchemyFirstNativeRpc } from './lib/nativeSend'
import type { WalletRecord } from './lib/walletVault'

export function SprDeposit({ records }: { records: readonly WalletRecord[] }) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = createAlchemyFirstNativeRpc(getAccessTokenSilently)
  const solanaRecords = records.filter(item => item.solanaAddress)
  const [selected, setSelected] = useState('')
  const [amount, setAmount] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [quote, setQuote] = useState<SprDepositQuote>()
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<SprDepositStatus>('pending')
  const [pending, setPending] = useState<SprDepositPending | null>(null)
  const [storageReady, setStorageReady] = useState(false)
  const active = useRef<AbortController | null>(null)
  const record = solanaRecords.find(item => item.id === selected) ?? solanaRecords[0]

  useEffect(() => {
    const load = () => {
      try { setPending(readSprDepositPending(localStorage)); setStorageReady(true) }
      catch { setStorageReady(false); setError('The saved deposit reference cannot be read. Restore browser storage before continuing.') }
    }
    load()
    const changed = (event: StorageEvent) => {
      if (event.key === SPR_DEPOSIT_PENDING_KEY || event.key === null) { load(); setStatus('pending') }
    }
    window.addEventListener('storage', changed)
    return () => { active.current?.abort(); window.removeEventListener('storage', changed) }
  }, [])

  useEffect(() => {
    if (!quote) return
    const timeout = window.setTimeout(() => {
      setQuote(undefined); setAccepted(false); setPassphrase('')
      setError('The deposit review expired. Prepare a new review.')
    }, Math.max(0, quote.createdAt + 30_000 - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [quote])

  function resetReview() { setQuote(undefined); setAccepted(false); setPassphrase(''); setError('') }

  async function review() {
    if (!record || busy || pending || !passphrase || !storageReady) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setError('')
    const password = passphrase
    setPassphrase('')
    try {
      const next = await prepareSprDeposit(record, password, amount, controller.signal, rpc)
      if (active.current === controller) { setQuote(next); setAccepted(false) }
    } catch (reason) {
      if (active.current === controller && !controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not prepare the deposit.')
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }

  async function confirm() {
    if (!record || !quote || !accepted || !passphrase || busy || pending || !storageReady) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setError('')
    const password = passphrase
    setPassphrase('')
    try {
      await submitSprDeposit({ quote, record, passphrase: password, signal: controller.signal, storage: localStorage, rpc,
        onPending: value => {
          if (active.current === controller) { setPending(value); setQuote(undefined); setAccepted(false); setStatus('pending') }
        } })
    } catch (reason) {
      if (active.current === controller && !controller.signal.aborted) {
        setQuote(undefined); setAccepted(false)
        setError(reason instanceof Error ? reason.message : 'Could not submit the deposit.')
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }

  async function checkStatus() {
    if (!pending || busy) return
    setBusy(true); setError('')
    try { setStatus(await observeSprDeposit(pending, rpc)) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The deposit status is unavailable.') }
    finally { setBusy(false) }
  }

  function finish() {
    if (!pending) return
    try { clearSettledSprDeposit(localStorage, pending, status); setPending(null); setStatus('pending'); setAmount(''); setError('') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not clear the deposit reference.') }
  }

  let amountValid = false
  try { parseSprDepositAmount(amount); amountValid = true } catch { /* The form remains disabled until the amount is valid. */ }

  return <section className="card-surface bot-panel" aria-labelledby="spr-deposit-heading">
    <h2 id="spr-deposit-heading">Deposit SOL to private balance</h2>
    <p>The payer, recipient, SOL asset and amount are public on Solana. This deposit goes to the selected wallet’s registered Default Ring identity.</p>
    {!record && <p>Create or restore an on-device wallet first.</p>}
    {pending ? <div role="status" aria-live="polite">
      <p>{status === 'confirmed' ? 'Deposit confirmed on Solana.' : status === 'failed' ? 'Solana reported the deposit failed.'
        : status === 'expired-unverified' ? 'The blockhash expired without a confirmed result. The deposit remains unresolved.'
          : 'Check Solana for the deposit result before starting another.'}</p>
      <p>{sprDepositAmountLabel(BigInt(pending.units))} · Payer and recipient: <bdi dir="ltr">{pending.from}</bdi></p>
      <p>Transaction signature: <bdi dir="ltr">{pending.reference}</bdi></p>
      <button type="button" className="button-secondary" disabled={busy} onClick={() => void checkStatus()}>Check deposit status</button>
      {(status === 'confirmed' || status === 'failed') && <button type="button" className="button-secondary" disabled={busy} onClick={finish}>Done</button>}
    </div> : record && <>
      <p>A deposit can confirm on Solana while the private indexer is unavailable. To view your private balance in PDAO, you need to sign in, unlock your wallet and reach the indexer. To withdraw in PDAO, your device must also generate a proof.</p>
      <button type="button" className="button-secondary" aria-controls="private-ring-balances" onClick={() => {
        const panel = document.getElementById('private-ring-balances')
        if (panel instanceof HTMLDetailsElement) {
          panel.open = true
          panel.querySelector('summary')?.focus()
        }
      }}>Check private balance and history</button>
      <label className="modal-field">On-device Solana account
        <select disabled={busy || Boolean(quote)} value={record.id} onChange={event => { setSelected(event.target.value); resetReview() }}>
          {solanaRecords.map((item, index) => <option key={item.id} value={item.id}>Wallet {index + 1} · {item.solanaAddress.slice(0, 6)}…{item.solanaAddress.slice(-6)}</option>)}
        </select>
      </label>
      <label className="modal-field">Amount (SOL)
        <input inputMode="decimal" disabled={busy || Boolean(quote)} value={amount} onChange={event => { setAmount(event.target.value); resetReview() }} />
      </label>
      {quote && <div className="send-review">
        <h3>Review public deposit</h3>
        <p>Payer and recipient: <bdi dir="ltr">{quote.owner}</bdi></p>
        <p>Asset: native SOL (no token mint) · privacy SDK asset identifier <bdi dir="ltr">{SPR_SOL_MINT}</bdi></p>
        <p>Amount: {sprDepositAmountLabel(quote.units)}</p>
        <p>Network fee: {sprDepositAmountLabel(quote.fee)}</p>
        <p>Privacy program: <bdi dir="ltr">{SPR_DEPOSIT_PROGRAM}</bdi><br />Default tree: <bdi dir="ltr">{SPR_DEPOSIT_TREE}</bdi></p>
        <p>Simulation passed. This review expires after 30 seconds.</p>
        <label className="backup-confirm"><input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />
          <span>I reviewed the public details and network fee.</span></label>
      </div>}
      <label className="modal-field">Wallet passphrase
        <input type="password" autoComplete="current-password" disabled={busy} value={passphrase}
          onChange={event => setPassphrase(event.target.value)} />
      </label>
      {quote ? <>
        <button type="button" className="button-primary" disabled={busy || !accepted || !passphrase || !storageReady}
          onClick={() => void confirm()}>{busy ? 'Signing deposit…' : 'Sign and submit deposit'}</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={resetReview}>Discard review</button>
      </> : <button type="button" className="button-secondary" disabled={busy || !amountValid || !passphrase || !storageReady}
        onClick={() => void review()}>{busy ? 'Preparing review…' : 'Review deposit'}</button>}
    </>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
