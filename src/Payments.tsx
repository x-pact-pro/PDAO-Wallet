import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowUpRight, ChevronDown, ShieldCheck } from 'lucide-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import { useWalletSessionUnlocked } from './useWalletSessionUnlocked'
import { canonical, formatUsdc, type PaymentOwner } from './lib/privatepay'
import { PRIVATEPAY_STATUS_ENDPOINT, createPrivatePayClient, createPrivatePayStatusReader, signExternalPrivatePayStatus, type PrivatePayStatusSigner } from './lib/privatepayClient'
import { openPrivatePayRecovery } from './lib/privatepayRecovery'
import { createPrivatePaySession } from './lib/privatepaySession'
import type { PaymentState } from './lib/privatepaySession'
import { catalogPrice, firstPartyPaymentService, privatePayServiceId, serviceInputTemplate, type ExchangeCatalogService } from './lib/exchangeCatalog'
import ExchangePurchases from './ExchangePurchases'
import VerificationInputEditor from './VerificationInputEditor'
import ServiceInputEditor from './ServiceInputEditor'
import PrivatePayBalance from './PrivatePayBalance'
import ExternalPrivatePay from './ExternalPrivatePay'
import RstDistribution from './RstDistribution'
import { isWalletConnectPayEntryLink, type PaymentEntryIntent } from './lib/paymentEntryIntent'
import './DirectMerchantPayment.css'

export type { PaymentEntryIntent } from './lib/paymentEntryIntent'

const WalletConnectPay = lazy(() => import('./WalletConnectPay'))
const DirectMerchantPayment = lazy(() => import('./DirectMerchantPayment'))

type Props = {
  onToast: (message: string) => void
  onNavigate: (section: 'wallet' | 'exchange') => void
  connectedWallets: ConnectedExternalWallet[]
  services: ExchangeCatalogService[]
  catalogState: 'loading' | 'live' | 'unavailable'
  onRefreshCatalog: () => void
  statusEndpoint?: string
  initialIntent?: PaymentEntryIntent
}
const emptyState: PaymentState = { stage: 'idle', busy: false, error: '' }
const emptySnapshot = () => emptyState
const noSubscribe = () => () => {}
type Session = ReturnType<typeof createPrivatePaySession>

function paymentUserError(value: string) {
  if (/idempotency|capability|404|keyed privatepay/i.test(value))
    return 'Protected checkout is temporarily unavailable. Check again in a moment.'
  if (/401|403|magicblock|signature|status|verification/i.test(value))
    return 'We couldn’t verify this checkout. Check its original status before trying again.'
  if (/indexeddb|storage|saved checkout/i.test(value))
    return 'The saved checkout could not be opened on this device. Use the same browser and wallet, then try again.'
  return 'We couldn’t complete this step. Review the information and try again.'
}

export default function Payments({ onToast, onNavigate, connectedWallets, services, catalogState, onRefreshCatalog, statusEndpoint = PRIVATEPAY_STATUS_ENDPOINT, initialIntent }: Props) {
  const { user, isAuthenticated, isLoading } = useAuth0()
  const privateEntry = initialIntent?.rail === 'privatepay' && initialIntent.service === privatePayServiceId
  const entryLink = initialIntent?.rail === 'walletconnect' && isWalletConnectPayEntryLink(initialIntent.link) ? initialIntent.link : undefined
  const [walletConnectRequest, setWalletConnectRequest] = useState<{ link: string }>()
  const walletConnectLink = walletConnectRequest?.link ?? entryLink
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(Boolean(entryLink))
  const [directPaymentFocus, setDirectPaymentFocus] = useState(false)
  const directPaymentPanel = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (privateEntry) heading.current?.focus() }, [privateEntry])
  useEffect(() => {
    if (sessionStorage.getItem('pdao-open-direct-payment') !== '1') return
    sessionStorage.removeItem('pdao-open-direct-payment')
    setDirectPaymentFocus(true)
    window.requestAnimationFrame(() => directPaymentPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }, [])
  const [merchant, setMerchant] = useState('')
  const [merchantError, setMerchantError] = useState(false)
  const [merchantCheck, setMerchantCheck] = useState(0)
  const [serviceId, setServiceId] = useState('')
  const [serviceInput, setServiceInput] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<'direct' | 'privatepay'>('privatepay')
  const paymentServices = services.filter(firstPartyPaymentService)
  const paymentServiceGroups = [...paymentServices.reduce((groups, service) => {
    const category = service.category?.trim() || 'Services'
    groups.set(category, [...(groups.get(category) ?? []), service])
    return groups
  }, new Map<string, ExchangeCatalogService[]>())]
  const selectedService = paymentServices.find(service => service.id === serviceId)
  const servicePrice = selectedService && catalogPrice(selectedService)
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [payerId, setPayerId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localError, setLocalError] = useState('')
  const [railState, setRailState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [railCheck, setRailCheck] = useState(0)
  const [holder, setHolder] = useState<{ key: string; session: Session }>()
  const localPayer = wallets.find(wallet => `local:${wallet.id}` === payerId)
  const localWalletUnlocked = useWalletSessionUnlocked(localPayer?.id)
  const externalPayer = connectedWallets.find((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> =>
    wallet.chain === 'solana' && `external:${wallet.id}` === payerId)
  const payer = localPayer?.solanaAddress ?? externalPayer?.address
  const payerOptions = [
    ...wallets.filter(wallet => wallet.solanaAddress).map(wallet => ({ id: `local:${wallet.id}`, name: 'PDAO Wallet', address: wallet.solanaAddress })),
    ...connectedWallets.filter(wallet => wallet.chain === 'solana').map(wallet => ({ id: `external:${wallet.id}`, name: wallet.name, address: wallet.address })),
  ]
  // An Auth0 subject scopes local recovery only. It is not an Exchange credential.
  const accountScope = isAuthenticated && user?.sub ? `auth0:${user.sub}` : 'anonymous'
  const owner = payer && !isLoading && (!isAuthenticated || user?.sub) ? { payer, walletId: payerId, accountScope } : undefined
  const ownerKey = owner ? canonical(owner) : ''
  const currentOwner = useRef(ownerKey)
  const statusApproval = useRef<PrivatePayStatusSigner | undefined>(undefined)
  currentOwner.current = ownerKey
  const session = holder?.key === ownerKey ? holder.session : undefined
  const state = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.getSnapshot ?? emptySnapshot, emptySnapshot)
  const attempt = state.attempt
  const terms = attempt?.intent
  const unresolved = attempt?.submitted && !state.receiptVerified && !['failed', 'expired'].includes(state.stage)

  useEffect(() => {
    let active = true
    void import('./lib/walletVault').then(module => module.listWallets()).then(records => {
      if (active) setWallets(records.filter(record => record.solanaAddress))
    }).catch(() => { if (active) setLocalError('Local wallet storage could not be read.') })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!payerId) {
      const first = connectedWallets.find(wallet => wallet.chain === 'solana')
      if (wallets[0]?.solanaAddress) setPayerId(`local:${wallets[0].id}`)
      else if (first) setPayerId(`external:${first.id}`)
    }
  }, [payerId, wallets, connectedWallets])
  useEffect(() => {
    setPassphrase('')
    setLocalError('')
    setHolder(undefined)
    if (!ownerKey) return
    const abort = new AbortController()
    let next: Session | undefined
    let recovery: Awaited<ReturnType<typeof openPrivatePayRecovery>> | undefined
    try {
      const client = createPrivatePayClient(fetch, createPrivatePayStatusReader(statusEndpoint, async (proof, signal) => {
        const sign = statusApproval.current
        statusApproval.current = undefined
        if (!sign || currentOwner.current !== ownerKey) throw new Error('Choose Sign to check payment status for this purchase.')
        return sign(proof, signal)
      }))
      const payingOwner = JSON.parse(ownerKey) as PaymentOwner
      void openPrivatePayRecovery(payingOwner).then(store => {
        if (abort.signal.aborted) { store.close(); return }
        recovery = store
        next = createPrivatePaySession({ owner: payingOwner, client, storage: store, isCurrent: () => currentOwner.current === ownerKey })
        setHolder({ key: ownerKey, session: next })
      }).catch(error => { if (!abort.signal.aborted) setLocalError(error instanceof Error ? error.message : 'Payment recovery storage is unavailable.') })
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'PrivatePAY could not be initialized.')
      return
    }
    return () => { abort.abort(); next?.dispose(); recovery?.close(); statusApproval.current = undefined }
  }, [ownerKey, statusEndpoint])
  useEffect(() => {
    const abort = new AbortController()
    setMerchant('')
    setMerchantError(false)
    if (ownerKey) {
      void createPrivatePayClient().route(abort.signal).then(value => {
        if (!abort.signal.aborted) setMerchant(value)
      }).catch(() => { if (!abort.signal.aborted) setMerchantError(true) })
    }
    return () => abort.abort()
  }, [ownerKey, merchantCheck])
  useEffect(() => {
    const abort = new AbortController()
    void createPrivatePayClient().railReady(abort.signal).then(ready => {
      if (!abort.signal.aborted) setRailState(ready ? 'live' : 'unavailable')
    }).catch(() => { if (!abort.signal.aborted) setRailState('unavailable') })
    return () => abort.abort()
  }, [railCheck])

  const reset = async () => {
    try { await session?.reset(); setPassphrase(''); setLocalError('') }
    catch (error) { setLocalError(error instanceof Error ? error.message : 'This payment still needs reconciliation.') }
  }
  const checkStatus = async () => {
    if (!session || !attempt || state.busy || statusApproval.current) return
    const signingOwner = ownerKey
    const signingPassphrase = localWalletUnlocked ? undefined : passphrase || undefined
    const approve: PrivatePayStatusSigner = async (proof, signal) => {
      const guard = () => {
        signal.throwIfAborted()
        if (currentOwner.current !== signingOwner || proof.payer !== payer || proof.paymentId !== attempt.paymentId
          || proof.requestId !== attempt.requestId) throw new Error('The paying account or purchase changed.')
      }
      guard()
      let signature: Uint8Array
      if (localPayer) {
        const vault = await import('./lib/walletVault')
        guard()
        signature = await vault.signPrivatePayStatus(localPayer, signingPassphrase, proof, signal)
      } else if (externalPayer) {
        signature = await signExternalPrivatePayStatus(externalPayer, proof)
      } else throw new Error('Select the original payer to read this purchase.')
      guard()
      return signature
    }
    statusApproval.current = approve
    setPassphrase('')
    try { await session.readStatus() }
    finally { if (statusApproval.current === approve) statusApproval.current = undefined }
  }
  const copyRecipient = async () => {
    if (!terms) return
    try { await navigator.clipboard.writeText(terms.recipient); onToast('Payment recipient copied.') }
    catch { onToast('Clipboard access is unavailable.') }
  }
  const walletConnectPanel = <Suspense fallback={null}><WalletConnectPay key={JSON.stringify([accountScope, walletConnectLink])} accountScope={accountScope} records={wallets} initialLink={walletConnectLink} openRequest={walletConnectRequest}
      onSaved={record => setWallets(rows => [...rows.filter(row => row.id !== record.id), record])}
      connectedWallets={connectedWallets} onOpenWallets={() => onNavigate('wallet')} /></Suspense>
  useEffect(() => {
    if (entryLink || merchant || merchantError || walletConnectRequest) setMoreOptionsOpen(true)
  }, [entryLink, merchant, merchantError, walletConnectRequest])
  return <div className="payments-layout">
    <section className="payment-intro">
      <h2 className="sr-only" ref={heading} tabIndex={privateEntry ? -1 : undefined}>{directPaymentFocus ? 'Direct Solana payments' : 'Payments'}</h2>
      <div className={`payment-rail ${railState}`}><span className="rail-status"><i /> {railState === 'live' ? 'READY' : railState === 'loading' ? 'CHECKING' : 'UNAVAILABLE'}</span><div><b role="status">{railState === 'live' ? 'Protected payments are ready' : railState === 'loading' ? 'Checking payment availability…' : 'Payments are temporarily unavailable'}</b>
        {(railState === 'unavailable' || (railState === 'loading' && railCheck > 0)) &&
          <button type="button" className="text-action" disabled={railState === 'loading'} onClick={() => {
            setRailState('loading')
            setRailCheck(previous => previous + 1)
          }}>Check again</button>}
      </div><ShieldCheck size={19} /></div>
    </section>
    <div ref={directPaymentPanel} className="payment-primary-merchant">
      <Suspense fallback={<div className="payment-step-note">Loading payment form…</div>}>
        <DirectMerchantPayment wallets={wallets} connectedWallets={connectedWallets} onOpenWallets={() => onNavigate('wallet')} />
      </Suspense>
    </div>
    <RstDistribution payer={payer} localPayer={localPayer} externalPayer={externalPayer} onOpenWallets={() => onNavigate('wallet')} onToast={onToast} />
    <section className="payment-form card-surface">
      <div className="payment-form-head">
        <span className="payment-form-title">Pay for a PDAO service</span>
      </div>
      <label>Choose what to pay for<select value={serviceId} disabled={state.busy} onChange={event => {
        const next = paymentServices.find(service => service.id === event.target.value)
        setPassphrase('')
        setServiceId(next?.id ?? '')
        setServiceInput(next ? serviceInputTemplate(next) : '')
      }}>
        <option value="">Choose a service</option>
        {paymentServiceGroups.map(([category, rows]) => <optgroup key={category} label={category}>
          {rows.map(service => <option key={service.id} value={service.id}>{service.title ?? service.name ?? service.id} · {catalogPrice(service).label}</option>)}
        </optgroup>)}
        {serviceId && !selectedService && <option value={serviceId}>{serviceId} · unavailable</option>}
      </select></label>
      {servicePrice?.kind === 'paid' ? <>
        {payerOptions.length === 0 ? <button type="button" className="button-primary payment-connect-wallet" onClick={() => onNavigate('wallet')}>
          Connect a Solana wallet to continue <ArrowUpRight size={15} />
        </button> : payerOptions.length === 1 && payer ? <div className="payment-selected-wallet">
          <span>Paying from</span><b>{payerOptions[0]!.name}</b><small>{payer.slice(0, 7)}…{payer.slice(-5)}</small>
        </div> : <label>Paying wallet<select value={payerId} disabled={state.busy} onChange={event => setPayerId(event.target.value)}>
          <option value="">Choose a wallet</option>
          {payerOptions.map(option => <option key={option.id} value={option.id}>{option.name} · {option.address.slice(0, 7)}…{option.address.slice(-5)}</option>)}
        </select></label>}
        {payer && <PrivatePayBalance owner={owner} localPayer={localPayer} externalPayer={externalPayer} />}
      </> : <details className="payment-wallet-tools">
        <summary>Wallet & balance</summary>
        <label>Paying wallet<select value={payerId} disabled={state.busy} onChange={event => setPayerId(event.target.value)}>
          <option value="">Choose a wallet</option>
          {wallets.filter(wallet => wallet.solanaAddress).map(wallet => <option key={wallet.id} value={`local:${wallet.id}`}>PDAO Wallet · {wallet.solanaAddress.slice(0, 7)}…{wallet.solanaAddress.slice(-5)}</option>)}
          {connectedWallets.filter(wallet => wallet.chain === 'solana').map(wallet => <option key={wallet.id} value={`external:${wallet.id}`}>{wallet.name} · {wallet.address.slice(0, 7)}…{wallet.address.slice(-5)}</option>)}
        </select></label>
        {!payer && <div className="wallet-needed"><span>Connect a wallet to view its protected balance.</span><button className="text-action" onClick={() => onNavigate('wallet')}>Open wallets <ArrowUpRight size={14} /></button></div>}
        <PrivatePayBalance owner={owner} localPayer={localPayer} externalPayer={externalPayer} />
      </details>}
      {catalogState === 'unavailable' && <div className="wallet-needed"><span>Could not refresh marketplace services.</span><button type="button" className="text-action" onClick={onRefreshCatalog}>Refresh services</button></div>}
      {selectedService?.id && servicePrice && (servicePrice.kind === 'paid' || servicePrice.kind === 'free') && <>
        {selectedService.id.startsWith('verify.')
          ? <VerificationInputEditor service={selectedService} value={serviceInput} onChange={setServiceInput} />
          : <ServiceInputEditor service={selectedService} value={serviceInput} onChange={setServiceInput} />}
        {servicePrice.kind === 'paid' && <details className="payment-method-details">
          <summary>Payment method · {paymentMethod === 'privatepay' ? 'Protected' : 'Regular USDC'}<ChevronDown size={15} aria-hidden="true" /></summary>
          <fieldset className="payment-method-switch" disabled={state.busy}>
            <legend>Choose a payment method</legend>
            <label><input type="radio" name="payment-method" value="privatepay" checked={paymentMethod === 'privatepay'}
              onChange={() => setPaymentMethod('privatepay')} /><span>Protected</span></label>
            <label><input type="radio" name="payment-method" value="direct" checked={paymentMethod === 'direct'}
              onChange={() => setPaymentMethod('direct')} /><span>Regular USDC</span></label>
          </fieldset>
        </details>}
        {(servicePrice.kind === 'free' || payer) && <ExchangePurchases key={selectedService.id} service={{ id: selectedService.id, title: selectedService.title ?? selectedService.name ?? selectedService.id, kind: servicePrice.kind,
          inputSchema: selectedService.input_schema }}
          inputText={serviceInput} selectedPayerId={localPayer ? `vault:${localPayer.id}` : payerId} paymentMethod={paymentMethod}
          connectedWallets={connectedWallets}
          accountScope={user?.sub ?? 'guest'} onOpenWallets={() => onNavigate('wallet')} />}
      </>}
      {serviceId && attempt && <button type="button" className="text-action" onClick={() => { setServiceId(''); setServiceInput('') }}>View previous checkout</button>}
      {merchantError && <div className="wallet-needed"><span>Could not verify the marketplace merchant.</span><button type="button" className="text-action" onClick={() => setMerchantCheck(previous => previous + 1)}>Retry merchant lookup</button></div>}
      {(localError || (!serviceId && state.error)) && <div className="form-error payment-user-error" role="alert">
        <p>{paymentUserError(localError || state.error)}</p>
      </div>}
      {!serviceId && attempt && <div className="quote-result" aria-live="polite">
        <div className="quote-result-heading">Previous protected checkout</div>
        <div className="quote-value">{formatUsdc(attempt.intent.amount)} USDC</div>
        <section className="quote-detail-grid">
          <div><small>NETWORK</small><b>Solana Mainnet</b></div><div><small>PRIVACY</small><b>Protected</b></div>
          <div className="quote-recipient"><small>MERCHANT RECEIVES</small><code>{attempt.intent.recipient}</code><button className="quote-copy" onClick={() => void copyRecipient()}>Copy</button></div>
        </section>
        {(attempt.intent.resource || attempt.requestId || attempt.paymentId || state.retryAt) &&
          <details className="payment-technical-details"><summary>Support references</summary>
            {attempt.intent.resource && <div className="quote-reference"><span>Service</span><code>{attempt.intent.resource}</code></div>}
            {attempt.requestId && <div className="quote-reference"><span>Request reference</span><code>{attempt.requestId}</code></div>}
            {attempt.paymentId && <div className="quote-reference"><span>Payment reference</span><code>{attempt.paymentId}</code></div>}
            {state.retryAt && <div className="quote-reference"><span>Next status check</span><code>{new Date(state.retryAt).toLocaleTimeString()}</code></div>}
          </details>}
        {localPayer && attempt.paymentId && !localWalletUnlocked && <label className="payment-passphrase">Unlock using your current wallet passphrase<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} autoComplete="current-password" /></label>}
        {localPayer && attempt.paymentId && localWalletUnlocked && <p role="status">Wallet unlocked on this device. The next signature only verifies payment status.</p>}
        {state.stage === 'pending' && <section className="payment-step settlement-step"><p>Your payment is still processing. Reopen this page with the same account and wallet to check it. Checking status never sends another payment.</p></section>}
        {state.stage === 'paid' && <section className="payment-step settlement-step"><b>{state.receiptVerified ? 'Payment receipt verified' : 'Payment accepted · receipt check needed'}</b>
          {state.receiptVerified && <details className="payment-technical-details"><summary>Receipt reference</summary><code>{state.reference}</code></details>}
          <p>{state.receiptVerified ? 'The confirmed payment matches the terms you reviewed.' : 'Sign a read-only message with the original wallet to confirm this receipt.'}</p>
          <small>The payment is confirmed; merchant delivery has not been confirmed here.</small></section>}
        {state.stage === 'failed' && <p>This payment did not complete. Check its status before trying again.</p>}
        {state.stage === 'expired' && <p>This checkout expired. Check its status before starting another one.</p>}
        {attempt.paymentId && <section className="payment-step">
          <p>Approve one read-only message with the original wallet to check this payment. No funds move.</p>
          <button className="button-secondary payment-step-button" disabled={state.busy || Boolean(localPayer && !localWalletUnlocked && !passphrase)} onClick={() => void checkStatus()}>{state.busy ? 'Working…' : 'Sign to check payment status'}</button>
        </section>}
        <button className="text-action payment-reset" disabled={state.busy || Boolean(unresolved)} onClick={() => void reset()}>Close previous checkout</button>
      </div>}
    </section>
    <details className="payment-other-options" open={moreOptionsOpen} onToggle={event => setMoreOptionsOpen(event.currentTarget.open)}>
      <summary>More payment options<ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="payment-other-options-content">
        <section className="merchant-pay-option" aria-label="Pay a merchant link">
          <h3>Pay a merchant link</h3>
          <ExternalPrivatePay payer={owner?.payer} treasury={merchant} localPayer={localPayer} externalPayer={externalPayer} onOpenExchange={() => onNavigate('exchange')}
            onOpenWalletConnect={link => { if (isWalletConnectPayEntryLink(link)) setWalletConnectRequest({ link }) }} />
        </section>
        {walletConnectPanel}
      </div>
    </details>
  </div>
}
