import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import { readExchangeImports, type ImportedExchangeRecord } from './lib/exchangeAccountImport'
import { listWallets, type WalletRecord } from './lib/walletVault'
import { assertCctpIntent, readCctpQuote, type CctpIntent, type CctpNetwork } from './lib/cctpStatus'
import { bridgeAccounts, canSignBridgeStep, usdcDisplay, usdcUnits, type DeskAddress, type DeskPayer } from './lib/cctpDeskAccounts'
import { lockBridge, readBridgeJournal, writeBridgeJournal, type BridgeJournal } from './lib/cctpJournal'
import {
  bridgeMintRecipient, checkBridgeDestination, definitelyNotSubmitted, prepareBridgeStep, submitBridgeStep, observeBridgeStep,
  recoverBridgeStep, freshBridgeAttestation, verifyExternalBridgeDelivery,
  type BridgeReview, type BridgeSubmission,
} from './lib/cctpDeskActions'
import './CrossChainDesk.css'

const networkName = { solana: 'Solana Mainnet', ethereum: 'Ethereum Mainnet' }
const phaseName = { approval: 'USDC approval', burn: 'Source burn', attestation: 'Circle attestation', receive: 'Destination receive', delivered: 'Delivered' }

function sameAddress(network: CctpNetwork, a: string, b: string) {
  return network === 'ethereum' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function AddressSelect({ label, rows, value, disabled, onChange }: {
  label: string; rows: DeskAddress[]; value: string; disabled: boolean; onChange: (id: string) => void
}) {
  return <label>{label}
    <select value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">Choose an account</option>
      {rows.map(row => <option key={row.id} value={row.id}>{row.name} · {row.address}</option>)}
    </select>
  </label>
}

type Prepared = { intent: CctpIntent; review: BridgeReview; payer: DeskPayer; destinationPayer: DeskPayer; revision: number }

async function checkCurrentCircleFee(intent: CctpIntent, signal: AbortSignal) {
  const quote = await readCctpQuote(intent.sourceNetwork, intent.amountUnits, signal)
  if (BigInt(quote.maxFeeUnits) > BigInt(intent.maxFeeUnits)) throw new Error('Circle’s current fee exceeds the reviewed ceiling. Start a new review before burning.')
  return quote
}

export default function CrossChainDesk({ connectedWallets, onOpenWallets, accountScope }: {
  connectedWallets: ConnectedExternalWallet[]; onOpenWallets: () => void; accountScope: string
}) {
  const { getAccessTokenSilently } = useAuth0()
  const [records, setRecords] = useState<WalletRecord[]>([])
  const [imports, setImports] = useState<ImportedExchangeRecord[]>([])
  const [chain, setChain] = useState<CctpNetwork>('ethereum')
  const [amount, setAmount] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [destId, setDestId] = useState('')
  const [receiverId, setReceiverId] = useState('')
  const [journal, setJournal] = useState<BridgeJournal | null>(null)
  const [prepared, setPrepared] = useState<Prepared | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [recoverHash, setRecoverHash] = useState('')
  const [externalReceipt, setExternalReceipt] = useState('')
  const [notice, setNotice] = useState('')
  const [verifiedDelivery, setVerifiedDelivery] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const work = useRef<AbortController | null>(null)
  const journalRef = useRef<BridgeJournal | null>(null)
  const accounts = useMemo(() => bridgeAccounts(records, connectedWallets, imports), [records, connectedWallets, imports])
  const src = journal?.intent.sourceNetwork ?? chain
  const dest = src === 'ethereum' ? 'solana' : 'ethereum'
  const sourceAccounts = accounts.payers.filter(row => row.chain === src && canSignBridgeStep(row, false) && (!journal || sameAddress(src, row.address, journal.intent.sourceOwner)))
  const destAccounts = accounts.payers.filter(row => row.chain === dest && canSignBridgeStep(row, true))
  const receivers = accounts.receivers.filter(row => row.chain === dest)
  const payer = sourceAccounts.find(row => row.id === sourceId)
  const destPayer = destAccounts.find(row => row.id === destId)
  const receiver = receivers.find(row => row.id === receiverId)
  const activePayer = journal?.phase === 'receive' ? destPayer : payer
  const latestPayers = useRef(accounts.payers)
  useLayoutEffect(() => { latestPayers.current = accounts.payers }, [accounts.payers])
  const preferredPayer = journal?.destinationPayer
  useEffect(() => {
    if (!prepared?.payer.local) {
      setLocalWalletUnlocked(false)
      return
    }
    setLocalWalletUnlocked(false)
    setPassphrase('')
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(prepared.payer.local!.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [prepared?.payer.local?.id])

  useEffect(() => {
    if (preferredPayer) {
      const match = accounts.payers.find(row => row.id === preferredPayer.id && sameAddress(dest, row.address, preferredPayer.address))
      if (match) setDestId(previous => previous || match.id)
    }
  }, [accounts.payers, dest, preferredPayer])

  function showJournal(value: BridgeJournal | null) {
    journalRef.current = value
    setJournal(value)
  }
  useEffect(() => {
    let active = true
    function sync() {
      try {
        const next = readBridgeJournal(accountScope)
        if (next?.revision !== journalRef.current?.revision) {
          setPrepared(null)
          setPassphrase('')
          setVerifiedDelivery('')
        }
        showJournal(next)
        setImports(readExchangeImports(localStorage, accountScope))
      } catch (reason) { setError(reason instanceof Error ? reason.message : 'Wallet storage is unavailable.') }
    }
    sync()
    void listWallets().then(rows => { if (active) setRecords(rows) }).catch(() => {})
    window.addEventListener('storage', sync)
    return () => { active = false; work.current?.abort(); window.removeEventListener('storage', sync) }
  }, [accountScope])

  function clearReview() {
    setPrepared(null)
    setPassphrase('')
    setError('')
    setNotice('')
  }

  async function run(operation: (signal: AbortSignal) => Promise<void>) {
    if (work.current) return
    const task = new AbortController()
    work.current = task
    setBusy(true)
    setError('')
    setNotice('')
    try { await operation(task.signal) }
    catch (reason) { if (!task.signal.aborted) setError(reason instanceof Error ? reason.message : 'The bridge operation could not be completed.') }
    finally { if (work.current === task) { work.current = null; if (!task.signal.aborted) setBusy(false) } }
  }

  function current(expected: number) {
    const stored = readBridgeJournal(accountScope)
    if ((stored?.revision ?? 0) !== expected) {
      showJournal(stored)
      setPrepared(null)
      throw new Error('The saved transfer changed. Review its current status.')
    }
    return stored
  }
  function save(next: Omit<BridgeJournal, 'revision'>) {
    showJournal(writeBridgeJournal(accountScope, journalRef.current?.revision ?? 0, next))
  }

  function review() {
    clearReview()
    void run(async signal => {
      const saved = current(journal?.revision ?? 0)
      if (saved?.submission || (saved && !['approval', 'burn', 'receive'].includes(saved.phase))) throw new Error('Check the original transaction status before continuing.')
      if (!activePayer || !destPayer) throw new Error('Choose the accounts that will sign the source and destination steps.')
      let intent: CctpIntent
      let quoteExpiry = 0
      if (saved) intent = saved.intent
      else {
        if (!payer || !destPayer || !receiver) throw new Error('Choose the source payer, destination payer and recipient.')
        const amountUnits = String(usdcUnits(amount))
        const quote = await readCctpQuote(src, amountUnits, signal)
        intent = { sourceNetwork: src, destinationNetwork: dest, sourceOwner: payer.address, destinationOwner: receiver.address,
          mintRecipient: bridgeMintRecipient(dest, receiver.address), amountUnits, maxFeeUnits: quote.maxFeeUnits,
          minimumReceiveUnits: quote.minimumReceiveUnits }
        assertCctpIntent(intent)
        quoteExpiry = quote.expiresAt
      }
      const step = saved?.phase === 'receive' ? 'receive' : 'source'
      const [destFees, result] = await Promise.all([
        step === 'source' ? checkBridgeDestination(intent, destPayer, signal, getAccessTokenSilently) : [],
        prepareBridgeStep(step, intent, activePayer, saved, signal, getAccessTokenSilently),
      ])
      if (step === 'source' && Date.now() >= quoteExpiry) await checkCurrentCircleFee(intent, signal)
      signal.throwIfAborted()
      current(saved?.revision ?? 0)
      setPrepared({ intent, review: { ...result, fees: [...result.fees, ...destFees] },
        payer: activePayer, destinationPayer: destPayer, revision: saved?.revision ?? 0 })
    })
  }

  function sign() {
    if (!prepared) return
    const original = prepared
    const secret = passphrase
    if (original.payer.local && !localWalletUnlocked) {
      setError('Unlock PDAO Wallet on this device before signing this reviewed bridge step.')
      return
    }
    setPrepared(null)
    setPassphrase('')
    void run(async signal => lockBridge(accountScope, async () => {
      const existing = current(original.revision)
      let feeExpiry = Number.POSITIVE_INFINITY
      const valid = () => {
        signal.throwIfAborted()
        if (Date.now() >= feeExpiry) throw new Error('The Circle fee quote expired. Review this step again.')
        for (const reviewed of [original.payer, original.destinationPayer]) {
          const selected = latestPayers.current.find(row => row.id === reviewed.id && row.address === reviewed.address)
          if (!selected || selected.external !== reviewed.external || selected.local?.ciphertext !== reviewed.local?.ciphertext ||
              !canSignBridgeStep(selected, selected.chain === original.intent.destinationNetwork)) {
            throw new Error('A selected signer changed. Review this step again.')
          }
        }
      }
      valid()
      if (original.review.phase !== 'receive') {
        await checkBridgeDestination(original.intent, original.destinationPayer, signal, getAccessTokenSilently)
        const quote = await checkCurrentCircleFee(original.intent, signal)
        feeExpiry = quote.expiresAt
        valid()
      }
      if (original.review.phase === 'receive' && original.review.network === 'solana') {
        if (!existing) throw new Error('The original burn is required before signing a receive transaction.')
        const fresh = await freshBridgeAttestation(existing, signal, getAccessTokenSilently)
        const reviewed = original.review.attestation
        if (!fresh || !reviewed || fresh.sourceTransaction !== reviewed.sourceTransaction || fresh.message !== reviewed.message ||
            fresh.attestation !== reviewed.attestation || fresh.nonce !== reviewed.nonce) throw new Error('Circle’s attestation changed. Review the destination receive again.')
        valid()
      }
      const base = { ...(existing ?? { version: 1 as const, intent: original.intent, phase: original.review.phase }),
        destinationPayer: { id: original.destinationPayer.id, address: original.destinationPayer.address } }
      if (existing?.submission) throw new Error('The original transaction must be checked first.')
      // Confirm durable storage before the adapter requests a wallet signature.
      save({ ...base, phase: original.review.phase })
      const persist = (submission: BridgeSubmission) => save({ ...base, phase: original.review.phase, submission })
      try {
        if (original.payer.local) {
          const vault = await import('./lib/walletVault')
          if (secret) await vault.unlockWallet(original.payer.local, secret)
          if (!vault.isWalletSessionUnlocked(original.payer.local.id)) {
            setLocalWalletUnlocked(false)
            throw new Error('Unlock this wallet on this device before signing the bridge step.')
          }
          setLocalWalletUnlocked(true)
        }
        await submitBridgeStep(original.review, original.intent, original.payer, undefined, persist, valid, signal, getAccessTokenSilently)
      } catch (reason) {
        if (definitelyNotSubmitted(reason) && journalRef.current?.submission) {
          save({ ...base, phase: original.review.phase, submission: undefined })
        }
        throw reason
      }
      if (!signal.aborted) setNotice('The transaction reference is saved. Check its finalized status.')
    }))
  }

  async function unlockPreparedWallet() {
    const record = prepared?.payer.local
    if (!record || !passphrase || busy) return
    setError('')
    try {
      const { unlockWallet } = await import('./lib/walletVault')
      await unlockWallet(record, passphrase)
      setPassphrase('')
      setLocalWalletUnlocked(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not unlock this wallet on this device.')
    }
  }

  function advance() {
    clearReview()
    void run(async signal => lockBridge(accountScope, async () => {
      const saved = current(journal?.revision ?? 0)
      if (!saved) return
      if (saved.phase === 'delivered' && saved.destinationReference) {
        const result = await verifyExternalBridgeDelivery(saved, saved.destinationReference, signal, getAccessTokenSilently)
        if (!result.reference || result.reference !== saved.destinationReference) throw new Error('The recorded destination receipt could not be verified.')
        save({ ...saved, deliveredReceipt: result })
        setVerifiedDelivery(result.reference)
        return
      }
      if (saved.phase === 'attestation') {
        const proof = await freshBridgeAttestation(saved, signal, getAccessTokenSilently)
        if (proof) { save({ ...saved, phase: 'receive' }); setNotice(`Attested net amount ${usdcDisplay(proof.receiveUnits)}.`) }
        else setNotice('Circle is still processing the original burn. Check again later.')
        return
      }
      if (!saved.submission) return
      const observation = await observeBridgeStep(saved, signal, getAccessTokenSilently)
      if (observation.status === 'pending') { setNotice('Waiting for finalized chain evidence.'); return }
      if (observation.status === 'failed') {
        save({ ...saved, submission: undefined })
        setNotice('The chain finalized this transaction as failed. Review a new attempt.')
        return
      }
      if (saved.phase === 'approval') save({ ...saved, phase: 'burn', submission: undefined })
      else if (saved.phase === 'burn' && observation.sourceMessage) save({ ...saved, phase: 'attestation', sourceMessage: observation.sourceMessage,
        sourceReference: observation.reference, submission: undefined })
      else if (saved.phase === 'receive') {
        const delivery = await verifyExternalBridgeDelivery(saved, observation.reference, signal, getAccessTokenSilently)
        if (delivery.reference !== observation.reference) throw new Error('The original destination reference changed.')
        save({ ...saved, destinationReference: observation.reference, phase: 'delivered', deliveredReceipt: delivery, submission: undefined })
        setVerifiedDelivery(observation.reference)
      }
      else throw new Error('Finalized evidence did not match the saved transfer.')
    }))
  }

  function recover() {
    void run(async signal => lockBridge(accountScope, async () => {
      const saved = current(journal?.revision ?? 0)
      if (!saved?.submission) throw new Error('No wallet handoff is waiting for a transaction hash.')
      const submission = await recoverBridgeStep(saved, recoverHash.trim(), signal, getAccessTokenSilently)
      save({ ...saved, submission })
      setRecoverHash('')
      setNotice('The original transaction hash is saved. Check its status.')
    }))
  }

  function checkExternalReceipt() {
    clearReview()
    void run(async signal => lockBridge(accountScope, async () => {
      const saved = current(journal?.revision ?? 0)
      if (!saved || !['attestation', 'receive'].includes(saved.phase)) throw new Error('Recover the original finalized source burn first.')
      const delivery = await verifyExternalBridgeDelivery(saved, externalReceipt.trim(), signal, getAccessTokenSilently)
      if (!delivery.reference) throw new Error('Missing finalized destination reference.')
      save({ ...saved, destinationReference: delivery.reference, deliveredReceipt: delivery, submission: undefined, phase: 'delivered' })
      setVerifiedDelivery(delivery.reference)
      setExternalReceipt('')
    }))
  }

  function reset() {
    void run(async () => lockBridge(accountScope, async () => {
      const saved = current(journal?.revision ?? 0)
      if (!saved || saved.submission || !['burn', 'approval', 'delivered'].includes(saved.phase)) throw new Error('Complete recovery of the original transfer first.')
      showJournal(writeBridgeJournal(accountScope, saved.revision, null))
      clearReview(); setAmount(''); setDestId(''); setReceiverId(''); setSourceId('')
    }))
  }

  const intent = prepared?.intent ?? journal?.intent
  const submission = journal?.submission
  const ambiguous = submission && !submission.reference
  return <section className="cctp-desk card-surface" aria-labelledby="cctp-title" aria-busy={busy}>
    <h2 id="cctp-title">Bridge native USDC</h2>
    <p>Move Circle USDC between Ethereum and Solana Mainnet using CCTP Standard. The source account burns USDC. The destination payer submits Circle’s attestation to mint USDC for the selected recipient.</p>
    {!journal && <div className="cctp-fields">
      <label>Route<select value={chain} disabled={busy} onChange={e => {
        clearReview(); setChain(e.target.value as CctpNetwork); setSourceId(''); setReceiverId(''); setDestId('')
      }}><option value="ethereum">Ethereum to Solana</option><option value="solana">Solana to Ethereum</option></select></label>
      <label>Amount (USDC)<input inputMode="decimal" placeholder="0.000000" value={amount} disabled={busy}
        onChange={e => { clearReview(); setAmount(e.target.value) }} /></label>
    </div>}
    <div className="cctp-fields">
      {(!journal || ['approval', 'burn'].includes(journal.phase)) && <AddressSelect label={`${networkName[src]} source payer`}
        rows={sourceAccounts} value={sourceId} disabled={busy || !!submission} onChange={id => { clearReview(); setSourceId(id) }} />}
      {(!journal || ['approval', 'burn', 'receive'].includes(journal.phase)) && <AddressSelect label={`${networkName[dest]} destination payer`}
        rows={destAccounts} value={destId} disabled={busy || !!submission} onChange={id => { clearReview(); setDestId(id) }} />}
      {!journal && <AddressSelect label={`${networkName[dest]} registered recipient`} rows={receivers} value={receiverId}
        disabled={busy} onChange={id => { clearReview(); setReceiverId(id) }} />}
    </div>
    {(!activePayer || !journal && (!receiver || !destPayer)) && !submission && journal?.phase !== 'delivered' &&
      <div className="cctp-actions"><button type="button" className="button-secondary" onClick={onOpenWallets}>Manage wallet accounts</button></div>}
    {intent && <>
      <h3>{journal?.phase === 'delivered' && verifiedDelivery !== journal.destinationReference ? 'Saved destination receipt' : journal ? phaseName[journal.phase] : 'Transfer review'}</h3>
      <dl><div><dt>Route</dt><dd>{networkName[src]} → {networkName[dest]}</dd></div>
        <div><dt>Source payer</dt><dd>{intent.sourceOwner}</dd></div><div><dt>Destination recipient</dt><dd>{intent.destinationOwner}</dd></div>
        <div><dt>USDC mint recipient</dt><dd>{intent.mintRecipient}</dd></div>
        {(prepared?.destinationPayer.address ?? journal?.destinationPayer?.address) &&
          <div><dt>Destination fee payer</dt><dd>{prepared?.destinationPayer.address ?? journal?.destinationPayer?.address}</dd></div>}
        <div><dt>Amount to burn</dt><dd>{usdcDisplay(intent.amountUnits)}</dd></div>
        <div><dt>Maximum Circle fee</dt><dd>{usdcDisplay(intent.maxFeeUnits)}</dd></div>
        <div><dt>Minimum to receive</dt><dd>{usdcDisplay(intent.minimumReceiveUnits)}</dd></div>
        {prepared && <><div><dt>Signing account</dt><dd>{prepared.payer.address}</dd></div>
          {prepared.review.fees.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</>}
        {journal?.sourceReference && <div><dt>Finalized source transaction</dt><dd>{journal.sourceReference}</dd></div>}
        {submission?.reference && <div><dt>Submitted transaction</dt><dd>{submission.reference}</dd></div>}
        {journal?.destinationReference && <div><dt>{verifiedDelivery === journal.destinationReference ? 'Verified destination transaction' : 'Recorded destination transaction'}</dt><dd>{journal.destinationReference}</dd></div>}
        {journal?.deliveredReceipt && <div><dt>Recorded net delivery</dt><dd>{usdcDisplay(journal.deliveredReceipt.receiveUnits)}</dd></div>}
      </dl>
    </>}
    {ambiguous && <label className="cctp-control">Original Ethereum transaction hash
      <input value={recoverHash} onChange={e => setRecoverHash(e.target.value)} placeholder="0x…" spellCheck={false} /></label>}
    {journal && ['receive', 'attestation'].includes(journal.phase) && <details className="cctp-relayer-recovery">
      <summary>Verify a destination transaction submitted by a relayer</summary>
      <label className="cctp-control">{networkName[dest]} destination {dest === 'solana' ? 'signature' : 'hash'}
        <input value={externalReceipt} onChange={e => setExternalReceipt(e.target.value)} autoComplete="off" spellCheck={false} /></label>
      <button type="button" className="button-secondary" disabled={busy || !externalReceipt.trim()} onClick={checkExternalReceipt}>Verify relayer receipt</button>
    </details>}
    {prepared?.payer.local && !localWalletUnlocked && <div className="cctp-control">
      <label>Unlock PDAO Wallet on this device
        <input type="password" value={passphrase} autoComplete="current-password" onChange={e => setPassphrase(e.target.value)} /></label>
      <button type="button" className="button-secondary" disabled={busy || !passphrase} onClick={() => void unlockPreparedWallet()}>Unlock once</button>
      <small>Unlock stays in memory until five minutes of inactivity or page close.</small>
    </div>}
    {prepared?.payer.local && localWalletUnlocked && <p role="status">PDAO Wallet is unlocked on this device. Approve each bridge transaction here.</p>}
    <div className="cctp-actions">
      {ambiguous ? <button type="button" className="button-secondary" disabled={busy || !recoverHash.trim()} onClick={recover}>Recover original transaction</button>
        : submission || journal?.phase === 'attestation' ? <button type="button" className="button-secondary" disabled={busy} onClick={advance}>
          {journal?.phase === 'attestation' ? 'Check Circle attestation' : 'Check finalized transaction'}</button>
        : prepared ? <button type="button" className="button-primary" disabled={busy || !activePayer || !destPayer || !!prepared.payer.local && !localWalletUnlocked} onClick={sign}>
          {prepared.review.phase === 'approval' ? 'Sign exact USDC approval' : prepared.review.phase === 'burn' ? 'Sign source burn' : 'Sign destination receive'}</button>
        : journal?.phase !== 'delivered' && <button type="button" className="button-secondary" disabled={busy || !activePayer || !destPayer || !journal && (!receiver || !amount.trim())}
          onClick={review}>{journal?.phase === 'receive' ? 'Review destination receive' : 'Review source transaction'}</button>}
      {journal && !submission && ['approval', 'burn', 'delivered'].includes(journal.phase) &&
        <button type="button" className="button-secondary" disabled={busy} onClick={reset}>Start a new review</button>}
      {journal?.phase === 'delivered' && journal.destinationReference &&
        <button type="button" className="button-secondary" disabled={busy} onClick={advance}>Verify saved destination receipt</button>}
    </div>
    <p role="status">{busy ? 'Working on the selected step…' : notice}</p>
    {error && <p role="alert" className="cctp-error">{error}</p>}
  </section>
}
