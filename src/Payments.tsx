import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowUpRight, LockKeyhole, ShieldCheck } from 'lucide-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import { canonical, formatUsdc, type PaymentOwner } from './lib/privatepay'
import { PRIVATEPAY_STATUS_ENDPOINT, createPrivatePayClient, createPrivatePayStatusReader, signExternalPrivatePayStatus, type PrivatePayStatusSigner } from './lib/privatepayClient'
import { openPrivatePayRecovery } from './lib/privatepayRecovery'
import { createPrivatePaySession } from './lib/privatepaySession'
import type { PaymentState } from './lib/privatepaySession'
import { catalogPrice, firstPartyPaymentService, privatePayServiceId, serviceInputTemplate, type ExchangeCatalogService } from './lib/exchangeCatalog'
import ExchangePurchases from './ExchangePurchases'
import PrivatePayBalance from './PrivatePayBalance'
import ExternalPrivatePay from './ExternalPrivatePay'
import { isWalletConnectPayEntryLink, type PaymentEntryIntent } from './lib/paymentEntryIntent'

export type { PaymentEntryIntent } from './lib/paymentEntryIntent'

const WalletConnectPay = lazy(() => import('./WalletConnectPay'))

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

export default function Payments({ onToast, onNavigate, connectedWallets, services, catalogState, onRefreshCatalog, statusEndpoint = PRIVATEPAY_STATUS_ENDPOINT, initialIntent }: Props) {
  const { user, isAuthenticated, isLoading } = useAuth0()
  const privateEntry = initialIntent?.rail === 'privatepay' && initialIntent.service === privatePayServiceId
  const entryLink = initialIntent?.rail === 'walletconnect' && isWalletConnectPayEntryLink(initialIntent.link) ? initialIntent.link : undefined
  const [walletConnectRequest, setWalletConnectRequest] = useState<{ link: string }>()
  const walletConnectLink = walletConnectRequest?.link ?? entryLink
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (privateEntry) heading.current?.focus() }, [privateEntry])
  const [merchant, setMerchant] = useState('')
  const [merchantError, setMerchantError] = useState(false)
  const [merchantCheck, setMerchantCheck] = useState(0)
  const [serviceId, setServiceId] = useState('')
  const [serviceInput, setServiceInput] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<'direct' | 'privatepay'>('privatepay')
  const paymentServices = services.filter(firstPartyPaymentService)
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
  const externalPayer = connectedWallets.find((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> =>
    wallet.chain === 'solana' && `external:${wallet.id}` === payerId)
  const payer = localPayer?.solanaAddress ?? externalPayer?.address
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
        signature = await vault.signPrivatePayStatus(localPayer, passphrase, proof, signal)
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
  return <div className="payments-layout">
    {entryLink && walletConnectPanel}
    <section className="payment-intro">
      <span className="payment-eyebrow"><LockKeyhole size={15} /> PRIVATEPAY</span>
      <h2 ref={heading} tabIndex={privateEntry ? -1 : undefined}>Private payments</h2>
      <p>Choose a marketplace service or open a merchant payment link. Review the service, merchant and total before paying.</p>
      <div className="payment-rail"><span className="rail-status"><i /> SOLANA MAINNET</span><div><b role="status">{railState === 'live' ? 'PrivatePAY rail ready' : railState === 'loading' ? 'Checking PrivatePAY rail…' : 'PrivatePAY status unavailable'}</b><small>MagicBlock private settlement · provider status</small>
        {(railState === 'unavailable' || (railState === 'loading' && railCheck > 0)) &&
          <button type="button" className="text-action" disabled={railState === 'loading'} onClick={() => {
            setRailState('loading')
            setRailCheck(previous => previous + 1)
          }}>Retry PrivatePAY rail status</button>}
      </div><ShieldCheck size={19} /></div>
      <div className="payment-disclosure"><ShieldCheck size={17} /><span>Choose regular or protected USDC. The payment request keeps the merchant address and exact total.</span></div>
    </section>
    <section className="payment-form card-surface">
      <div className="payment-form-head">
        <span className="small-label">PAYMENT</span>
        <span className="magicblock-powered"><span>Powered by</span><img src="/assets/magicblock-logo.png" alt="MagicBlock" /></span>
      </div>
      <label>Paying wallet<select value={payerId} disabled={state.busy} onChange={event => setPayerId(event.target.value)}>
        <option value="">Select a Solana wallet</option>
        {wallets.filter(wallet => wallet.solanaAddress).map(wallet => <option key={wallet.id} value={`local:${wallet.id}`}>PDAO Wallet · {wallet.solanaAddress.slice(0, 8)}…{wallet.solanaAddress.slice(-6)}</option>)}
        {connectedWallets.filter(wallet => wallet.chain === 'solana').map(wallet => <option key={wallet.id} value={`external:${wallet.id}`}>{wallet.name} · {wallet.address.slice(0, 8)}…{wallet.address.slice(-6)}</option>)}
      </select>{payer && <small className="payer-address">{payer}</small>}</label>
      {!payer && <div className="wallet-needed"><span>Connect or select a Solana wallet to pay.</span><button className="text-action" onClick={() => onNavigate('wallet')}>Open wallets <ArrowUpRight size={14} /></button></div>}
      <PrivatePayBalance owner={owner} localPayer={localPayer} externalPayer={externalPayer} />
      <label>Marketplace service<select value={serviceId} disabled={state.busy} onChange={event => {
        const next = paymentServices.find(service => service.id === event.target.value)
        setPassphrase('')
        setServiceId(next?.id ?? '')
        setServiceInput(next ? serviceInputTemplate(next) : '')
      }}>
        <option value="">Choose a service</option>
        {paymentServices.map(service => <option key={service.id} value={service.id}>{service.title ?? service.name ?? service.id} · {catalogPrice(service).label}</option>)}
        {serviceId && !selectedService && <option value={serviceId}>{serviceId} · unavailable</option>}
      </select></label>
      {catalogState === 'unavailable' && <div className="wallet-needed"><span>Could not refresh marketplace services.</span><button type="button" className="text-action" onClick={onRefreshCatalog}>Refresh services</button></div>}
      {selectedService?.id && servicePrice && (servicePrice.kind === 'paid' || servicePrice.kind === 'free') && <>
        {servicePrice.kind === 'paid' && <label>Pay with<select value={paymentMethod} disabled={state.busy} onChange={event =>
          setPaymentMethod(event.target.value === 'direct' ? 'direct' : 'privatepay')}>
          <option value="direct">Regular USDC</option>
          <option value="privatepay">Protected USDC</option>
        </select></label>}
        <label className="service-json-label">Service input JSON<textarea value={serviceInput} onChange={event => setServiceInput(event.target.value)} spellCheck={false}
          aria-describedby={selectedService.id.startsWith('verify.') ? 'verification-input-help' : undefined} /></label>
        {selectedService.id.startsWith('verify.') && <p id="verification-input-help" className="payment-input-help">
          Add a Solana mint under <code>mint</code>, an EVM contract under <code>asset</code> with its <code>network</code>, or the evidence to check under <code>record</code>. Example: <code>{'{"record":{"id":"your-record-id","evidence":"public evidence"}}'}</code>. Never enter a recovery phrase or private key.
        </p>}
        <ExchangePurchases key={selectedService.id} service={{ id: selectedService.id, title: selectedService.title ?? selectedService.name ?? selectedService.id, kind: servicePrice.kind,
          inputSchema: selectedService.input_schema }}
          inputText={serviceInput} selectedPayerId={localPayer ? `vault:${localPayer.id}` : payerId} paymentMethod={paymentMethod}
          connectedWallets={connectedWallets}
          accountScope={user?.sub ?? 'guest'} onOpenWallets={() => onNavigate('wallet')} />
      </>}
      {serviceId && attempt && <button type="button" className="text-action" onClick={() => { setServiceId(''); setServiceInput('') }}>View previous checkout</button>}
      {merchantError && <div className="wallet-needed"><span>Could not verify the marketplace merchant.</span><button type="button" className="text-action" onClick={() => setMerchantCheck(previous => previous + 1)}>Retry merchant lookup</button></div>}
      {(localError || (!serviceId && state.error)) && <div className="form-error" role="alert">{localError || state.error}</div>}
      {!serviceId && attempt && <div className="quote-result" aria-live="polite">
        <div className="quote-result-heading">Previous PrivatePAY checkout</div>
        <div className="quote-value">{formatUsdc(attempt.intent.amount)} USDC</div>
        <div className="quote-reference"><span>Quoted resource</span><code>{attempt.intent.resource}</code></div>
        <div className="quote-reference"><span>Provider</span><code>{attempt.intent.providerId}</code></div>
        <section className="quote-detail-grid">
          <div><small>NETWORK</small><b>Solana Mainnet</b></div><div><small>SETTLEMENT</small><b>Private ephemeral rollup</b></div>
          <div className="quote-recipient"><small>RECIPIENT</small><code>{attempt.intent.recipient}</code><button className="quote-copy" onClick={() => void copyRecipient()}>Copy</button></div>
        </section>
        {attempt.requestId && <div className="quote-reference"><span>Request</span><code>{attempt.requestId}</code></div>}
        {attempt.paymentId && <div className="quote-reference"><span>Payment</span><code>{attempt.paymentId}</code></div>}
        {localPayer && attempt.paymentId && <label className="payment-passphrase">Unlock local wallet<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} autoComplete="current-password" /></label>}
        {state.stage === 'pending' && <section className="payment-step settlement-step"><p>Settlement is unresolved. Reopen Payments with the same account and payer to check this checkout. Checking status never submits another payment.</p></section>}
        {state.stage === 'paid' && <section className="payment-step settlement-step"><b>{state.receiptVerified ? 'Receipt verified with the original payer' : 'Payment accepted · provider reports settlement'}</b>
          <div className="quote-reference"><span>Private receipt reference</span><code>{state.reference}</code></div>
          <p>{state.receiptVerified ? 'The checkout status matches the reviewed payment terms.' : 'Sign a status message to verify the receipt for this checkout.'}</p>
          <small>Service fulfillment is unconfirmed. This checkout has no Exchange job attached.</small></section>}
        {['failed', 'expired'].includes(state.stage) && <p>The authorized status read reports this payment as {state.stage}.</p>}
        {attempt.paymentId && <section className="payment-step">
          <p>Sign one read-only message with the original payer to check this purchase. Checking status never submits a payment.</p>
          <button className="button-secondary payment-step-button" disabled={state.busy || Boolean(localPayer && !passphrase)} onClick={() => void checkStatus()}>{state.busy ? 'Working…' : 'Sign to check payment status'}</button>
        </section>}
        {state.retryAt && <small>Provider retry time: {new Date(state.retryAt).toLocaleTimeString()}</small>}
        <button className="text-action payment-reset" disabled={state.busy || Boolean(unresolved)} onClick={() => void reset()}>Close previous checkout</button>
      </div>}
    </section>
    <ExternalPrivatePay payer={owner?.payer} treasury={merchant} localPayer={localPayer} externalPayer={externalPayer} onOpenExchange={() => onNavigate('exchange')}
      onOpenWalletConnect={link => { if (isWalletConnectPayEntryLink(link)) setWalletConnectRequest({ link }) }} />
    {!entryLink && walletConnectPanel}
  </div>
}
