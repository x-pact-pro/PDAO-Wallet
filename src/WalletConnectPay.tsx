import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatUnits } from 'ethers'
import { CreditCard } from 'lucide-react'
import { getWalletProviderId, type ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import { LocalWalletSetup } from './LocalWalletSetup'
import {
  confirmWalletConnectPay, localWalletConnectPaySigner, matchesWalletConnectPaySigner, prepareWalletConnectPay,
  readWalletConnectPayOptions, readWalletConnectPayStatus, signWalletConnectPay, walletConnectPayConfigured,
} from './lib/walletConnectPay'
import './WalletConnectPay.css'

type Options = Awaited<ReturnType<typeof readWalletConnectPayOptions>>
type Review = Awaited<ReturnType<typeof prepareWalletConnectPay>>
type Signed = Awaited<ReturnType<typeof signWalletConnectPay>>
type Status = Awaited<ReturnType<typeof readWalletConnectPayStatus>>
type Step = { kind: 'entry' } | { kind: 'options'; checkout: Options } |
  { kind: 'review'; review: Review } | { kind: 'signed'; review: Review; signed: Signed } |
  { kind: 'status'; paymentId: string; status: Status['status']; txId?: string | null }
type Amount = { amount: string; decimals: number; symbol: string }
const amountText = (value: Amount) => `${formatUnits(value.amount, value.decimals)} ${value.symbol}`
const chainName = (id: number) => id === 1 ? 'Ethereum Mainnet' : id === 8453 ? 'Base Mainnet' : `Chain ${id}`
const statusText: Record<Status['status'], string> = {
  requires_action: 'The provider reports that this payment requires action.',
  processing: 'The provider is processing this payment.',
  succeeded: 'WalletConnect Pay reports that the payment succeeded.',
  failed: 'WalletConnect Pay reports that the payment failed.',
  cancelled: 'WalletConnect Pay reports that the payment was cancelled.',
  expired: 'WalletConnect Pay reports that the payment expired.',
  unknown: 'Payment outcome is unknown. Check the original payment status.',
}

// A single IndexedDB add reserves an ID across tabs before the first submission.
// Only the owning workspace and public payer can list its IDs. Proofs stay in memory.
type Recovery = { paymentId: string; owner: string; submittedAt: number }
async function recoveryStore<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('pdao-walletconnect-pay', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('attempts', { keyPath: 'paymentId' }).createIndex('owner', 'owner')
    open.onerror = () => reject(Error('Payment recovery storage is unavailable.'))
    open.onsuccess = () => resolve(open.result)
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('attempts', mode)
      const action = request(tx.objectStore('attempts'))
      tx.oncomplete = () => resolve(action.result)
      tx.onabort = () => reject(Error('Could not reserve this payment. Check its original status before continuing.'))
    })
  } finally { db.close() }
}
function lastAttempts(owner: string): Promise<Recovery[]> {
  return recoveryStore('readonly', store => store.index('owner').getAll(owner))
}
function paymentAttempt(id: string): Promise<Recovery | undefined> {
  return recoveryStore('readonly', store => store.get(id))
}
function showTime(ms: number) {
  const date = new Date(ms)
  if (!Number.isFinite(date.valueOf())) return 'Time unavailable'
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
}

function Checkout({ wallet, owner, local, localRecord, initialLink }: {
  wallet: Parameters<typeof readWalletConnectPayOptions>[1]; owner: string; local: boolean
  localRecord?: WalletRecord; initialLink?: string
}) {
  const [link, setLink] = useState(initialLink ?? '')
  const [step, setStep] = useState<Step>({ kind: 'entry' })
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [recent, setRecent] = useState<Recovery[]>([])
  const [now, setNow] = useState(Date.now)
  const errorId = useId()
  const active = useRef<AbortController | null>(null)
  const expiry = step.kind === 'options' ? step.checkout.expiresAt : 'review' in step ? step.review.expiresAt : undefined
  const expired = expiry !== undefined && now >= expiry
  const deadlines = step.kind === 'options' ? [step.checkout.expiresAt, ...step.checkout.options.map(option => option.expiresAt)] : expiry ? [expiry] : []
  const nextDeadline = Math.min(...deadlines.filter(deadline => deadline > now))
  useLayoutEffect(() => () => { active.current?.abort() }, [])
  useEffect(() => {
    if (!local || !localRecord) {
      setLocalWalletUnlocked(false)
      return
    }
    let current = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (current) setLocalWalletUnlocked(isWalletSessionUnlocked(localRecord.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { current = false; window.clearInterval(timer) }
  }, [local, localRecord?.id])
  useEffect(() => {
    let current = true
    lastAttempts(owner).then(rows => { if (current) setRecent(rows) }).catch(() => {
      if (current) setError('Payment recovery storage could not be read. Check browser storage access before paying.')
    })
    return () => { current = false }
  }, [owner])
  useEffect(() => {
    setNow(Date.now())
    if (!Number.isFinite(nextDeadline)) return
    const delay = Math.min(Math.max(0, nextDeadline - Date.now()), 2_147_483_647)
    const timer = window.setTimeout(() => setNow(Date.now()), delay)
    const resumed = () => setNow(Date.now())
    window.addEventListener('focus', resumed)
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', resumed) }
  }, [nextDeadline])
  const run = async (label: string, operation: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setError(''); setBusy(label)
    try { await operation(controller.signal) }
    catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'This request could not be completed.')
    } finally {
      if (active.current === controller) { active.current = null; if (!controller.signal.aborted) setBusy('') }
    }
  }
  const unlockLocalWallet = () => run('Unlocking this wallet on this device…', async () => {
    if (!localRecord || !passphrase) throw Error('Enter the wallet passphrase to unlock it on this device.')
    const { unlockWallet } = await import('./lib/walletVault')
    await unlockWallet(localRecord, passphrase)
    setPassphrase('')
    setLocalWalletUnlocked(true)
  })
  useEffect(() => { if (expired) setPassphrase('') }, [expired])
  const reset = () => {
    active.current?.abort(); active.current = null
    setPassphrase(''); setBusy(''); setError(''); setStep({ kind: 'entry' }); setLink('')
  }
  const statusOnly = (paymentId: string, status: Status['status'] = 'unknown', txId?: string | null) =>
    setStep({ kind: 'status', paymentId, status, txId })
  const readStatus = (id: string) => run('Checking payment status…', async signal => {
    const status = await readWalletConnectPayStatus(id, signal)
    signal.throwIfAborted()
    if (status.paymentId !== id) throw Error('The provider returned a different payment reference.')
    statusOnly(id, status.status, status.txId)
  })
  const readOptions = () => run('Reading payment options…', async signal => {
    const checkout = await readWalletConnectPayOptions(link.trim(), wallet, signal)
    signal.throwIfAborted()
    const existing = await paymentAttempt(checkout.paymentId)
    signal.throwIfAborted()
    if (existing && existing.owner !== owner) throw Error('This payment was submitted from another wallet workspace.')
    if (existing || checkout.status !== 'requires_action') statusOnly(checkout.paymentId, checkout.status)
    else setStep({ kind: 'options', checkout })
  })
  const prepare = (checkout: Options, id: string) => run('Checking authorization…', async signal => {
    const review = await prepareWalletConnectPay(checkout, id, signal)
    signal.throwIfAborted()
    setStep({ kind: 'review', review })
  })
  const sign = (review: Review) => run('Waiting for wallet approval…', async signal => {
    if (review.expiresAt <= Date.now()) throw Error('The reviewed authorization has expired.')
    if (local && !localWalletUnlocked) throw Error('Unlock this wallet once before signing the reviewed payment.')
    const original = await paymentAttempt(review.paymentId)
    signal.throwIfAborted()
    if (original) {
      if (original.owner !== owner) throw Error('This payment was submitted from another wallet workspace.')
      statusOnly(review.paymentId)
      return
    }
    const signed = await signWalletConnectPay(review, wallet, signal)
    signal.throwIfAborted()
    setStep({ kind: 'signed', review, signed })
  })
  const submit = (review: Review, signed: Signed) => run('Submitting payment…', async signal => {
    if (review.expiresAt <= Date.now()) throw Error('The signed authorization has expired.')
    const row = { paymentId: review.paymentId, owner, submittedAt: Date.now() }
    const result = await confirmWalletConnectPay(signed, signal, async () => {
      signal.throwIfAborted()
      try { await recoveryStore('readwrite', store => store.add(row)) }
      catch (reason) {
        const existing = await paymentAttempt(row.paymentId)
        signal.throwIfAborted()
        if (existing?.owner === owner) statusOnly(row.paymentId)
        throw reason
      }
      signal.throwIfAborted()
      setRecent(rows => [...rows, row]); statusOnly(row.paymentId)
    })
    signal.throwIfAborted()
    if (result.paymentId !== row.paymentId) throw Error('The provider returned a different payment reference.')
    statusOnly(row.paymentId, result.status, result.txId)
  })
  return <div className="wc-pay-flow">
    {step.kind === 'entry' && <form onSubmit={event => { event.preventDefault(); void readOptions() }}>
      <label>Merchant payment link or ID<input type="text" inputMode="url" required maxLength={2048} autoComplete="off" spellCheck={false} autoCapitalize="none"
        placeholder="Paste the link from the merchant’s QR code" value={link} disabled={Boolean(busy)} aria-describedby={error ? errorId : undefined}
        onChange={event => { setLink(event.target.value); setError('') }} /></label>
      <button type="submit" className="button-secondary" disabled={!link.trim() || Boolean(busy)}>Review payment options</button>
    </form>}
    {step.kind === 'options' && <>
      <h3>{step.checkout.merchant}</h3><p>Merchant request <strong>{amountText(step.checkout.amount)}</strong></p>
      <p>Expires {showTime(step.checkout.expiresAt)}</p>
      {step.checkout.options.length === 0 && <p>No supported USDC payment option is available for this wallet. Options requiring additional personal information cannot be used here.</p>}
      {step.checkout.options.map(option => <button type="button" className="button-secondary" key={option.id}
        disabled={Boolean(busy) || expired || option.expiresAt <= now} onClick={() => void prepare(step.checkout, option.id)}>
        Review {amountText(option)} on {chainName(option.chainId)}
      </button>)}
    </>}
    {'review' in step && <section aria-label="Payment authorization review">
      <h3>{step.review.merchant}</h3><strong className="wc-pay-total">{amountText(step.review)}</strong>
      <dl><dt>Network</dt><dd>{chainName(step.review.chainId)}</dd>
        <dt>Paying account</dt><dd><bdi>{step.review.owner}</bdi></dd>
        <dt>Recipient</dt><dd><bdi>{step.review.recipient}</bdi></dd>
        <dt>Token contract</dt><dd><bdi>{step.review.token}</bdi></dd>
        <dt>Payment reference</dt><dd><bdi>{step.review.paymentId}</bdi></dd>
        <dt>Expires</dt><dd>{showTime(step.review.expiresAt)}</dd></dl>
      <details><summary>Signature details</summary><dl>
        <dt>Authorization</dt><dd>ReceiveWithAuthorization (EIP-3009)</dd>
        <dt>Wallet method</dt><dd>eth_signTypedData_v4</dd>
        <dt>Valid after</dt><dd>{step.review.validAfter === 0 ? 'Immediately' : showTime(step.review.validAfter)}</dd>
        <dt>Nonce</dt><dd><bdi>{step.review.nonce}</bdi></dd>
      </dl></details>
      <p>{step.kind === 'review' ? local ? localWalletUnlocked
        ? 'Review this EIP-3009 authorization, then approve its signature here. Submitting it is a separate step.'
        : 'Unlock this wallet once on this device. The wallet stays unlocked for up to five minutes of inactivity; each payment still needs your approval.'
        : 'Your wallet will ask you to sign one EIP-3009 authorization for this transfer. You submit it in a separate step.' :
        'Authorization signed. Submitting sends it to WalletConnect Pay. This device saves the payment reference for status checks.'}</p>
      {local && step.kind === 'review' && !expired && !localWalletUnlocked && <>
        <label>Wallet passphrase<input type="password" autoComplete="current-password"
          disabled={Boolean(busy)} value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>
        <button type="button" className="button-secondary" disabled={Boolean(busy) || !passphrase} onClick={() => void unlockLocalWallet()}>Unlock once</button>
      </>}
      {local && step.kind === 'review' && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Review and approve each payment signature here.</p>}
      {step.kind === 'review' ? <button type="button" className="button-primary" disabled={Boolean(busy) || expired || (local && !localWalletUnlocked)} onClick={() => void sign(step.review)}>Sign payment authorization</button>
        : <button type="button" className="button-primary" disabled={Boolean(busy) || expired} onClick={() => void submit(step.review, step.signed)}>Submit signed payment</button>}
    </section>}
    {step.kind === 'status' && <section aria-label="WalletConnect payment status">
      <p role="status">{statusText[step.status]}</p><p>Payment reference <bdi>{step.paymentId}</bdi></p>
      {step.txId && step.status === 'succeeded' && <p>Provider transaction reference <bdi>{step.txId}</bdi></p>}
      <button type="button" className="button-secondary" disabled={Boolean(busy)} onClick={() => void readStatus(step.paymentId)}>Check payment status</button>
    </section>}
    {expired && <p role="status">This review has expired. Read the merchant link again to check its status.</p>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert" id={errorId} className="form-error">{error}</p>}
    {(step.kind !== 'entry' || busy) && <button type="button" className="text-action" disabled={busy === 'Submitting payment…'}
      onClick={reset}>{step.kind === 'status' ? 'Close status' : step.kind === 'signed' ? 'Discard signed authorization' : 'Cancel review'}</button>}
    {step.kind === 'entry' && recent.length > 0 && <details className="wc-pay-history"><summary>Previous payment references</summary>
      {[...recent].sort((a,b) => b.submittedAt - a.submittedAt).map(row => <div key={row.paymentId}><bdi>{row.paymentId}</bdi>
        <button type="button" className="text-action" disabled={Boolean(busy)} aria-label={`Check status for ${row.paymentId}`}
          onClick={() => { statusOnly(row.paymentId); void readStatus(row.paymentId) }}>Check status</button></div>)}</details>}
  </div>
}

export default function WalletConnectPay({ connectedWallets, records, accountScope, onOpenWallets, onSaved, initialLink, openRequest }: {
  connectedWallets: ConnectedExternalWallet[]; records: WalletRecord[]; accountScope: string
  onOpenWallets: () => void; onSaved: (record: WalletRecord) => void; initialLink?: string; openRequest?: { link: string }
}) {
  const [open, setOpen] = useState(Boolean(initialLink))
  const toggle = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (initialLink) { setOpen(true); toggle.current?.focus() }
  }, [initialLink, openRequest])
  const [selected, setSelected] = useState<string>()
  const [chain, setChain] = useState<1 | 8453>(1)
  const panelId = useId()
  const wallets = connectedWallets.filter(matchesWalletConnectPaySigner)
  const localWallets = useMemo(() => records.flatMap(record => {
    try { return [{ record, signer: localWalletConnectPaySigner(record, chain) }] }
    catch { return [] }
  }), [records, chain])
  const firstLocal = localWallets[0]?.record
  const choice = selected ?? (firstLocal ? `local:${firstLocal.id}` : wallets.length === 1 ? `external:${wallets[0].id}` : '')
  const local = localWallets.find(row => `local:${row.record.id}` === choice)
  const record = local?.record
  const external = wallets.find(row => `external:${row.id}` === choice)
  const wallet = local?.signer ?? external
  const address = record?.evmAddress ?? external?.address
  const owner = address && JSON.stringify([accountScope, record ? chain : Number(external?.chainId), address.toLowerCase()])
  const saved = (row: WalletRecord) => { onSaved(row); setSelected(`local:${row.id}`) }
  return <section className="wc-pay card-surface" aria-label="WalletConnect Pay">
    <button ref={toggle} type="button" className="wc-pay-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
      <CreditCard size={21} aria-hidden="true" /><span>WalletConnect Pay</span><span aria-hidden="true">{open ? '−' : '+'}</span>
    </button>
    <div hidden={!open} id={panelId}>{open && <div className="wc-pay-body">
      {!walletConnectPayConfigured() ? <p>WalletConnect Pay is unavailable in this build.</p> : <>
        <p>Pay a merchant’s QR request with USDC on Ethereum or Base Mainnet.</p>
        {localWallets.length || wallets.length ? <label>Paying EVM wallet<select value={wallet ? choice : ''} onChange={event => setSelected(event.target.value)}>
          <option value="">Select a paying wallet</option>
          {localWallets.map(({ record: w }, index) => <option key={`local:${w.id}`} value={`local:${w.id}`}>On-device wallet {index + 1} · {w.evmAddress.slice(0, 7)}…{w.evmAddress.slice(-5)}</option>)}
          {wallets.map(w => <option key={`external:${w.id}`} value={`external:${w.id}`}>{w.name} · {w.address.slice(0, 7)}…{w.address.slice(-5)} · {chainName(Number(w.chainId))}</option>)}
        </select></label> : null}
        {localWallets.length === 0 && <LocalWalletSetup compact={wallets.length > 0} onSaved={saved} onConnect={wallets.length ? undefined : onOpenWallets} />}
        {records.length > localWallets.length && <p>A saved wallet has no usable EVM account for this payment.</p>}
        {record && <label>Payment network<select value={chain} onChange={event => setChain(event.target.value === '8453' ? 8453 : 1)}>
          <option value={1}>Ethereum Mainnet</option><option value={8453}>Base Mainnet</option></select></label>}
        {wallet && owner && <Checkout key={JSON.stringify([owner, choice, external && getWalletProviderId(external.provider)])}
          wallet={wallet} owner={owner} local={Boolean(record)} localRecord={record} initialLink={initialLink} />}
      </>}
    </div>}</div>
  </section>
}
