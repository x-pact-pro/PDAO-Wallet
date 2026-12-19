import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { formatUnits } from 'ethers'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import { delegatedTradeUserMessage } from './lib/operationUserMessage'
import { ownerSigner } from './lib/localMandate'
import { isWalletSessionUnlocked, listWallets, signSolanaMessage, type WalletRecord } from './lib/walletVault'
import {
  approveDelegation, buildDelegationMandate, createDelegatedTradingClient, delegationAsset, delegationScope, readDelegationApprovals,
  delegationDraftFromAmounts, saveDelegationApproval, signDelegationRevocation, signDelegationSourceBinding, strategyFromSavedPolicy, tradeStrategyLabels,
  type ApprovedDelegation, type DelegationAvailability, type DelegationStatus,
  type LocalMandateSigner,
  validTradeReference, type DelegatedTradeReceipt, type OriginalTradeReference, type PreparedDelegation, type PublicTradeMandate, type TradeStrategy,
} from './lib/delegatedTrading'
import { executeNextDelegatedTrade, readLatestLocalTradeExecution, type LocalTradeExecutionResult } from './lib/delegatedTradeExecutor'

export type DelegatedTradingProps = {
  accountScope: string
  connectedWallets: readonly ConnectedExternalWallet[]
  activationAllowed: boolean
  strategy: string
}

type Activity = 'capabilities' | 'prepare' | 'install' | 'status' | 'revoke'
type StoredStatus = DelegationStatus | 'not-found' | 'unverified' | 'revoked'
const limits = [
  { period: 'Per order', spendInput: 'maxOrderSpend', units: 'maxOrderUnits', reserveInput: 'maxOrderReserveSol', reserve: 'maxOrderFee' },
  { period: 'Per UTC day', spendInput: 'maxDailySpend', units: 'maxDailyUnits', reserveInput: 'maxDailyReserveSol', reserve: 'maxDailyFee' },
  { period: 'Lifetime', spendInput: 'maxTotalSpend', units: 'maxTotalUnits', reserveInput: 'maxTotalReserveSol', reserve: 'maxTotalFee' },
] as const

function formattedUnits(value: string | bigint, decimals: number, symbol: string) {
  const amount = formatUnits(value, decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  return `${amount} ${symbol}`
}

function formattedPercent(basisPoints: number) { return `${(basisPoints / 100).toFixed(2)}%` }

function Field({ name, children, numeric = false, decimal = false, maxLength = 44 }: {
  name: string; children: ReactNode; numeric?: boolean; decimal?: boolean; maxLength?: number
}) {
  return <label>{children}<input name={name} required maxLength={maxLength}
    inputMode={decimal ? 'decimal' : numeric ? 'numeric' : 'text'}
    pattern={decimal ? '(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)' : numeric ? '[0-9]+' : undefined}
    spellCheck={false} autoComplete="off" /></label>
}

function DelegationForm({ owners, sourceWallets, strategy, disabled, onReview }: { owners: string[]; sourceWallets: string[]; strategy: TradeStrategy; disabled: boolean; onReview: (form: FormData) => void }) {
  const [direction, setDirection] = useState('sol')
  const input = direction === 'sol' ? 'SOL' : 'USDC'
  const output = direction === 'sol' ? 'USDC' : 'SOL'
  return <form onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); onReview(new FormData(event.currentTarget)) }}>
    <fieldset disabled={disabled}>
      <legend>Trading limits</legend>
      <p>Saved strategy · <strong>{tradeStrategyLabels[strategy]}</strong></p>
      <p>Choose a dedicated wallet in your local vault. It must be unlocked here to sign limits and run the executor. The owner signs the trading limits before any order can be sent.</p>
      <div className="bot-form-grid">
        <label>Owner wallet<select name="owner" required>{owners.map(owner => <option key={owner} value={owner}>{owner}</option>)}</select></label>
        <Field name="agent">Trusted agent address</Field>
        <label>Dedicated local trading wallet<select name="sourceAccount" required defaultValue="">
          <option value="" disabled>Select a wallet in this vault</option>
          {sourceWallets.map(address => <option key={address} value={address}>{address}</option>)}
        </select></label>
        <label>Swap direction<select name="direction" value={direction} onChange={event => setDirection(event.target.value)}>
          <option value="sol">SOL → USDC</option><option value="usdc">USDC → SOL</option>
        </select></label>
        {limits.map(limit => <Field key={limit.units} name={limit.spendInput} decimal maxLength={40}>
          {limit.units === 'maxOrderUnits' && direction === 'sol' ? 'Per-trade SOL limit (includes reserve)' : `${limit.period} spend limit (${input})`}
        </Field>)}
        {limits.map(limit => <Field key={limit.reserve} name={limit.reserveInput} decimal maxLength={40}>{limit.period} network and setup reserve (SOL)</Field>)}
        <Field name="minOutputPerInput" decimal maxLength={40}>Minimum receive per 1 {input} ({output})</Field>
        <Field name="maxOrders" numeric maxLength={5}>Maximum order count</Field>
        <Field name="lifetimeHours" numeric maxLength={3}>Approval duration in hours (1–168)</Field>
      </div>
      <p>{direction === 'sol'
        ? 'For SOL trades, the per-trade total includes its reserve. Daily and lifetime spend limits have separate SOL reserve caps.'
        : 'USDC spend limits and SOL reserves have separate caps.'} Minimum receive applies after trading fees.</p>
      <button className="button-secondary" type="submit">Verify source and review</button>
    </fieldset>
  </form>
}

export function DelegationTerms({ mandate: m }: { mandate: PublicTradeMandate }) {
  const input = delegationAsset(m.assetMint)
  const output = delegationAsset(m.destination)
  const inputDecimals = input === 'SOL' ? 9 : 6
  const outputDecimals = output === 'SOL' ? 9 : 6
  const row = (name: string, value: ReactNode) => <div><dt>{name}</dt><dd dir="ltr">{value}</dd></div>
  return <div className="mandate-terms">
    <dl>
      {row('Network', 'Solana')}
      {row('Trade pair', `${input} → ${output}`)}
      {row('Authorized strategy', tradeStrategyLabels[m.strategy])}
      {row('Owner wallet', <bdi dir="ltr">{m.owner}</bdi>)}
      {row('Trusted trading agent', <bdi dir="ltr">{m.agent}</bdi>)}
      {row('Dedicated trading wallet', <bdi dir="ltr">{m.sourceAccount}</bdi>)}
      {row('Trade proceeds wallet', <bdi dir="ltr">{m.beneficiary}</bdi>)}
      {row('Minimum net receive after trading fees', `${formattedUnits(m.minRateNumerator, outputDecimals, output)} per ${formattedUnits(m.minRateDenominator, inputDecimals, input)}`)}
      {limits.map(limit => <div key={limit.units}><dt>{limit.units === 'maxOrderUnits' && input === 'SOL'
        ? 'Per-trade SOL limit (includes reserve)' : `${limit.period} spend limit`}</dt>
      <dd dir="ltr">{formattedUnits(m[limit.units], inputDecimals, input)}</dd></div>)}
      {limits.map(limit => <div key={limit.reserve}><dt>{limit.period} network and setup reserve</dt><dd dir="ltr">{formattedUnits(m[limit.reserve], 9, 'SOL')}</dd></div>)}
      {row('Maximum trades', m.maxOrders)}
      {row('Approval expires', new Date(m.expiresAt).toLocaleString())}
    </dl>
    <details><summary>Advanced details</summary><dl>
      {row('Route', 'Jupiter · Solana Mainnet')}
      {row('Mandate reference', m.mandateId)}
      {row('Starts', new Date(m.validFrom).toLocaleString())}
    </dl></details>
  </div>
}

const receiptStates: Record<DelegatedTradeReceipt['state'], string> = {
  reserved: 'Order reserved', signing: 'Signing outcome unresolved', expired: 'Reservation expired',
  revoked: 'Reservation revoked', not_submitted: 'Order was not submitted', submitted: 'Submitted · awaiting finality',
  outcome_unknown: 'Submission outcome unresolved', finalized: 'Finalized on Solana', failed: 'Failed on Solana',
}

function ReceiptDetails({ receipt }: { receipt: DelegatedTradeReceipt }) {
  const { order, outcome, prices } = receipt
  const row = (label: string, value: ReactNode) => <div><dt>{label}</dt><dd>{value}</dd></div>
  return <div className="mandate-terms">
    <p role="status">{receiptStates[receipt.state]}</p>
    {order && prices && <dl>
      {row('Quoted output per input', `${prices.quoted} ${prices.direction}`)}
      {row('Minimum net output per input', `${prices.minimum} ${prices.direction}`)}
      {row('Effective net output per input', prices.realized === null
        ? receipt.state === 'failed' ? 'No fill' : 'Awaiting finalized trade amounts'
        : `${prices.realized} ${prices.direction}`)}
      {order.requestMinimum !== null && row('Minimum receive', formattedUnits(order.requestMinimum, order.review.outputDecimals, order.review.outputLabel))}
      {order.slippageBps !== null && row('Price protection', formattedPercent(order.slippageBps))}
      {row('PDAO fee', `${formattedPercent(order.feeBps)}${order.feeAsset ? ` · ${order.feeAsset}` : ''}`)}
      {order.feeAsset === order.review.inputLabel && row('Input platform fee', 'Included in total input. Exact fee is not itemized.')}
      {row('Maximum network cost', formattedUnits(order.maxNetworkFee, 9, 'SOL'))}
      {row('Possible account setup cost', formattedUnits(order.maxRent, 9, 'SOL'))}
      {outcome && <>
        {receipt.state === 'finalized' && <>
          {row('Total input spent', `${formatUnits(outcome.spent, order.review.inputDecimals)} ${order.review.inputLabel}`)}
          {row('Gross output', outcome.gross === null ? 'Not itemized in this receipt' : `${formatUnits(outcome.gross, order.review.outputDecimals)} ${order.review.outputLabel}`)}
          {row('Output fee', outcome.outputFee === null ? 'Not itemized in this receipt' : `${formatUnits(outcome.outputFee, order.review.outputDecimals)} ${order.review.outputLabel}`)}
          {row('Net received', `${formatUnits(outcome.net, order.review.outputDecimals)} ${order.review.outputLabel}`)}
        </>}
        {row('Network cost paid', formattedUnits(outcome.networkFee, 9, 'SOL'))}
        {row('Account setup paid', formattedUnits(outcome.rent, 9, 'SOL'))}
        {row('Trade time', new Date(outcome.effectiveAt).toLocaleString())}
      </>}
    </dl>}
    {(receipt.signature || (outcome?.slot !== undefined)) && <details><summary>Advanced receipt details</summary><dl>
      {receipt.signature && row('Transaction reference', <bdi dir="ltr">{receipt.signature}</bdi>)}
      {outcome?.slot !== undefined && row('Finalized slot', outcome.slot)}
    </dl></details>}
  </div>
}

function TradeReceiptLookup({ approval, accountScope }: { approval: ApprovedDelegation; accountScope: string }) {
  const storageKey = `pdao-bot-receipt-v2:${encodeURIComponent(accountScope)}:${delegationScope(approval.mandate).mandateDigest}`
  const [reference, setReference] = useState('')
  const [result, setResult] = useState<DelegatedTradeReceipt>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    try { setReference(localStorage.getItem(storageKey) ?? '') } catch { /* The read action reports storage failures. */ }
    return () => { active.current?.abort(); active.current = null }
  }, [storageKey])

  async function lookup(event: FormEvent) {
    event.preventDefault()
    if (active.current || !validTradeReference(reference)) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setError(''); setResult(undefined)
    try {
      const key = `${storageKey}:${reference}`
      const saved = localStorage.getItem(key)
      const original: OriginalTradeReference = saved === null ? { reference } : JSON.parse(saved)
      if (original?.reference !== reference) throw new Error('The saved trade reference could not be verified.')
      localStorage.setItem(storageKey, reference)
      const receipt = await createDelegatedTradingClient().receipt(approval, original, controller.signal)
      controller.signal.throwIfAborted()
      const latest = localStorage.getItem(key)
      if (latest !== null) {
        const observed = JSON.parse(latest) as OriginalTradeReference
        if (observed.reference !== reference || observed.requestDigest !== receipt.requestDigest ||
            (observed.signature && observed.signature !== receipt.signature)) throw new Error('The original receipt identity changed.')
      }
      localStorage.setItem(key, JSON.stringify({ reference, requestDigest: receipt.requestDigest, signature: receipt.signature ?? undefined }))
      setResult(receipt)
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error && !(reason instanceof SyntaxError) && !(reason instanceof DOMException)
        ? reason.message : 'Could not read the saved receipt. Check browser storage and the original trade reference.')
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }
  return <section aria-label="Delegated trade receipt">
    <form onSubmit={lookup}>
      <label className="modal-field">Trade reference
        <input value={reference} disabled={busy} maxLength={64} autoComplete="off" spellCheck={false}
          onChange={event => { setReference(event.target.value); setResult(undefined); setError('') }} /></label>
      <button className="button-secondary" type="submit" disabled={busy || !validTradeReference(reference)}>
        {busy ? 'Checking receipt…' : 'Check trade receipt'}
      </button>
    </form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {result && <ReceiptDetails receipt={result} />}
  </section>
}

function LocalTradeReceipt({ approval, latest }: { approval: ApprovedDelegation; latest?: LocalTradeExecutionResult }) {
  const mandateDigest = delegationScope(approval.mandate).mandateDigest
  const [saved, setSaved] = useState(() => readLatestLocalTradeExecution(approval.mandate))
  useLayoutEffect(() => { setSaved(readLatestLocalTradeExecution(approval.mandate)) }, [mandateDigest, latest?.signature])
  const receipt = latest?.mandateDigest === mandateDigest ? latest : saved
  if (!receipt?.signature || !receipt.reference) return null
  return <div className="mandate-terms" aria-label="Saved local trade receipt">
    <p>Last local trade · {receipt.state} · reference <bdi dir="ltr">{receipt.reference}</bdi></p>
    <p><a href={`https://solscan.io/tx/${encodeURIComponent(receipt.signature)}`} target="_blank" rel="noopener noreferrer">View transaction on Solscan</a></p>
    <small>Saved on this device. Check Solana for the current transaction status.</small>
  </div>
}

function hasMandateSigner(wallets: readonly ConnectedExternalWallet[], localWallets: readonly WalletRecord[], address: string) {
  return Boolean(ownerSigner(wallets, address) || localWallets.some(wallet => wallet.solanaAddress === address))
}

function localMandateSigners(wallets: readonly WalletRecord[]): LocalMandateSigner[] {
  return wallets.filter(wallet => wallet.solanaAddress).map(wallet => ({
    id: `${wallet.id}:${wallet.ciphertext}`,
    address: wallet.solanaAddress,
    signMessage: async (message: Uint8Array) => {
      if (!isWalletSessionUnlocked(wallet.id)) {
        throw new Error('Unlock this PDAO wallet in Wallets first. Local signing uses its existing unlock session; no extra password is requested.')
      }
      return signSolanaMessage(wallet, undefined, message, wallet.solanaAddress)
    },
  }))
}

export function DelegatedTrading(props: DelegatedTradingProps) {
  return <TradingSession key={props.accountScope} {...props} />
}

function TradingSession({ accountScope, connectedWallets, activationAllowed, strategy }: DelegatedTradingProps) {
  const [capability, setCapability] = useState<DelegationAvailability | { state: 'unchecked' }>({ state: 'unchecked' })
  const [activity, setActivity] = useState<Activity>()
  const [sourceReview, setSourceReview] = useState<PublicTradeMandate>()
  const [prepared, setPrepared] = useState<PreparedDelegation>()
  const [saved, setSaved] = useState<ApprovedDelegation[]>([])
  const [statuses, setStatuses] = useState<Record<string, StoredStatus>>({})
  const [revokeId, setRevokeId] = useState<string>()
  const [recentId, setRecentId] = useState<string>()
  const [message, setMessage] = useState('')
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [runningMandateId, setRunningMandateId] = useState<string>()
  const [lastLocalExecution, setLastLocalExecution] = useState<LocalTradeExecutionResult>()
  const localExecutor = useRef<{ id: string; abort: AbortController } | undefined>(undefined)
  const work = useRef<{ kind: Activity; abort: AbortController; signer?: ReturnType<typeof ownerSigner> } | undefined>(undefined)
  const wallets = useRef(connectedWallets)
  const localWalletsRef = useRef(localWallets)
  const previousStrategy = useRef(strategy)
  const selectedStrategy = strategyFromSavedPolicy(strategy)
  const strategySupported = capability.state === 'available' && selectedStrategy !== undefined && capability.strategies.includes(selectedStrategy)
  const owners = Array.from(new Set([
    ...connectedWallets.filter(w => ownerSigner([w], w.address)).map(w => w.address),
    ...localWallets.map(wallet => wallet.solanaAddress).filter(Boolean),
  ]))

  function signingContext(signal: AbortSignal) {
    return { signal, wallets: () => wallets.current, localSigners: () => localMandateSigners(localWalletsRef.current) }
  }

  useLayoutEffect(() => {
    let active = true
    const refresh = () => void listWallets().then(records => { if (active) setLocalWallets(records) }).catch(() => {
      if (active) setMessage('Local wallets could not be read. Open Wallets and try again.')
    })
    refresh()
    window.addEventListener('focus', refresh)
    return () => { active = false; window.removeEventListener('focus', refresh) }
  }, [])

  useLayoutEffect(() => {
    const controller = new AbortController()
    void createDelegatedTradingClient().capabilities(controller.signal).then(result => {
      if (!controller.signal.aborted) setCapability(result)
    })
    return () => controller.abort()
  }, [])

  useLayoutEffect(() => {
    wallets.current = connectedWallets
    localWalletsRef.current = localWallets
    if (sourceReview && !localWalletsRef.current.some(wallet => wallet.solanaAddress === sourceReview.sourceAccount)) setSourceReview(undefined)
    if (prepared && !hasMandateSigner(connectedWallets, localWalletsRef.current, prepared.mandate.owner)) setPrepared(undefined)
    const operation = work.current
    if (operation?.signer) {
      const current = ownerSigner(connectedWallets, operation.signer.address)
      if (current?.id !== operation.signer.id || current.wallet !== operation.signer.wallet) {
        operation.abort.abort()
        work.current = undefined
        setActivity(undefined)
        setPrepared(undefined)
        setMessage('The owner wallet changed. Reconnect the listed owner before continuing.')
      }
    }
  }, [connectedWallets, localWallets, prepared, sourceReview])
  useLayoutEffect(() => () => {
    work.current?.abort.abort()
    work.current = undefined
    localExecutor.current?.abort.abort()
    localExecutor.current = undefined
  }, [])
  useLayoutEffect(() => {
    const changed = previousStrategy.current !== strategy
    previousStrategy.current = strategy
    if (activationAllowed && strategySupported && !changed) return
    setSourceReview(undefined)
    setPrepared(undefined)
    const active = work.current
    if (active?.kind === 'prepare' || active?.kind === 'install') {
      active.abort.abort()
      work.current = undefined
      setActivity(undefined)
      setMessage('The bot policy changed. Review the saved mandates before trying again.')
    }
  }, [activationAllowed, strategy, strategySupported])
  useLayoutEffect(() => {
    try { setSaved(readDelegationApprovals(window.localStorage, accountScope)) }
    catch { setMessage('This browser could not read saved public mandates.') }
    function sync(event: StorageEvent) {
      try {
        if (event.storageArea === window.localStorage) setSaved(readDelegationApprovals(window.localStorage, accountScope))
      } catch { /* Initial read and activation handle unavailable browser storage. */ }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [accountScope])

  function report(id: string, status: StoredStatus) { setStatuses(current => ({ ...current, [id]: status })) }

  async function run(kind: Activity, action: (signal: AbortSignal) => Promise<void>, owner?: string) {
    if (work.current) return
    const signer = owner && ownerSigner(wallets.current, owner)
    if (owner && !signer && !localWalletsRef.current.some(wallet => wallet.solanaAddress === owner)) {
      setMessage('Connect the listed owner in Wallets before continuing.')
      return
    }
    const operation = { kind, abort: new AbortController(), signer: signer || undefined }
    work.current = operation
    setActivity(kind)
    setMessage('')
    try { await action(operation.abort.signal) }
    catch (error) {
      if (!operation.abort.signal.aborted) setMessage(delegatedTradeUserMessage(error instanceof Error ? error.message : 'Agent Exchange request failed.'))
    } finally {
      if (work.current === operation) {
        work.current = undefined
        setActivity(undefined)
      }
    }
  }

  function checkCapability() {
    void run('capabilities', async signal => {
      const result = await createDelegatedTradingClient().capabilities(signal)
      setCapability(result)
      if (result.state === 'unavailable') {
        setSourceReview(undefined)
        setPrepared(undefined)
        setStatuses({})
        setRevokeId(undefined)
      }
    })
  }

  function prepare(form: FormData) {
    if (!activationAllowed || !strategySupported || !selectedStrategy) return
    const value = (name: string) => {
      const entry = form.get(name)
      return typeof entry === 'string' ? entry : ''
    }
    const direction = value('direction')
    if (direction !== 'sol' && direction !== 'usdc') {
      setMessage('Choose a supported trading direction.')
      return
    }
    let draft
    try {
      draft = delegationDraftFromAmounts({
        owner: value('owner'), agent: value('agent'), sourceAccount: value('sourceAccount'),
        direction, strategy: selectedStrategy,
        maxOrderSpend: value('maxOrderSpend'), maxDailySpend: value('maxDailySpend'), maxTotalSpend: value('maxTotalSpend'),
        maxOrderReserveSol: value('maxOrderReserveSol'), maxDailyReserveSol: value('maxDailyReserveSol'), maxTotalReserveSol: value('maxTotalReserveSol'),
        minOutputPerInput: value('minOutputPerInput'), maxOrders: value('maxOrders'), lifetimeHours: value('lifetimeHours'),
      })
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Check the amounts and try again.')
      return
    }
    let mandate: PublicTradeMandate
    try { mandate = buildDelegationMandate(draft) }
    catch {
      setMessage('Check the public addresses, ordered spending and fee caps, minimum rate, order count and lifetime.')
      return
    }
    if (!hasMandateSigner(wallets.current, localWalletsRef.current, mandate.sourceAccount)) {
      setMessage('Add or connect the dedicated trading wallet in Wallets before continuing.')
      return
    }
    const sourceWallet = localWalletsRef.current.find(wallet => wallet.solanaAddress === mandate.sourceAccount)
    if (!sourceWallet) {
      setMessage('Choose a dedicated wallet from your local vault so trading can be signed on this device.')
      return
    }
    if (!isWalletSessionUnlocked(sourceWallet.id)) {
      setMessage('Unlock the dedicated local trading wallet before reviewing its limits.')
      return
    }
    setPrepared(undefined)
    setSourceReview(mandate)
    setMessage('Review the dedicated wallet binding before signing it. This signature does not send a trade or activate the agent.')
  }

  function bindSource() {
    if (!sourceReview || !activationAllowed || !strategySupported || sourceReview.strategy !== selectedStrategy) return
    const mandate = sourceReview
    void run('prepare', async signal => {
      const sourceSignature = await signDelegationSourceBinding(mandate, signingContext(signal))
      const verified = await createDelegatedTradingClient().prepare(mandate, sourceSignature, signal)
      if (!hasMandateSigner(wallets.current, localWalletsRef.current, mandate.owner)) throw new Error('The selected owner disconnected. Reconnect and review again.')
      if (!hasMandateSigner(wallets.current, localWalletsRef.current, mandate.sourceAccount)) throw new Error('The dedicated trading wallet disconnected. Review the request again.')
      setSourceReview(undefined)
      setPrepared(verified)
      setMessage('Trading wallet proof verified. Review the limits before signing the owner approval.')
    }, mandate.sourceAccount)
  }

  function activate() {
    if (!activationAllowed || !prepared || !strategySupported || prepared.mandate.strategy !== selectedStrategy) return
    const review = prepared
    void run('install', async signal => {
      const approval = await approveDelegation(review, signingContext(signal))
      // Keep the exact proof before dispatch so status and revocation survive an ambiguous response.
      try { saveDelegationApproval(window.localStorage, accountScope, approval) }
      catch { throw new Error('The approval could not be saved for recovery. Activation was not sent.') }
      setSaved(readDelegationApprovals(window.localStorage, accountScope))
      setPrepared(undefined)
      const id = delegationScope(approval.mandate).mandateDigest
      setRecentId(id)
      const exchange = createDelegatedTradingClient()
      report(id, 'unverified')
      try {
        await exchange.install(approval, signal)
        const outcome = await exchange.status(approval, signal)
        report(id, outcome)
        if (outcome === 'not-found') setMessage('Exchange has no recorded installation for this approval. Check status before taking another action.')
        else if (typeof outcome === 'object' && outcome.state === 'active' && outcome.executable) startLocalExecutor(approval)
      } catch {
        signal.throwIfAborted()
        throw new Error('Activation could not be confirmed. Check the saved mandate’s status or revoke it before starting another approval.')
      }
    }, review.mandate.owner)
  }

  function checkStatus(approval: ApprovedDelegation) {
    const id = delegationScope(approval.mandate).mandateDigest
    void run('status', async signal => {
      report(id, 'unverified')
      report(id, await createDelegatedTradingClient().status(approval, signal))
    })
  }

  function revoke(approval: ApprovedDelegation) {
    const id = delegationScope(approval.mandate).mandateDigest
    if (revokeId !== id) return
    if (localExecutor.current?.id === id) stopLocalExecutor()
    void run('revoke', async signal => {
      const revocation = await signDelegationRevocation(approval, signingContext(signal))
      report(id, 'unverified')
      try { await createDelegatedTradingClient().revoke(approval, revocation, signal) }
      catch {
        signal.throwIfAborted()
        throw new Error('Revocation could not be confirmed. Check status before relying on the change.')
      }
      report(id, 'revoked')
      setRevokeId(undefined)
    }, approval.mandate.owner)
  }

  function stopLocalExecutor() {
    localExecutor.current?.abort.abort()
    localExecutor.current = undefined
    setRunningMandateId(undefined)
    setMessage('Local executor stopped. No new agent orders will be signed.')
  }

  function startLocalExecutor(approval: ApprovedDelegation) {
    if (localExecutor.current || capability.state !== 'available' || !capability.executable) return
    const mandate = approval.mandate
    const sourceWallet = localWalletsRef.current.find(wallet => wallet.solanaAddress === mandate.sourceAccount)
    if (!sourceWallet || !isWalletSessionUnlocked(sourceWallet.id)) {
      setMessage('Unlock the dedicated trading wallet in Wallets first. The local executor does not request another password.')
      return
    }
    const id = delegationScope(mandate).mandateDigest
    const abort = new AbortController()
    const installationId = crypto.randomUUID().replaceAll('-', '')
    localExecutor.current = { id, abort }
    setRunningMandateId(id)
    setMessage('Local executor is watching for signed agent orders while the Trade workspace remains open.')
    void (async () => {
      const exchange = createDelegatedTradingClient()
      while (!abort.signal.aborted) {
        try {
          const current = await exchange.status(approval, abort.signal)
          if (current === 'not-found' || current.state !== 'active' || !current.executable) {
            setMessage('The mandate is no longer executable. The local executor stopped without signing another trade.')
            break
          }
          const latestWallet = (await listWallets()).find(wallet => wallet.id === sourceWallet.id)
          if (!latestWallet || latestWallet.solanaAddress !== mandate.sourceAccount || !isWalletSessionUnlocked(latestWallet.id)) {
            setMessage('The dedicated wallet is locked or unavailable. Unlock it to resume local execution.')
            await new Promise(resolve => window.setTimeout(resolve, 5_000))
            continue
          }
          const result = await executeNextDelegatedTrade({ approval, sourceWallet: latestWallet,
            installationId, signal: abort.signal })
          if (result.state === 'finalized') {
            setLastLocalExecution(result)
            setMessage(`Agent order ${result.reference} finalized on Solana. Watching for the next signed order.`)
            await new Promise(resolve => window.setTimeout(resolve, 5_000))
            continue
          }
          if (result.state !== 'empty') {
            setLastLocalExecution(result)
            setMessage(`Agent order ${result.reference} ended as ${result.state}. The executor stopped to prevent a duplicate.`)
            break
          }
          await new Promise(resolve => window.setTimeout(resolve, 10_000))
        } catch (error) {
          if (abort.signal.aborted) break
          setMessage(error instanceof Error ? error.message : 'Local agent execution stopped on an error.')
          await new Promise(resolve => window.setTimeout(resolve, 10_000))
        }
      }
      if (localExecutor.current?.abort === abort) {
        localExecutor.current = undefined
        setRunningMandateId(undefined)
      }
    })()
  }

  return <section aria-label="Public delegated trading">
    <h3>Public delegated trading</h3>
    <p>Review a Jupiter SOL/USDC mandate for a dedicated local wallet. After you sign and activate its limits, execution starts on this device if that wallet is unlocked. Swap output returns to that account.</p>
    <button className="button-secondary" type="button" disabled={!!activity} onClick={checkCapability}>
      {capability.state === 'unchecked' ? 'Check Exchange availability' : 'Refresh Exchange availability'}
    </button>
    <p role="status">{activity === 'capabilities' ? 'Checking Agent Exchange…' : capability.state === 'unavailable'
      ? 'Public delegated trading is unavailable from Agent Exchange.' : capability.state === 'available'
        ? 'Agent Exchange is accepting public mandate requests.' : 'Check availability to continue.'}</p>
    {(capability.state === 'available' || saved.length > 0) && <>
      <p>Local USD budgets and stop settings are for planning. Agent Exchange enforces the signed strategy, venue and assets, beneficiary, spending and fee caps, minimum net output rate, order count and expiry.</p>
      <p>Local edits leave an active mandate in force under its signed terms until Exchange confirms revocation or the mandate expires.</p>
    </>}
    {capability.state === 'available' && !activationAllowed && <p>Save a Solana policy that permits public trading to activate a new mandate.</p>}
    {capability.state === 'available' && !strategySupported && <p>Your saved strategy is for planning. Save a supported strategy to activate a mandate: {capability.strategies.map(value => tradeStrategyLabels[value]).join(', ')}.</p>}
    {strategySupported && activationAllowed && selectedStrategy && !prepared && !sourceReview && (owners.length > 0
      ? localWallets.some(wallet => wallet.solanaAddress)
        ? <DelegationForm owners={owners} sourceWallets={localWallets.flatMap(wallet => wallet.solanaAddress ? [wallet.solanaAddress] : [])} strategy={selectedStrategy} disabled={!!activity} onReview={prepare} />
        : <p>Add a dedicated Solana wallet to your local vault in Wallets. Local signing is required for autonomous trading.</p>
      : <p>Connect an owner wallet with Solana mainnet message signing in Wallets to review a new mandate.</p>)}
    {sourceReview && activationAllowed && strategySupported && sourceReview.strategy === selectedStrategy && <>
      <h4>Review dedicated trading wallet limits</h4>
      <DelegationTerms mandate={sourceReview} />
      <p>The dedicated wallet signs from the unlocked local vault. Afterward, the owner reviews and signs the complete mandate before the local executor can send orders.</p>
      <button className="button-primary" type="button" disabled={!!activity || !localWallets.some(wallet =>
        wallet.solanaAddress === sourceReview.sourceAccount && isWalletSessionUnlocked(wallet.id))} onClick={bindSource}>
        Sign wallet limits locally
      </button>
      <button className="text-action" type="button" disabled={!!activity} onClick={() => { setSourceReview(undefined); setMessage('') }}>Cancel review</button>
    </>}
    {prepared && activationAllowed && strategySupported && prepared.mandate.strategy === selectedStrategy && <>
      <h4>Review public trading approval</h4>
      <DelegationTerms mandate={prepared.mandate} />
      <p>{localWallets.some(wallet => wallet.solanaAddress === prepared.mandate.owner)
        ? 'PDAO Wallet will sign from the unlocked local vault on this device.'
        : 'Your connected wallet will request a message signature.'} This activates the agent only for the public orders and limits shown above. If activation succeeds, the local executor starts immediately while the dedicated wallet remains unlocked; no order can exceed the signed limits.</p>
      <button className="button-primary" type="button" disabled={!!activity} onClick={activate}>
        {localWallets.some(wallet => wallet.solanaAddress === prepared.mandate.owner) ? 'Sign and activate locally' : 'Sign and activate'}
      </button>
      <button className="text-action" type="button" disabled={!!activity} onClick={() => { setPrepared(undefined); setMessage('') }}>Cancel review</button>
    </>}
    {saved.map(approval => {
      const m = approval.mandate
      const id = delegationScope(m).mandateDigest
      const status = statuses[id]
      const revoked = status === 'revoked' || (typeof status === 'object' && status.state === 'revoked')
      return <details key={id} open={id === recentId || undefined}>
        <summary>Mandate {m.mandateId}</summary>
        <DelegationTerms mandate={m} />
        <p role="status">{typeof status === 'object' ? <>Exchange reported <strong>{status.state}</strong> at {new Date(status.asOf).toISOString()}. Orders recorded: {status.orders}.</>
          : status === 'revoked' ? 'Agent Exchange confirmed revocation.'
            : status === 'not-found' ? 'Exchange has no recorded installation for this approval.' : 'Current Exchange status is unverified.'}
          {typeof status === 'object' && !status.executable && status.state !== 'revoked' && ' Automated trading is off for this saved approval; you can still revoke it.'}</p>
        <button className="button-secondary" type="button" disabled={!!activity} onClick={() => checkStatus(approval)}>Check mandate status</button>
        {capability.state === 'available' && <TradeReceiptLookup key={JSON.stringify([accountScope, id, owners])} approval={approval} accountScope={accountScope} />}
        <LocalTradeReceipt approval={approval} latest={lastLocalExecution?.mandateDigest === id ? lastLocalExecution : undefined} />
        {!revoked && revokeId !== id && <button className="text-action" type="button"
          disabled={!!activity || !hasMandateSigner(connectedWallets, localWallets, m.owner)}
          onClick={() => { setRevokeId(id); setMessage('') }}>Review revocation</button>}
        {!revoked && !hasMandateSigner(connectedWallets, localWallets, m.owner) && <p>Connect the listed owner wallet to sign a revocation.</p>}
        {capability.state === 'available' && typeof status === 'object' && status.state === 'active' && status.executable &&
          <div className="local-trade-executor" role="group" aria-label="Local autonomous trading executor">
            <p>Local execution uses the dedicated wallet already unlocked on this device. The agent may request swaps only within this signed mandate; execution pauses when this workspace closes or the wallet locks.</p>
            {runningMandateId === id
              ? <button className="button-secondary" type="button" onClick={stopLocalExecutor}>Stop local executor</button>
              : <button className="button-primary" type="button" disabled={!!runningMandateId || !localWallets.some(wallet =>
                  wallet.solanaAddress === m.sourceAccount && isWalletSessionUnlocked(wallet.id))}
                onClick={() => startLocalExecutor(approval)}>Start local executor</button>}
          </div>}
        {!revoked && revokeId === id && <>
          <p>Revocation blocks new orders after Exchange confirms it. Orders already claimed may still settle.</p>
          <button className="button-primary" type="button" disabled={!!activity || !hasMandateSigner(connectedWallets, localWallets, m.owner)} onClick={() => revoke(approval)}>
            {localWallets.some(wallet => wallet.solanaAddress === m.owner) ? 'Sign and revoke locally' : 'Sign and revoke'}
          </button>
          <button className="text-action" type="button" disabled={!!activity} onClick={() => setRevokeId(undefined)}>Cancel revocation</button>
        </>}
      </details>
    })}
    <p role="status">{message || (activity && activity !== 'capabilities' ? 'Working on your request…' : '')}</p>
  </section>
}
