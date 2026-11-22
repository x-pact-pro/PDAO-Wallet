import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { SolanaSignTransaction } from '@solana/wallet-standard-features'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import { withExchangePaymentLock } from './lib/exchangePurchase'
import { createJobPrivatePayClient, ExpiredPrivateJobQuote, jobInputHash, loadPrivatePayJobs, newPrivatePayJob, storePrivatePayJob, unresolvedPrivatePayJob,
  type JobObservation, type JobPurchase, type JobReview, type JobService } from './lib/exchangeJobPrivatePay'
import { assertFresh, canonical, formatUsdc, PRIVATEPAY_ORIGIN, signPayment, type PaymentProof } from './lib/privatepay'
import type { WalletRecord } from './lib/walletVault'

type Props = { service: JobService; inputText: string; accountScope: string; payer: string; signerId?: string;
  connectedWallets: readonly ConnectedExternalWallet[]; onOpenWallets: () => void }
const client = createJobPrivatePayClient((url, options) => fetch(url, options))

export default function ExchangeJobPrivatePay({ service, inputText, accountScope, payer, signerId, connectedWallets, onOpenWallets }: Props) {
  const [jobs, setJobs] = useState<JobPurchase[]>([])
  const [active, setActive] = useState('')
  const [observation, setObservation] = useState<JobObservation>()
  const [review, setReview] = useState<JobReview>()
  const [proof, setProof] = useState<PaymentProof>()
  const [knownPending, setKnownPending] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [vaults, setVaults] = useState<WalletRecord[]>([])
  const [available, setAvailable] = useState(false)
  const [capabilityMessage, setCapabilityMessage] = useState('Checking hosted job checkout…')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const operation = useRef<AbortController | null>(null)
  const job = jobs.find(item => item.token === active) ?? jobs[0]
  const inputHash = useMemo(() => { try { return jobInputHash(inputText) } catch { return undefined } }, [inputText])
  const previousInput = useRef(inputHash)
  const matchesOriginalInput = job?.inputHash === inputHash
  const external = connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> =>
    wallet.chain === 'solana' && wallet.address === payer && (!signerId || signerId === `external:${wallet.id}`) &&
    (!wallet.solanaChain || wallet.solanaChain === 'solana:mainnet') && wallet.account.chains.includes('solana:mainnet') && wallet.account.features.includes(SolanaSignTransaction))
  const local = vaults.filter(wallet => wallet.solanaAddress === payer && (!signerId || signerId === `vault:${wallet.id}`))
  const oneSigner = external.length + local.length === 1
  const selectedExternal = oneSigner ? external[0] : undefined
  const selectedLocal = oneSigner ? local[0] : undefined
  const originalPayer = payer && job?.payer === payer

  useLayoutEffect(() => {
    operation.current?.abort(); operation.current = null
    setBusy(false); setReview(undefined); setProof(undefined); setKnownPending(false); setPassphrase(''); setObservation(undefined); setMessage('')
    return () => operation.current?.abort()
  }, [active, payer, signerId, selectedExternal?.wallet, selectedExternal?.account, accountScope, service.id])
  useLayoutEffect(() => {
    if (previousInput.current !== inputHash && !job?.submitted) {
      operation.current?.abort(); operation.current = null
      setReview(undefined); setProof(undefined); setPassphrase(''); setBusy(false)
    }
    previousInput.current = inputHash
  }, [inputHash, job?.submitted])

  useEffect(() => {
    let mounted = true
    function restore() {
      try { setJobs(loadPrivatePayJobs(localStorage, accountScope, service)) }
      catch { setMessage('Saved PrivatePAY jobs could not be read. Resolve local recovery storage before paying.') }
    }
    restore(); window.addEventListener('storage', restore)
    void import('./lib/walletVault').then(vault => vault.listWallets()).then(items => { if (mounted) setVaults(items) }).catch(() => {})
    const abort = new AbortController()
    void client.capability(service, abort.signal).then(() => { if (mounted) { setAvailable(true); setCapabilityMessage('') } })
      .catch(error => { if (mounted) { setAvailable(false); setCapabilityMessage(error instanceof Error ? error.message : 'Hosted job checkout could not be checked.') } })
    return () => { mounted = false; abort.abort(); window.removeEventListener('storage', restore) }
  }, [accountScope, service.id, service.kind, service.seller])

  function save(previous: JobPurchase | undefined, next: JobPurchase) {
    storePrivatePayJob(localStorage, accountScope, service, previous, next)
    setJobs(loadPrivatePayJobs(localStorage, accountScope, service))
    return next
  }
  function current(expected: JobPurchase) {
    const latest = loadPrivatePayJobs(localStorage, accountScope, service).find(item => item.token === expected.token)
    if (!latest || canonical(latest) !== canonical(expected)) throw new Error('This purchase changed. Reopen and check the original job.')
    return latest
  }
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return
    const abort = new AbortController()
    operation.current = abort; setBusy(true); setMessage('')
    try { await withExchangePaymentLock(`privatepay:${accountScope}:${service.id}`, async () => { abort.signal.throwIfAborted(); await action(abort.signal) }) }
    catch (error) { if (!abort.signal.aborted) setMessage(error instanceof Error ? error.message : 'Exchange could not confirm this request. Check the original job.') }
    finally { if (operation.current === abort) { operation.current = null; setBusy(false) } }
  }
  function checkCapability() {
    void run(async signal => {
      try { await client.capability(service, signal); setAvailable(true); setCapabilityMessage('') }
      catch (error) { signal.throwIfAborted(); setAvailable(false); setCapabilityMessage(error instanceof Error ? error.message : 'Hosted checkout is unavailable.') }
    })
  }
  async function observe(item: JobPurchase, signal: AbortSignal) {
    const result = await client.observe(item, signal)
    signal.throwIfAborted(); setObservation(result)
    if (result.receiptId && !item.receiptId) save(item, { ...item, receiptId: result.receiptId })
    return result
  }
  function start() {
    void run(async signal => {
      await client.capability(service, signal)
      const saved = loadPrivatePayJobs(localStorage, accountScope, service)
      const original = saved.find(unresolvedPrivatePayJob)
      if (original && (original.payer !== payer || original.paymentId || original.submitted || original.recovery || original.observeOnly)) throw new Error('Open the original PrivatePAY purchase and select its payer.')
      const item = original ?? save(undefined, newPrivatePayJob(service, payer, inputText))
      const next = await client.start(service, item, inputText, signal)
      signal.throwIfAborted(); save(item, next); setActive(next.token)
    })
  }
  function prepare() {
    if (!job || !originalPayer || !oneSigner || !matchesOriginalInput) return
    void run(async signal => {
      const latest = current(job)
      await client.capability(service, signal)
      if ((await observe(latest, signal)).status !== 'awaiting_payment') throw new Error('Exchange is no longer awaiting payment for this job.')
      let inspected: JobReview | undefined
      try { inspected = await client.review(latest, accountScope, signal) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof ExpiredPrivateJobQuote) {
          save(latest, { ...latest, expired: true }); setReview(undefined); setProof(undefined); setPassphrase('')
        }
        throw error
      }
      if (!inspected) { setMessage('The original provider checkout is pending. Check its challenge again.'); return }
      save(latest, { ...latest, quote: { hash: inspected.hash, proofTermsHash: inspected.proofTermsHash, amount: inspected.attempt.intent.amount,
        recipient: inspected.attempt.intent.recipient, expiresAt: inspected.payment.expiresAt } })
      setReview(inspected); setProof(undefined); setKnownPending(false)
    })
  }
  function sign() {
    if (!job || !review || !originalPayer || !oneSigner || !matchesOriginalInput) return
    void run(async signal => {
      const latest = current(job)
      if (latest.submitted || latest.recovery || latest.quote?.hash !== review.hash || (await observe(latest, signal)).status !== 'awaiting_payment') throw new Error('Check this job before signing.')
      try {
        const signed = await signPayment(review.attempt, review.payment, async prepared => {
          signal.throwIfAborted()
          if (selectedLocal) {
            const vault = await import('./lib/walletVault'); signal.throwIfAborted()
            return vault.signPreparedSolanaTransaction(selectedLocal, passphrase, prepared, payer)
          }
          if (!selectedExternal) throw new Error('Select the original signing wallet.')
          return signWithExternalSolanaWallet(selectedExternal, prepared)
        }, () => !signal.aborted)
        current(latest); setProof(signed)
      } finally { if (!signal.aborted) { setPassphrase(''); if (Date.now() >= review.payment.expiresAt) setReview(undefined) } }
    })
  }
  function confirm() {
    if (!job || !review || !proof || !originalPayer || (!job.submitted && !matchesOriginalInput)) return
    void run(async signal => {
      let latest = current(job)
      if (latest.recovery || latest.quote?.hash !== review.hash || latest.submitted !== knownPending) throw new Error('Check the original job before continuing.')
      await client.capability(service, signal)
      if ((await observe(latest, signal)).status !== 'awaiting_payment') { setKnownPending(false); setProof(undefined); return }
      if (!latest.submitted) {
        if (Date.now() >= review.payment.expiresAt) { setProof(undefined); setReview(undefined) }
        assertFresh(review.payment); latest = save(latest, { ...latest, submitted: true })
      }
      setKnownPending(false)
      // Once dispatch starts a missing acknowledgement must never open the signing flow again.
      try {
        const disposition = await client.submit(latest, proof, signal)
        if (disposition === 'pending') { setKnownPending(true); setMessage('Exchange is still processing the original signed proof.'); return }
      } catch (error) {
        setProof(undefined); signal.throwIfAborted()
        throw new Error(`Submission was not confirmed. Check the original job. ${error instanceof Error ? error.message : ''}`.trim())
      }
      setProof(undefined); await observe(latest, signal)
    })
  }

  const pendingCreate = job && !job.paymentId && !job.submitted && !job.recovery && !job.observeOnly && unresolvedPrivatePayJob(job)
  const awaiting = !observation || observation.status === 'awaiting_payment'
  const verifiedReceipt = observation?.receiptId ?? job?.receiptId
  return <section className="service-job-status" aria-label="Job-specific PrivatePAY checkout">
    <h3>PrivatePAY for {service.title}</h3>
    {capabilityMessage && <p role="status">{capabilityMessage}</p>}
    {!available && <button type="button" className="text-action" disabled={busy} onClick={checkCapability}>Check PrivatePAY availability</button>}
    {jobs.length > 1 && <label>Saved private jobs<select disabled={busy} value={job?.token ?? ''} onChange={event => setActive(event.target.value)}>
      {jobs.map(item => <option key={item.token} value={item.token}>{item.jobId ?? 'Original creation request'}</option>)}
    </select></label>}
    {available && (!jobs.some(unresolvedPrivatePayJob) || pendingCreate) && <>
      {!payer && <p>Choose the Solana payer for this service.</p>}
      <button type="button" className="button-secondary" disabled={busy || !payer || Boolean(pendingCreate && !originalPayer)} onClick={start}>
        {pendingCreate ? 'Recover original private quote' : 'Create private job quote'}</button>
      {pendingCreate && <p>Recovery uses the same service input, payer and creation key.</p>}
    </>}
    {job && <>
      <dl className="mandate-terms"><div><dt>Service</dt><dd>{job.serviceId}</dd></div>
        {job.jobId && <div><dt>Original job</dt><dd><code>{job.jobId}</code></dd></div>}
        <div><dt>Original payer</dt><dd><code>{job.payer}</code></dd></div>
        {job.quote && <><div><dt>Buyer total</dt><dd>{formatUsdc(job.quote.amount)} USDC · Solana Mainnet</dd></div>
          <div><dt>Exchange merchant</dt><dd><code>{job.quote.recipient}</code></dd></div>
          <div><dt>Quote expires</dt><dd>{new Date(job.quote.expiresAt).toLocaleString()}</dd></div></>}</dl>
      {job.jobId && <>
        <p><b>Buyer payment</b> {verifiedReceipt || observation?.paymentVerified ? 'Verified by Exchange.' : job.submitted ? 'Submitted. Settlement has not been confirmed.' : 'Unconfirmed.'}</p>
        <p><b>Service fulfillment</b> {verifiedReceipt ? 'Completed with a verified job receipt.' : observation?.status === 'completed' ? 'Exchange reports completion. The job receipt is unverified.' :
          observation?.status === 'recovery_required' || job.recovery ? 'Exchange recovery required.' : observation?.status === 'running' ? 'In progress.' : observation?.status === 'failed' ? 'Failed.' : observation?.status === 'cancelled' ? 'Cancelled.' : 'Awaiting delivery.'}</p>
        {service.seller && <p><b>Seller payout</b> Private seller settlement status is unavailable to buyers.</p>}
        {verifiedReceipt && <a href={`${PRIVATEPAY_ORIGIN}/api/receipts/${verifiedReceipt}`} target="_blank" rel="noreferrer">Open verified job receipt</a>}
        <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(async signal => { await observe(current(job), signal) })}>Check original private job</button>
      </>}
      {job.recovery && <p>Exchange could not reconcile the original checkout. Keep this job ID for support.</p>}
      {job.rejected && <p>Exchange rejected the service input or payer before issuing a job. Correct the request and create a new quote.</p>}
      {job.expired && <p>The original unsigned quote expired.</p>}
      {job.observeOnly && !verifiedReceipt && <p>Check the original job for its current payment and delivery status.</p>}
      {available && job.paymentId && !job.submitted && !job.recovery && !job.observeOnly && !job.expired && !verifiedReceipt && awaiting && <>
        {!matchesOriginalInput ? <p>Restore the original service input to review and sign this job.</p> :
          !originalPayer || !oneSigner ? <p>Select the original signing wallet to review this job. <button type="button" className="text-action" onClick={onOpenWallets}>Open signing wallets</button></p> :
          !review ? <button type="button" className="button-secondary" disabled={busy} onClick={prepare}>Review original job challenge</button> : !proof && <>
            {selectedLocal && <label>Unlock job payer<input type="password" autoComplete="off" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
            <button type="button" className="button-secondary" disabled={busy || Boolean(selectedLocal && !passphrase)} onClick={sign}>Sign reviewed job payment</button></>}
      </>}
      {proof && review && originalPayer && awaiting && !verifiedReceipt && (!job.submitted || knownPending) && <>
        <button type="button" className="button-primary" disabled={busy} onClick={confirm}>{knownPending ? 'Continue with original signed proof' : `Confirm ${formatUsdc(review.attempt.intent.amount)} USDC for this job`}</button>
        {!job.submitted && <button type="button" className="text-action" disabled={busy} onClick={() => { setProof(undefined); setReview(undefined); setPassphrase('') }}>Discard signed approval</button>}
      </>}
      {job.submitted && !proof && !verifiedReceipt && <p>Check this job for settlement and delivery. If it remains unresolved, give Exchange support the original job ID.</p>}
    </>}
    <p role="status">{busy ? 'Checking this PrivatePAY job…' : message}</p>
  </section>
}
