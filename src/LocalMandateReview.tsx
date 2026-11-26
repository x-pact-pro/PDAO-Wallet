import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { StandardEvents, type StandardEventsFeature } from '@wallet-standard/features'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import { approveLocalMandate, mandateScope, MAX_MANDATE_BYTES, ownerSigner, readApprovedMandate,
  readSignedRevocation, readSourceMandate, revokeLocalMandate, supportsOwnerMessage, verifyMandateExport,
  verifyRevocationExport, type ApprovedMandate, type LocalMandate, type PrivacyMode, type SignedRevocation,
  type SourceMandate } from './lib/localMandate'
import { SOL_ASSET } from './lib/spr-bot-wire.mjs'
import './LocalMandateReview.css'

function Term({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd dir="ltr">{children}</dd></div>
}

export function MandateTerms({ mandate: m }: { mandate: LocalMandate }) {
  const sol = m.assetMint === SOL_ASSET
  const units = sol ? 'lamports' : 'input asset base units'
  const action = { private_transfer: 'Private transfer', trade: 'Public trade', unshield: 'Public withdrawal (unshield)' }[m.action]
  return <div className="mandate-terms">
    <h4>{action}</h4>
    <p>{m.action === 'private_transfer' ? 'The Default Ring keeps the asset and amount confidential. Sender and recipient addresses are public.'
      : m.action === 'trade' ? 'This policy permits a trade on a public venue. Any output must go to the signed beneficiary.'
        : 'Unshielding moves the asset to the public destination. The asset and amount are visible on Solana.'}</p>
    <dl>
      <Term label="Mandate ID">{m.mandateId}</Term>
      <Term label="Owner">{m.owner}</Term>
      <Term label="Dedicated source account">{m.sourceAccount}</Term>
      <Term label="Authorized agent">{m.agent}</Term>
      <Term label="Network">{m.network}</Term>
      <Term label="Ring program">{m.ringProgram}</Term>
      <Term label="Signed privacy mode">{m.privacy === 'mixed' ? 'Mixed' : 'Private only'}</Term>
      <Term label="Venue">{m.venue}</Term>
      <Term label={m.action === 'trade' ? 'Input mint / native SOL identifier' : 'Asset mint / native SOL identifier'}>{m.assetMint}</Term>
      <Term label={m.action === 'trade' ? 'Output mint / native SOL identifier' : m.action === 'unshield' ? 'Public beneficiary account' : 'Registered recipient owner'}>{m.destination}</Term>
      {m.action === 'trade' && <>
        <Term label="Public trade beneficiary account">{m.beneficiary}</Term>
        <Term label="Minimum exchange rate">{m.minRateNumerator} output base units per {m.minRateDenominator} input base units</Term>
      </>}
    </dl>
    <h4>Spending limits</h4>
    {sol && <p>SOL spend caps include the order amount and its fee allowance.</p>}
    <table><caption>Maximum authorized amounts</caption>
      <thead><tr><th scope="col">Period</th><th scope="col">Spend ({units})</th><th scope="col">SOL fees (lamports)</th></tr></thead>
      <tbody>{[['Per order', m.maxOrderUnits, m.maxOrderFee], ['Per UTC day', m.maxDailyUnits, m.maxDailyFee], ['Lifetime', m.maxTotalUnits, m.maxTotalFee]].map(([period, amount, fee]) =>
        <tr key={period}><th scope="row">{period}</th><td>{amount}</td><td>{fee}</td></tr>)}</tbody>
    </table>
    <dl>
      <Term label="Maximum order count">{m.maxOrders}</Term>
      <Term label="Valid from (UTC)">{new Date(m.validFrom).toISOString()}</Term>
      <Term label="Expires at (UTC)">{new Date(m.expiresAt).toISOString()}</Term>
    </dl>
  </div>
}

type Props = { connectedWallets: readonly ConnectedExternalWallet[]; privacyMode: PrivacyMode; approvalEnabled?: boolean }
type Review = { kind: 'approve'; request: SourceMandate; output?: ApprovedMandate } |
  { kind: 'revoke'; request: ApprovedMandate; output?: SignedRevocation }

function FilePicker({ label, onFile }: { label: string; onFile: (file: File) => void }) {
  return <label className="mandate-file">{label}
    <input type="file" accept=".json,application/json" onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file) onFile(file)
    }} />
  </label>
}

export function LocalMandateReview(props: Props) {
  const owners = props.connectedWallets.filter(w => w.chain === 'solana').map(w => [w.id, w.address, w.solanaChain]).sort()
  return <ReviewSession key={JSON.stringify([props.privacyMode, props.approvalEnabled ?? true, owners])} {...props} />
}

function ReviewSession({ connectedWallets, privacyMode, approvalEnabled = true }: Props) {
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState<'reading' | 'signing'>()
  const [status, setStatus] = useState('')
  const [now, setNow] = useState(Date.now)
  const work = useRef<AbortController | null>(null)
  const wallets = useRef(connectedWallets)
  const owner = review?.request.mandate.owner
  const signer = owner && ownerSigner(connectedWallets, owner)
  const expiry = review?.kind === 'approve' ? review.request.mandate.expiresAt : undefined
  const expired = expiry !== undefined && now >= expiry
  const clear = useCallback((notice = '') => {
    work.current?.abort()
    work.current = null
    setReview(undefined)
    setBusy(undefined)
    setStatus(notice)
  }, [])
  useLayoutEffect(() => { wallets.current = connectedWallets }, [connectedWallets])
  useLayoutEffect(() => () => work.current?.abort(), [])
  useLayoutEffect(() => {
    if (!signer) return
    const events = (signer.wallet.features as Partial<StandardEventsFeature>)[StandardEvents]
    return events?.on('change', change => {
      if ((change.accounts && !change.accounts.some(a => supportsOwnerMessage(a, owner))) ||
          (change.chains && !change.chains.includes('solana:mainnet')) || !ownerSigner(wallets.current, owner)) {
        clear('The signing account changed. Import the file again to review it.')
      }
    })
  }, [signer, owner, clear])
  useEffect(() => {
    if (expiry === undefined) return
    const expiresAt = expiry
    let timer: ReturnType<typeof setTimeout>
    function tick() {
      const time = Date.now()
      setNow(time)
      if (time < expiresAt) timer = setTimeout(tick, Math.min(expiresAt - time, 2_147_000_000))
      else clear('This mandate has expired. Import a new source-signed request.')
    }
    tick()
    return () => clearTimeout(timer)
  }, [expiry, clear])

  async function importFile(file: File, kind: 'approve' | 'revoke' | 'signed-revoke') {
    if (kind === 'approve' && !approvalEnabled) return
    const previous = review
    if (kind === 'signed-revoke') {
      if (previous?.kind !== 'revoke') return
      work.current?.abort()
      setReview({ kind: 'revoke', request: previous.request })
    } else clear()
    const operation = new AbortController()
    work.current = operation
    setBusy('reading')
    try {
      if (file.size > MAX_MANDATE_BYTES) throw new Error('Choose a JSON file of 16 KiB or less.')
      const text = await file.text()
      if (operation.signal.aborted) return
      if (kind === 'approve') {
        setReview({ kind, request: readSourceMandate(text, privacyMode) })
        setStatus('Dedicated source signature verified.')
      } else if (kind === 'revoke') {
        setReview({ kind, request: readApprovedMandate(text) })
        setStatus('Prior owner approval and dedicated source signature verified.')
      } else if (previous?.kind === 'revoke') {
        setReview({ ...previous, output: readSignedRevocation(text, previous.request) })
        setStatus('Signed revocation verified for this mandate.')
      }
      setNow(Date.now())
    } catch (error) {
      if (!operation.signal.aborted) setStatus(error instanceof Error ? error.message : 'Could not verify this file.')
    } finally {
      if (work.current === operation) { work.current = null; setBusy(undefined) }
    }
  }
  async function sign() {
    if (!review || !signer || review.output || work.current || (review.kind === 'approve' && !approvalEnabled)) return
    const operation = new AbortController()
    work.current = operation
    setBusy('signing')
    setStatus('Waiting for the owner wallet to sign the offline message.')
    const context = { wallets: () => wallets.current, mode: () => privacyMode, signal: operation.signal }
    try {
      const next = review.kind === 'approve'
        ? { ...review, output: await approveLocalMandate(review.request, context) }
        : { ...review, output: await revokeLocalMandate(review.request, context) }
      if (operation.signal.aborted) return
      setReview(next)
      setStatus(review.kind === 'approve' ? 'Signed mandate verified. Your export is ready.' : 'Signed revocation verified. Deliver it to the same local executor.')
    } catch {
      if (!operation.signal.aborted) setStatus('Signing was cancelled or the signature could not be verified. Review the owner and retry.')
    } finally {
      if (work.current === operation) { work.current = null; setBusy(undefined) }
    }
  }
  function download() {
    if (!review?.output || work.current || (review.kind === 'approve' && !approvalEnabled)) return
    try {
      if (review.kind === 'approve' && !ownerSigner(wallets.current, review.request.mandate.owner)) {
        clear('The owner wallet disconnected. Reconnect and review the file again.')
        return
      }
      const json = review.kind === 'approve' ? verifyMandateExport(review.output, privacyMode) : verifyRevocationExport(review.request, review.output)
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      try {
        const link = document.createElement('a')
        link.href = url
        link.download = `${review.kind === 'approve' ? 'mandate' : 'revoke'}-${review.request.mandate.mandateId}.json`
        link.click()
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
    } catch {
      clear('Export verification failed. Import the files again to review them.')
    }
  }
  return <section className="local-mandate" aria-label="Local mandate review">
    <h3>Review a local mandate</h3>
    <div className="mandate-files">
      {approvalEnabled ? <FilePicker label="Approve a source-signed mandate" onFile={f => void importFile(f, 'approve')} />
        : <p>Save your privacy choice to review a new mandate.</p>}
      <FilePicker label="Revoke a previously owner-signed mandate" onFile={f => void importFile(f, 'revoke')} />
    </div>
    <p role="status">{busy === 'reading' ? 'Verifying file…' : status}</p>
    {review && <>
      {review.kind === 'approve' && privacyMode === 'public_only' && <p>Your Public only draft permits this public trade. The signed Mixed mode applies to the single trade shown below.</p>}
      <MandateTerms mandate={review.request.mandate} />
      {review.kind === 'approve'
        ? <p>Approval signs an offline policy for your reviewed local executor. Installing it there permits policy checks. Trading and transfers require separate execution.</p>
        : <>
          <dl className="mandate-digest"><Term label="Mandate digest (SHA-256)">{mandateScope(review.request.mandate).mandateDigest}</Term></dl>
          <p>Deliver the signed revocation to the same local executor where you installed this mandate. It blocks new orders when that executor processes it. Previously claimed orders may still require reconciliation.</p>
          <p>Downloading leaves the executor policy, on-chain permissions and wallet signer unchanged.</p>
          <FilePicker label="Verify an existing signed revocation for this mandate" onFile={f => void importFile(f, 'signed-revoke')} />
        </>}
      {!review.output && (signer ? <p>Owner wallet · {signer.name}</p>
        : <p>Connect the listed owner in Wallets using a Solana mainnet wallet that supports message signing, then import the file again.</p>)}
      <div className="mandate-actions">
        {review.output ? <button type="button" onClick={download}>{review.kind === 'approve' ? 'Download verified mandate' : 'Download signed revocation'}</button>
          : <button type="button" disabled={!!busy || !signer || expired} onClick={() => void sign()}>{review.kind === 'approve' ? 'Approve and sign offline' : 'Sign local revocation'}</button>}
        <button type="button" onClick={() => clear()}>{busy === 'signing' ? 'Cancel signing' : 'Clear review'}</button>
      </div>
    </>}
  </section>
}
