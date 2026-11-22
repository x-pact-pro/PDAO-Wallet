import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import { ownerSigner } from './lib/localMandate'
import {
  approveDelegation, buildDelegationMandate, createDelegatedTradingClient, delegationAsset, delegationScope, readDelegationApprovals,
  saveDelegationApproval, signDelegationRevocation, strategyFromSavedPolicy, tradeStrategyLabels,
  type ApprovedDelegation, type DelegationAvailability, type DelegationDraft, type DelegationStatus,
  type PreparedDelegation, type PublicTradeMandate, type TradeStrategy,
} from './lib/delegatedTrading'

export type DelegatedTradingProps = {
  accountScope: string
  connectedWallets: readonly ConnectedExternalWallet[]
  activationAllowed: boolean
  strategy: string
}

type Activity = 'capabilities' | 'prepare' | 'install' | 'status' | 'revoke'
type StoredStatus = DelegationStatus | 'not-found' | 'unverified' | 'revoked'
const limits = [
  ['Per order', 'maxOrderUnits', 'maxOrderFee'],
  ['Per UTC day', 'maxDailyUnits', 'maxDailyFee'],
  ['Lifetime', 'maxTotalUnits', 'maxTotalFee'],
] as const

function Field({ name, children, numeric = false, maxLength = 44 }: { name: string; children: ReactNode; numeric?: boolean; maxLength?: number }) {
  return <label>{children}<input name={name} required maxLength={maxLength} inputMode={numeric ? 'numeric' : 'text'}
    pattern={numeric ? '[0-9]+' : undefined} spellCheck={false} autoComplete="off" /></label>
}

function DelegationForm({ owners, strategy, disabled, onReview }: { owners: string[]; strategy: TradeStrategy; disabled: boolean; onReview: (form: FormData) => void }) {
  const [direction, setDirection] = useState('sol')
  const input = direction === 'sol' ? 'SOL lamports' : 'USDC base units'
  const output = direction === 'sol' ? 'USDC base units' : 'SOL lamports'
  return <form onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); onReview(new FormData(event.currentTarget)) }}>
    <fieldset disabled={disabled}>
      <legend>New public mandate</legend>
      <p>Saved strategy · <strong>{tradeStrategyLabels[strategy]}</strong></p>
      <p>Use the public agent and source addresses provisioned for your owner wallet by Agent Exchange.</p>
      <div className="bot-form-grid">
        <label>Owner wallet<select name="owner" required>{owners.map(owner => <option key={owner} value={owner}>{owner}</option>)}</select></label>
        <Field name="agent">Authorized agent address</Field>
        <Field name="sourceAccount">Dedicated source address</Field>
        <label>Swap direction<select name="direction" value={direction} onChange={event => setDirection(event.target.value)}>
          <option value="sol">SOL → USDC</option><option value="usdc">USDC → SOL</option>
        </select></label>
        {limits.map(([label, units]) => <Field key={units} name={units} numeric maxLength={16}>{label} spend ({input})</Field>)}
        {limits.map(([label, , fee]) => <Field key={fee} name={fee} numeric maxLength={16}>{label} fee cap (SOL lamports)</Field>)}
        <Field name="minRateNumerator" numeric maxLength={16}>Minimum output ({output})</Field>
        <Field name="minRateDenominator" numeric maxLength={16}>Per input amount ({input})</Field>
        <Field name="maxOrders" numeric maxLength={5}>Maximum order count</Field>
        <Field name="lifetimeHours" numeric maxLength={3}>Lifetime in hours (1–168)</Field>
      </div>
      <p>For SOL input, spend caps include the SOL fee allowance. Fee caps cover network costs and possible token account rent. The minimum rate applies to net output after venue fees.</p>
      <button className="button-secondary" type="submit">Verify source and review</button>
    </fieldset>
  </form>
}

function Terms({ mandate: m }: { mandate: PublicTradeMandate }) {
  const input = delegationAsset(m.assetMint)
  const output = delegationAsset(m.destination)
  const units = input === 'SOL' ? 'SOL lamports' : 'USDC base units'
  const outputUnits = output === 'SOL' ? 'SOL lamports' : 'USDC base units'
  const row = (name: string, value: ReactNode) => <div><dt>{name}</dt><dd dir="ltr">{value}</dd></div>
  return <div className="mandate-terms">
    <dl>
      {row('Public venue and network', 'Jupiter · Solana Mainnet')}
      {row('Swap direction', `${input} → ${output}`)}
      {row('Authorized strategy', tradeStrategyLabels[m.strategy])}
      {row('Mandate ID', m.mandateId)}
      {row('Owner', m.owner)}
      {row('Authorized agent', m.agent)}
      {row('Dedicated source and output beneficiary', m.beneficiary)}
      {row('Minimum net output rate', `${m.minRateNumerator} ${outputUnits} per ${m.minRateDenominator} ${units}`)}
      {limits.map(([period, amount, fee]) => <div key={amount}><dt>{period} limits</dt><dd dir="ltr">{m[amount]} {units} spend · {m[fee]} SOL lamports in fees</dd></div>)}
      {row('Maximum order count', m.maxOrders)}
      {row('Starts (UTC)', new Date(m.validFrom).toISOString())}
      {row('Expires (UTC)', new Date(m.expiresAt).toISOString())}
    </dl>
  </div>
}

export function DelegatedTrading(props: DelegatedTradingProps) {
  return <TradingSession key={props.accountScope} {...props} />
}

function TradingSession({ accountScope, connectedWallets, activationAllowed, strategy }: DelegatedTradingProps) {
  const [capability, setCapability] = useState<DelegationAvailability | { state: 'unchecked' }>({ state: 'unchecked' })
  const [activity, setActivity] = useState<Activity>()
  const [prepared, setPrepared] = useState<PreparedDelegation>()
  const [saved, setSaved] = useState<ApprovedDelegation[]>([])
  const [statuses, setStatuses] = useState<Record<string, StoredStatus>>({})
  const [revokeId, setRevokeId] = useState<string>()
  const [recentId, setRecentId] = useState<string>()
  const [message, setMessage] = useState('')
  const work = useRef<{ kind: Activity; abort: AbortController; signer?: ReturnType<typeof ownerSigner> } | undefined>(undefined)
  const wallets = useRef(connectedWallets)
  const previousStrategy = useRef(strategy)
  const selectedStrategy = strategyFromSavedPolicy(strategy)
  const strategySupported = capability.state === 'available' && selectedStrategy !== undefined && capability.strategies.includes(selectedStrategy)
  const owners = Array.from(new Set(connectedWallets.filter(w => ownerSigner([w], w.address)).map(w => w.address)))

  useLayoutEffect(() => {
    wallets.current = connectedWallets
    if (prepared && !ownerSigner(connectedWallets, prepared.mandate.owner)) setPrepared(undefined)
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
  }, [connectedWallets, prepared])
  useLayoutEffect(() => () => {
    work.current?.abort.abort()
    work.current = undefined
  }, [])
  useLayoutEffect(() => {
    const changed = previousStrategy.current !== strategy
    previousStrategy.current = strategy
    if (activationAllowed && strategySupported && !changed) return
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
    if (owner && !signer) {
      setMessage('Connect the listed owner in Wallets before continuing.')
      return
    }
    const operation = { kind, abort: new AbortController(), signer: signer || undefined }
    work.current = operation
    setActivity(kind)
    setMessage('')
    try { await action(operation.abort.signal) }
    catch (error) {
      if (!operation.abort.signal.aborted) setMessage(error instanceof Error ? error.message : 'Agent Exchange request failed.')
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
        setPrepared(undefined)
        setStatuses({})
        setRevokeId(undefined)
      }
    })
  }

  function prepare(form: FormData) {
    if (!activationAllowed || !strategySupported || !selectedStrategy) return
    const draft = { ...Object.fromEntries(form.entries()), strategy: selectedStrategy } as DelegationDraft
    void run('prepare', async signal => {
      let mandate: PublicTradeMandate
      try { mandate = buildDelegationMandate(draft) }
      catch { throw new Error('Check the public addresses, ordered spending and fee caps, minimum rate, order count and lifetime.') }
      const verified = await createDelegatedTradingClient().prepare(mandate, signal)
      if (!ownerSigner(wallets.current, mandate.owner)) throw new Error('The selected owner disconnected. Reconnect and review again.')
      setPrepared(verified)
      setMessage('Dedicated source signature verified. Review the terms before activating.')
    }, draft.owner)
  }

  function activate() {
    if (!activationAllowed || !prepared || !strategySupported || prepared.mandate.strategy !== selectedStrategy) return
    const review = prepared
    void run('install', async signal => {
      const approval = await approveDelegation(review, { wallets: () => wallets.current, signal })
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
    if (revokeId !== id || capability.state !== 'available') return
    void run('revoke', async signal => {
      const revocation = await signDelegationRevocation(approval, { wallets: () => wallets.current, signal })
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

  return <section aria-label="Public delegated trading">
    <h3>Public delegated trading</h3>
    <p>Review a Jupiter SOL/USDC mandate for your dedicated source account. Swap output returns to that account.</p>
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
    {strategySupported && activationAllowed && selectedStrategy && !prepared && (owners.length > 0
      ? <DelegationForm owners={owners} strategy={selectedStrategy} disabled={!!activity} onReview={prepare} />
      : <p>Connect an owner wallet with Solana mainnet message signing in Wallets to review a new mandate.</p>)}
    {prepared && activationAllowed && strategySupported && prepared.mandate.strategy === selectedStrategy && <>
      <h4>Review public trading approval</h4>
      <Terms mandate={prepared.mandate} />
      <p>Sign only if you authorize this agent to place public orders within these limits.</p>
      <button className="button-primary" type="button" disabled={!!activity} onClick={activate}>Sign and activate</button>
      <button className="text-action" type="button" disabled={!!activity} onClick={() => { setPrepared(undefined); setMessage('') }}>Cancel review</button>
    </>}
    {saved.map(approval => {
      const m = approval.mandate
      const id = delegationScope(m).mandateDigest
      const status = statuses[id]
      const revoked = status === 'revoked' || (typeof status === 'object' && status.state === 'revoked')
      return <details key={id} open={id === recentId || undefined}>
        <summary>Mandate {m.mandateId}</summary>
        <Terms mandate={m} />
        <p role="status">{typeof status === 'object' ? <>Exchange reported <strong>{status.state}</strong> at {new Date(status.asOf).toISOString()}. Orders recorded: {status.orders}.</>
          : status === 'revoked' ? 'Agent Exchange confirmed revocation.'
            : status === 'not-found' ? 'Exchange has no recorded installation for this approval.' : 'Current Exchange status is unverified.'}</p>
        <button className="button-secondary" type="button" disabled={!!activity || capability.state !== 'available'} onClick={() => checkStatus(approval)}>Check mandate status</button>
        {!revoked && revokeId !== id && <button className="text-action" type="button"
          disabled={!!activity || capability.state !== 'available' || !ownerSigner(connectedWallets, m.owner)}
          onClick={() => { setRevokeId(id); setMessage('') }}>Review revocation</button>}
        {!revoked && !ownerSigner(connectedWallets, m.owner) && <p>Connect the listed owner wallet to sign a revocation.</p>}
        {!revoked && revokeId === id && <>
          <p>Revocation blocks new orders after Exchange confirms it. Orders already claimed may still settle.</p>
          <button className="button-primary" type="button" disabled={!!activity || !ownerSigner(connectedWallets, m.owner)} onClick={() => revoke(approval)}>Sign and revoke</button>
          <button className="text-action" type="button" disabled={!!activity} onClick={() => setRevokeId(undefined)}>Cancel revocation</button>
        </>}
      </details>
    })}
    <p role="status">{message || (activity && activity !== 'capabilities' ? 'Working on your request…' : '')}</p>
  </section>
}
