import './BillingSimulation.css'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BillingOffer, BillingStatus } from './lib/billingContract'
import { openTestSession, readTestLedger, saveAttempt, savedAttempt, selectedTestAccount, selectTestAccount,
  SimulationError, usdc, type TestAccount, type TestAttempt } from './lib/localBillingSimulation'

const modelLabels = { bundle_prepaid: 'Bundled prepaid', individual_prepaid: 'Individual prepaid', pay_per_use: 'Pay per use', free_trial: 'Free trial quota' }
const featureName = (feature: string) => feature === 'ask.text' ? 'Ask' : feature === 'bots.text' ? 'Bots' : feature
const localTime = (iso: string) => new Date(iso).toLocaleString()
const finalErrors: Record<string, string> = {
  order_expired: 'The checkout expired. Review the terms again.', offer_changed: 'The offer changed. Refresh its terms.',
  access_expired_or_missing: 'The allowance has expired or is unavailable.', quota_exhausted: 'The test quota is exhausted.',
  grant_capacity_reached: 'This test ledger has reached its grant limit.', feature_not_included: 'This feature is outside the selected offer.',
}

function Preview({ offer }: { offer: BillingOffer }) {
  return <div>
    <p>Test price <strong>{usdc(offer.price.amountBaseUnits)}</strong> · Valid for {offer.periodSeconds} seconds</p>
    <ul>{offer.features.map(f => <li key={f.feature}>{f.units} {featureName(f.feature)} units
      {f.resetSeconds ? ` per ${f.resetSeconds} seconds` : ' for the period'} · {usdc(f.unitPriceBaseUnits)} allowance per unit</li>)}</ul>
    <p>Included test spending allowance {usdc(offer.allowanceBaseUnits)}.</p>
    {offer.model === 'free_trial' && <p>One trial per test account.</p>}
  </div>
}

function TestLedger({ account }: { account: TestAccount }) {
  const [status, setStatus] = useState<BillingStatus | null>(null)
  const [offerId, setOfferId] = useState('')
  const [pending, setPending] = useState<TestAttempt | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const session = useRef<{ controller: AbortController; token?: string; busy: boolean } | null>(null)

  const run = useCallback(async (attempt?: TestAttempt) => {
    const current = session.current
    if (!current || current.busy) return
    current.busy = true
    setBusy(true)
    setMessage('')
    const signal = current.controller.signal
    try {
      // Persist the action ID before dispatch. A lost response or remount must replay that exact action.
      if (attempt) { saveAttempt(account, attempt); setPending(attempt) }
      else setPending(savedAttempt(account))
      current.token ??= await openTestSession(account, signal)
      const ledger = await readTestLedger(current.token, signal, attempt)
      if (signal.aborted) return
      if (attempt) {
        saveAttempt(account, null)
        setPending(null)
        if (attempt.action === 'checkout') setOfferId('')
      }
      setStatus(ledger)
      if (attempt) setMessage(attempt.action === 'checkout' ? 'Test checkout reconciled.' : 'Test unit recorded.')
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SimulationError && error.code === 'authentication_required') current.token = undefined
      const reason = error instanceof SimulationError ? finalErrors[error.code] : undefined
      if (attempt && reason) { saveAttempt(account, null); setPending(null) }
      setMessage(reason || (attempt ? 'Result unavailable. Retry the saved action to reconcile it.' : 'Test ledger unavailable. Refresh to retry.'))
    } finally {
      current.busy = false
      if (!signal.aborted) setBusy(false)
    }
  }, [account])
  useEffect(() => {
    const controller = new AbortController()
    session.current = { controller, busy: false }
    void run()
    return () => { controller.abort(); session.current = null }
  }, [run])
  useEffect(() => {
    if (busy || !status || message.includes('unavailable')) return
    const deadlines = status.access.filter(g => g.status !== 'expired').flatMap(g => [Date.parse(g.expiresAt),
      ...Object.values(g.remainingUnits).flatMap(f => f.resetsAt ? [Date.parse(f.resetsAt)] : [])])
    if (!deadlines.length) return
    const timer = setTimeout(() => void run(), Math.max(100, Math.min(...deadlines) - Date.parse(status.asOf) + 25))
    return () => clearTimeout(timer)
  }, [busy, status, run, message])

  const offer = status?.offers.find(o => o.id === offerId)
  return <div className="billing-simulation-ledger" aria-label={`Test account ${account} ledger`}>
    <p role="status">{busy ? 'Reading test ledger…' : message}</p>
    <button type="button" disabled={busy} onClick={() => void run()}>Refresh test ledger</button>
    {pending && <div><p>Saved {pending.action === 'checkout' ? `checkout for ${pending.offerId}` : `use of one ${featureName(pending.feature)} unit`}.</p>
      <button type="button" disabled={busy} onClick={() => void run(pending)}>Retry saved test action</button></div>}
    {status && <>
      <label>Test offer <select aria-label="Test offer" value={offerId} disabled={busy || !!pending} onChange={e => setOfferId(e.target.value)}>
        <option value="">Select an offer</option>{status.offers.map(o => <option key={o.id} value={o.id}>{modelLabels[o.model]}</option>)}
      </select></label>
      {offer && <><Preview offer={offer} /><button type="button" disabled={busy || !!pending ||
        (offer.model === 'free_trial' && status.access.some(g => g.offerId === offer.id))}
        onClick={() => void run({ action: 'checkout', offerId: offer.id, version: offer.version, requestId: crypto.randomUUID() })}>
        {offer.model === 'free_trial' ? 'Activate test trial' : 'Confirm test checkout'}</button></>}
      <h3>Test account {account} allowances</h3>
      {!status.access.length && <p>No test allowances.</p>}
      {status.access.map(grant => {
        const terms = status.offers.find(o => o.id === grant.offerId && o.version === grant.offerVersion)
        return <article aria-label={`${terms ? modelLabels[terms.model] : grant.offerId} allowance`} key={grant.grantId}>
          <strong>{terms ? modelLabels[terms.model] : grant.offerId} · {grant.status === 'simulated_active' ? 'Active' : grant.status === 'expired' ? 'Expired' : 'Exhausted'}</strong>
          <p>Expires {localTime(grant.expiresAt)} · Spending allowance remaining {usdc(grant.remainingAllowanceBaseUnits)}</p>
          {Object.entries(grant.remainingUnits).map(([feature, remaining]) => <div key={feature}>
            <p>{featureName(feature)} units remaining <strong>{remaining.units}</strong>{remaining.resetsAt && ` · Reset ${localTime(remaining.resetsAt)}`}</p>
            <button type="button" disabled={busy || !!pending || grant.status !== 'simulated_active' || remaining.units < 1} onClick={() =>
              void run({ action: 'consume', grantId: grant.grantId, feature, usageId: crypto.randomUUID() })}>Use one test {featureName(feature)} unit</button>
          </div>)}
        </article>
      })}
    </>}
  </div>
}

export default function BillingSimulation() {
  const [open, setOpen] = useState(false)
  const [account, setAccount] = useState<TestAccount | ''>(() => { try { return selectedTestAccount() } catch { return '' } })
  return <details className="assistant-plans" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Plans and usage</summary>
    {open && <div className="assistant-plans-content billing-simulation">
      <strong>Local billing SIMULATION</strong>
      <p>Test USDC and assistant units stay in this local ledger until the simulator restarts. Commercial pricing is unpublished. Ask and Bots keep their current limits.</p>
      <label>Test account <select aria-label="Test account" value={account} onChange={e => {
        const next = e.target.value as TestAccount | ''
        try { selectTestAccount(next) } catch { /* Explicit selection remains available in memory. */ }
        setAccount(next)
      }}><option value="">Choose a test account</option><option value="A">Test account A</option><option value="B">Test account B</option></select></label>
      {account && <TestLedger key={account} account={account} />}
    </div>}
  </details>
}
