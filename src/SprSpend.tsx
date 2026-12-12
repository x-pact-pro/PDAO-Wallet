import { useAuth0 } from '@auth0/auth0-react'
import { isAddress } from '@solana/kit'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './lib/assistantBilling'
import { nativeAmountLabel } from './lib/nativeSend'
import {
  createHumanSprRpc, getHumanSprTransferCapability, getHumanSprWithdrawalCapability, parseHumanTransferLamports,
  prepareHumanSprTransfer, prepareHumanSprWithdrawal, readHumanSprSubmission, recoverHumanSprSubmission,
  type HumanSprReceipt, type HumanSprRecovery, type HumanSprSubmission,
} from './lib/sprHumanTransfer'
import type { WalletRecord } from './lib/walletVault'

type Mode = 'transfer' | 'withdrawal'
type Prepared = Awaited<ReturnType<typeof prepareHumanSprTransfer>>
const quantity = (lamports: string) => nativeAmountLabel('solana', BigInt(lamports))
const unresolved = (receipt: HumanSprSubmission | null) => receipt?.state === 'outcome-unknown' || receipt?.state === 'submitted'
const canPrepare = (mode: Mode) => (mode === 'transfer' ? getHumanSprTransferCapability() : getHumanSprWithdrawalCapability()).canSimulateSigned
const walletApiConfigured = () => globalThis.window?.PDAO_CONFIG?.walletApi?.origin === BILLING_API_ORIGIN
const proverUnavailable = 'Private SOL transfers and self-withdrawals are unavailable on this device. A verified on-device prover is required.'
const unreadableJournal = 'The original transaction journal cannot be read. Restore access to browser storage.'

function SpendTerms({ review }: { review: Prepared['review'] }) {
  const withdrawal = review.action === 'default-ring-private-sol-self-withdrawal'
  return <section className="send-review" aria-label="Spend review">
    <h3>{withdrawal ? 'Review self-withdrawal' : 'Review private transfer'}</h3>
    <p>Solana Mainnet · Default Ring · native SOL</p>
    <dl>
      <dt>Public owner and fee payer</dt><dd><bdi dir="ltr">{review.owner}</bdi></dd>
      {withdrawal ? <>
        <dt>Public withdrawal destination</dt><dd><bdi dir="ltr">{review.publicRecipient}</bdi></dd>
        <dt>Public withdrawal amount</dt><dd>{quantity(review.publicAmountLamports)}</dd>
      </> : <>
        <dt>Registered recipient</dt><dd><bdi dir="ltr">{review.recipient}</bdi></dd>
        <dt>Public recipient tag</dt><dd><bdi dir="ltr">{review.publicRecipientTag}</bdi></dd>
        <dt>Shielded recipient address</dt><dd><bdi dir="ltr">{review.shieldedRecipient}</bdi></dd>
        <dt>Shielded transfer amount</dt><dd>{quantity(review.amountLamports)}</dd>
      </>}
      <dt>Shielded change to this wallet</dt><dd>{quantity(review.privateChangeLamports)}</dd>
      <dt>Network fee</dt><dd>{quantity(review.networkFeeLamports)}</dd>
      <dt>Default Ring fee</dt><dd>{quantity(review.treeFeeLamports)}</dd>
      <dt>Total public fees</dt><dd>{quantity(review.totalFeeLamports)}</dd>
    </dl>
    <p>{withdrawal
      ? 'Anyone can see the SOL amount withdrawn to your public account. The change stays shielded.'
      : 'Anyone can see the fee payer and link the published recipient tag to the registered account. The transfer amount and change stay shielded.'}</p>
    <p>Review valid until <time dateTime={new Date(review.expiresAt).toISOString()}>{new Date(review.expiresAt).toLocaleTimeString('en-US')}</time>.</p>
  </section>
}

const savedStatus: Record<HumanSprSubmission['state'], string> = {
  'outcome-unknown': 'The submission outcome is unknown. Check the original signature.',
  submitted: 'The node acknowledged the submission. Check the original signature for finality.',
  finalized: 'The saved journal records a finalized transaction.',
  failed: 'The saved journal records a finalized transaction failure.',
}
const checkedStatus: Record<HumanSprRecovery['outerStatus'], string> = {
  unobserved: 'The original signature has not been observed. Its outcome is still unknown.',
  processed: 'The original transaction was processed and is awaiting finality.',
  confirmed: 'The original transaction was confirmed and is awaiting finality.',
  finalized: 'The original signed transaction finalized successfully.',
  failed: 'The original signed transaction finalized with an error.',
}

function SpendSession({ record, signedIn }: { record: WalletRecord; signedIn: boolean }) {
  const { getAccessTokenSilently } = useAuth0()
  const [selection, setSelection] = useState<Mode>('transfer')
  const [amount, setAmount] = useState('')
  const [recipient, setRecipient] = useState('')
  const [password, setPassword] = useState('')
  const [proverConsent, setProverConsent] = useState(false)
  const [prepared, setPrepared] = useState<Prepared>()
  const [simulation, setSimulation] = useState<HumanSprReceipt>()
  const [original, setOriginal] = useState<HumanSprSubmission | null>(null)
  const [observed, setObserved] = useState<HumanSprRecovery>()
  const [storageReady, setStorageReady] = useState(false)
  const [busy, setBusy] = useState<'prepare' | 'simulate' | 'submit' | 'recover'>()
  const [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  const reviewed = useRef<{ handle: Prepared; controller: AbortController } | undefined>(undefined)

  const cancel = useCallback(() => {
    operation.current?.abort()
    operation.current = null
    reviewed.current?.controller.abort()
    reviewed.current?.handle.close()
    reviewed.current = undefined
  }, [])
  const reset = useCallback(() => {
    cancel()
    setPrepared(undefined)
    setSimulation(undefined)
    setPassword('')
    setProverConsent(false)
    setBusy(undefined)
    setError('')
  }, [cancel])
  const readJournal = useCallback(() => {
    try {
      const saved = readHumanSprSubmission(record.solanaAddress)
      setStorageReady(true)
      setOriginal(saved)
      setObserved(previous => previous?.receipt.signature === saved?.signature && previous?.receipt.state === saved?.state ? previous : undefined)
      return saved
    } catch {
      setStorageReady(false)
      setObserved(undefined)
      setError(unreadableJournal)
      return undefined
    }
  }, [record.solanaAddress])

  useLayoutEffect(() => {
    readJournal()
    function changed(event: StorageEvent) {
      if (event.key !== null && event.key !== `pdao.spr.human-spend.v1.${record.solanaAddress}`) return
      reset()
      readJournal()
    }
    const hide = () => { if (document.hidden) { reset(); readJournal() } }
    window.addEventListener('storage', changed)
    window.addEventListener('pagehide', reset)
    document.addEventListener('visibilitychange', hide)
    return () => {
      cancel()
      window.removeEventListener('storage', changed)
      window.removeEventListener('pagehide', reset)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [cancel, readJournal, record.solanaAddress, reset])

  useEffect(() => {
    if (!prepared) return
    const timer = window.setTimeout(() => {
      reset()
      const saved = readJournal()
      if (saved !== undefined && !unresolved(saved)) setError('The spend review expired. Prepare a fresh review to continue.')
    }, Math.max(0, prepared.review.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [prepared, readJournal, reset])

  const transfer = canPrepare('transfer'), withdrawal = canPrepare('withdrawal')
  const draftMode = transfer && withdrawal ? selection : withdrawal ? 'withdrawal' : 'transfer'
  const mode = prepared ? (prepared.review.action === 'default-ring-private-sol-transfer' ? 'transfer' : 'withdrawal') : draftMode
  const coordinated = Boolean(globalThis.navigator?.locks)
  const configured = walletApiConfigured()
  const available = signedIn && configured && coordinated && storageReady && (mode === 'transfer' ? transfer : withdrawal)
  let validAmount = false
  try { parseHumanTransferLamports(amount); validAmount = true } catch { /* Incomplete input. */ }
  const validRecipient = mode === 'withdrawal' || (isAddress(recipient) && recipient !== record.solanaAddress)

  async function act(step: NonNullable<typeof busy>) {
    if (operation.current || !storageReady || !coordinated) return
    if (step !== 'recover' && (!available || !walletApiConfigured() || !canPrepare(mode))) {
      reset()
      setError('The selected private spend is unavailable in the current runtime.')
      return
    }
    const saved = readJournal()
    if (saved === undefined) { reset(); setError(unreadableJournal); return }
    if (step !== 'recover' && unresolved(saved)) { reset(); return }
    if (step === 'recover' && (!original || original.signature !== saved?.signature)) return
    if (step === 'prepare' && (prepared || !password || !validAmount || !validRecipient || !proverConsent)) return
    if (step === 'simulate' && (!prepared || simulation || !password)) return
    if (step === 'submit' && (!prepared || !simulation)) return

    const controller = new AbortController()
    operation.current = controller
    const { signal } = controller
    setBusy(step)
    setPassword('')
    setError('')
    try {
      if (step === 'prepare') {
        const token = await getAccessTokenSilently({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
        signal.throwIfAborted()
        if (!token) throw new Error('Sign in to authorize the wallet API.')
        if (!canPrepare(mode) || !walletApiConfigured()) throw new Error('The selected private spend is unavailable in the current runtime.')
        const input = { record, passphrase: password, amountLamports: amount, token, signal }
        const next = mode === 'transfer' ? await prepareHumanSprTransfer({ ...input, recipient }) : await prepareHumanSprWithdrawal(input)
        if (signal.aborted) { next.close(); return }
        reviewed.current = { handle: next, controller }
        setPrepared(next)
      } else if (step === 'simulate' && prepared) {
        const receipt = await prepared.approveAndSimulate({ record, passphrase: password, signal })
        signal.throwIfAborted()
        setSimulation(receipt)
      } else if (step === 'submit' && prepared && simulation) {
        const submitted = await prepared.submit({ record, signal }, simulation)
        signal.throwIfAborted()
        reset()
        setAmount('')
        setRecipient('')
        setOriginal(submitted)
        setObserved(undefined)
        readJournal()
      } else if (step === 'recover') {
        const token = await getAccessTokenSilently({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
        signal.throwIfAborted()
        if (!token) throw new Error('Sign in to authorize the wallet API.')
        const recovered = await recoverHumanSprSubmission(record.solanaAddress, signal, createHumanSprRpc(token))
        signal.throwIfAborted()
        if (recovered?.receipt.signature !== saved?.signature) {
          readJournal()
          throw new Error('The saved signature changed. Check the current journal entry.')
        }
        setObserved(recovered ?? undefined)
        setOriginal(recovered?.receipt ?? null)
      }
    } catch (reason) {
      if (signal.aborted) return
      reset()
      readJournal()
      setError(reason instanceof Error ? reason.message : 'This step could not be completed.')
    } finally {
      if (operation.current === controller) { operation.current = null; setBusy(undefined) }
    }
  }

  return <>
    {original && <section aria-label="Original private spend">
      <h3>Original {original.action === 'default-ring-private-sol-transfer' ? 'transfer' : 'self-withdrawal'}</h3>
      <p>Transaction signature · <bdi dir="ltr">{original.signature}</bdi></p>
      <p role="status">{observed ? checkedStatus[observed.outerStatus] : savedStatus[original.state]}
        {observed?.slot && <> Slot {observed.slot}.</>}</p>
      {original.action === 'default-ring-private-sol-transfer' && <p>Private recipient credit requires a separate check in the recipient wallet.</p>}
      {coordinated && storageReady && !prepared && <button type="button" className="button-secondary"
        disabled={Boolean(busy)} onClick={() => void act('recover')}>Check original transaction</button>}
    </section>}
    {(!transfer && !withdrawal) ? <p>{proverUnavailable}</p>
      : !configured || !coordinated ? <p>This runtime cannot prepare a private spend.</p>
      : !signedIn ? <p>Sign in to use the wallet API for private spends.</p> : null}
    {transfer !== withdrawal && <p>{transfer ? 'Self-withdrawal' : 'Private transfer'} is unavailable on this device.</p>}
    {available && !unresolved(original) && <>
      {prepared ? <>
        <SpendTerms review={prepared.review} />
        {simulation ? <>
          <p role="status">Signed simulation passed at slot {simulation.simulatedSlot}. Submission requires your approval.</p>
          <p>Simulated signature · <bdi dir="ltr">{simulation.signature}</bdi></p>
          <button type="button" className="button-primary" disabled={Boolean(busy)}
            onClick={() => void act('submit')}>Submit reviewed {mode === 'withdrawal' ? 'self-withdrawal' : 'transfer'}</button>
        </> : <>
          <label className="modal-field">Passphrase to approve this spend
            <input type="password" autoComplete="off" disabled={Boolean(busy)} value={password} onChange={e => setPassword(e.target.value)} />
          </label>
          <button type="button" className="button-primary" disabled={Boolean(busy) || !password}
            onClick={() => void act('simulate')}>Approve, sign and simulate</button>
        </>}
        <button type="button" className="button-secondary" onClick={() => { reset(); readJournal() }}>Discard review</button>
      </> : <>
        {transfer && withdrawal && <label className="modal-field">Private spend action
          <select value={mode} onChange={e => { reset(); setSelection(e.target.value === 'withdrawal' ? 'withdrawal' : 'transfer'); setRecipient('') }}>
            <option value="transfer">Transfer to a registered recipient</option>
            <option value="withdrawal">Withdraw to my public wallet</option>
          </select>
        </label>}
        {mode === 'transfer' ? <label className="modal-field">Registered recipient’s Solana address
          <input dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} value={recipient}
            onChange={e => { reset(); setRecipient(e.target.value) }} />
        </label> : <p>Withdraw SOL to your public account · <bdi dir="ltr">{record.solanaAddress}</bdi></p>}
        <label className="modal-field">Amount in lamports
          <input inputMode="numeric" value={amount} onChange={e => { reset(); setAmount(e.target.value) }} />
        </label>
        {validAmount && <p>{quantity(amount)}</p>}
        <p>{mode === 'transfer' ? 'This transfer spends one input note and creates two shielded outputs.' : 'This withdrawal spends one input note and returns the change to your shielded wallet.'} Choose an amount that leaves change for your wallet.</p>
        <label className="backup-confirm"><input type="checkbox" checked={proverConsent}
          onChange={e => { if (busy) reset(); setProverConsent(e.target.checked) }} />
          <span>Load the on-device prover (about 12 MB) and generate the proof locally for this {mode === 'withdrawal' ? 'self-withdrawal' : 'transfer'}.</span>
        </label>
        <label className="modal-field">Wallet passphrase to prepare review
          <input type="password" autoComplete="off" value={password} onChange={e => { if (busy) reset(); setError(''); setPassword(e.target.value) }} />
        </label>
        <button type="button" className="button-secondary" disabled={Boolean(busy) || !validAmount || !validRecipient || !password || !proverConsent}
          onClick={() => void act('prepare')}>Prepare {mode === 'withdrawal' ? 'self-withdrawal' : 'transfer'} review on this device</button>
      </>}
    </>}
    {busy && <p role="status">{{ prepare: 'Preparing review…', simulate: 'Signing and simulating…', submit: 'Submitting the reviewed transaction…', recover: 'Checking the original signature…' }[busy]}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>
}

export function SprSpend({ records }: { records: readonly WalletRecord[] }) {
  const { isAuthenticated, isLoading, user } = useAuth0()
  const solanaRecords = records.filter(item => item.solanaAddress)
  const [selected, setSelected] = useState('')
  const record = solanaRecords.find(item => item.id === selected) ?? solanaRecords[0]
  const subject = !isLoading && isAuthenticated ? user?.sub : undefined
  return <section className="card-surface bot-panel" aria-labelledby="spr-spend-heading" style={{ overflowWrap: 'anywhere' }}>
    <h2 id="spr-spend-heading">Spend private SOL</h2>
    {record ? <>
      {solanaRecords.length > 1 && <label className="modal-field">Private spend account
        <select value={record.id} onChange={e => setSelected(e.target.value)}>
          {solanaRecords.map((r, i) => <option key={r.id} value={r.id}>Wallet {i + 1} · {r.solanaAddress.slice(0, 6)}…{r.solanaAddress.slice(-6)}</option>)}
        </select>
      </label>}
      <SpendSession key={JSON.stringify([subject, record.id, record.solanaAddress, record.format, record.salt, record.iv, record.ciphertext,
        canPrepare('transfer'), canPrepare('withdrawal')])} record={record} signedIn={Boolean(subject)} />
    </> : <p>{canPrepare('transfer') || canPrepare('withdrawal') ? 'Create or restore an on-device wallet to use private SOL.' : proverUnavailable}</p>}
  </section>
}
