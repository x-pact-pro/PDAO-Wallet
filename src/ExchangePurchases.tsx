import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, ExternalLink } from 'lucide-react'
import { useAuth0 } from '@auth0/auth0-react'
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from '@solana/wallet-standard-features'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import { serviceInputIsActionableError, serviceInputMessage, validateServiceInput } from './lib/exchangeCatalog'
import { formatUsdc, PRIVATEPAY_ORIGIN } from './lib/privatepay'
import ExchangeJobPrivatePay from './ExchangeJobPrivatePay'
import {
  checkExchangeSignature, createExchangePaymentRpc, createExchangePurchaseClient, ExchangeInputRejected, exchangeInput,
  finishExchangeCreate, readExchangeCreate, readExchangePurchases, reserveExchangeCreate, saveExchangePurchase, SellerCheckoutUnavailable,
  withExchangePaymentLock, type ExchangeJob, type ExchangeReceipt, type ExchangeTransactionReview, type Purchase, type SellerSettlement,
} from './lib/exchangePurchase'
import { createJupiterTradeRpc } from './lib/jupiterTradeRpc'
import type { WalletRecord } from './lib/walletVault'
import { useWalletSessionUnlocked } from './useWalletSessionUnlocked'
import { exchangeRequestUserMessage } from './lib/operationUserMessage'
import { solanaFeeLabel } from './lib/solanaFeeLabel'

type Props = {
  service?: { id: string; title: string; kind: 'free' | 'paid'; seller?: true; catalogPrice?: string; inputSchema?: Record<string, unknown> }
  inputText: string
  selectedPayerId?: string
  paymentMethod?: PaymentMethod
  accountScope: string
  connectedWallets: readonly ConnectedExternalWallet[]
  onOpenWallets: () => void
}
type Observation = {
  job?: ExchangeJob
  chain?: 'pending' | 'finalized' | 'failed'
  receipt?: ExchangeReceipt
  settlement?: SellerSettlement
  retryProof?: boolean
}
type Operation = 'start' | 'review' | 'approve' | 'status' | 'proof' | 'capability'
type PaymentMethod = 'direct' | 'privatepay'

function pendingPurchase(item: Purchase, observation?: Observation) {
  if (!item.quote || observation?.job?.status === 'completed') return false
  if (item.payment) return observation?.chain !== 'failed'
  return item.quote.expiresAt > Date.now() && observation?.job?.status !== 'cancelled' && observation?.job?.status !== 'failed'
}

function canSign(wallet: ConnectedExternalWallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> {
  if (wallet.chain !== 'solana' || (wallet.solanaChain && wallet.solanaChain !== 'solana:mainnet')) return false
  const feature = wallet.wallet.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction] | undefined
  return wallet.account.chains.includes('solana:mainnet') && wallet.account.features.includes(SolanaSignTransaction) &&
    typeof feature?.signTransaction === 'function' && Boolean(feature.supportedTransactionVersions?.includes('legacy'))
}

function serviceDisplayName(serviceId: string, current?: Props['service']) {
  if (current?.id === serviceId) return current.title
  if (serviceId.startsWith('external.')) return 'Marketplace service'
  return ({
    'verify.basic': 'Basic verification',
    'verify.deep': 'Deep verification',
    'receipt.verify': 'Receipt verification',
  } as Record<string, string>)[serviceId] ?? 'Saved service'
}

export default function ExchangePurchases({ service, inputText, accountScope, connectedWallets, onOpenWallets, selectedPayerId, paymentMethod }: Props) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const paymentRpc = useMemo(() => createExchangePaymentRpc(fetch, isAuthenticated
    ? createJupiterTradeRpc(options => getAccessTokenSilently(options), globalThis.window?.PDAO_CONFIG?.walletApi, true)
    : undefined), [isAuthenticated, getAccessTokenSilently])
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [activeId, setActiveId] = useState('')
  const [observations, setObservations] = useState<Record<string, Observation>>({})
  const [local, setLocal] = useState<WalletRecord[]>([])
  const [catalogPayerId, setPayerId] = useState('')
  const payerId = selectedPayerId ?? catalogPayerId
  const [passphrase, setPassphrase] = useState('')
  const [review, setReview] = useState<ExchangeTransactionReview>()
  const [activity, setActivity] = useState<Operation>()
  const [message, setMessage] = useState('')
  const [createPending, setCreatePending] = useState(false)
  const [sellerAvailable, setSellerAvailable] = useState<boolean>()
  const [paymentChoice, setPaymentChoice] = useState<{ serviceId: string; method: PaymentMethod }>()
  const operation = useRef<{ kind: Operation; abort: AbortController } | undefined>(undefined)
  const currentWallets = useRef(connectedWallets)
  const serviceId = service?.id
  const inputError = service ? validateServiceInput(service.inputSchema, inputText, service.id) : undefined
  const inputMessage = serviceInputMessage(serviceId, inputText, inputError)
  const inputMessageIsError = serviceInputIsActionableError(serviceId, inputText, inputError)
  const purchase = purchases.find(item => item.jobId === activeId)
  const observed = purchase ? observations[purchase.jobId] : undefined
  const external = connectedWallets.filter(canSign)
  const selectedExternal = external.find(wallet => `external:${wallet.id}` === payerId)
  const selectedLocal = local.find(wallet => `vault:${wallet.id}` === payerId)
  const localWalletUnlocked = useWalletSessionUnlocked(selectedLocal?.id)
  const payer = selectedExternal?.address ?? selectedLocal?.solanaAddress
  const pendingSameService = purchases.find(item => item.serviceId === service?.id && pendingPurchase(item, observations[item.jobId]))
  const directRecovery = createPending || Boolean(pendingSameService)
  const usePrivatePay = service?.kind === 'paid' && !directRecovery &&
    (paymentMethod === 'privatepay' || (paymentMethod === undefined &&
      paymentChoice?.serviceId === service.id && paymentChoice.method === 'privatepay'))
  const sellerRelevant = Boolean((service?.seller && !usePrivatePay) || purchase?.quote?.seller)

  useLayoutEffect(() => { currentWallets.current = connectedWallets }, [connectedWallets])
  useLayoutEffect(() => { setPaymentChoice(undefined) }, [serviceId, accountScope])
  useLayoutEffect(() => {
    setReview(undefined)
    setPassphrase('')
    const current = operation.current
    if (current?.kind === 'review' || current?.kind === 'approve') current.abort.abort()
  }, [activeId, payerId, payer, selectedExternal?.wallet])
  useLayoutEffect(() => () => operation.current?.abort.abort(), [])
  useEffect(() => {
    setSellerAvailable(undefined)
    if (!sellerRelevant) return
    const abort = new AbortController()
    void createExchangePurchaseClient().idempotency(abort.signal, true).then(available => {
      if (!abort.signal.aborted) setSellerAvailable(available)
    }).catch(() => {})
    return () => abort.abort()
  }, [sellerRelevant])
  useLayoutEffect(() => {
    function restoreCreate() {
      try { setCreatePending(Boolean(serviceId && readExchangeCreate(window.localStorage, accountScope, serviceId))) }
      catch { setMessage('The saved Exchange request could not be read.') }
    }
    restoreCreate()
    window.addEventListener('storage', restoreCreate)
    return () => window.removeEventListener('storage', restoreCreate)
  }, [serviceId, accountScope])
  useEffect(() => {
    let mounted = true
    function restore() {
      try { setPurchases(readExchangePurchases(window.localStorage, accountScope)) }
      catch { setMessage('This browser could not read saved Exchange jobs.') }
    }
    restore()
    window.addEventListener('storage', restore)
    void import('./lib/walletVault').then(vault => vault.listWallets()).then(items => {
      if (mounted) setLocal(items)
    }).catch(() => {})
    return () => { mounted = false; window.removeEventListener('storage', restore) }
  }, [accountScope])

  function observe(jobId: string, value: Observation) {
    setObservations(previous => ({ ...previous, [jobId]: { ...previous[jobId], ...value } }))
  }
  function save(item: Purchase) {
    const stored = saveExchangePurchase(window.localStorage, accountScope, item)
    setPurchases(previous => [stored, ...previous.filter(purchase => purchase.jobId !== stored.jobId)])
    return stored
  }
  async function run(kind: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return
    const current = { kind, abort: new AbortController() }
    operation.current = current
    setActivity(kind); setMessage('')
    try { await action(current.abort.signal) }
    catch (error) {
      if (!current.abort.signal.aborted) {
        if (error instanceof SellerCheckoutUnavailable) setSellerAvailable(false)
        setMessage(exchangeRequestUserMessage(error instanceof Error ? error.message : 'The Exchange request failed.'))
      }
    } finally {
      if (operation.current === current) {
        operation.current = undefined
        if (!current.abort.signal.aborted || current.kind === 'review' || current.kind === 'approve') setActivity(undefined)
      }
    }
  }

  async function observeDelivery(item: Purchase, job: ExchangeJob, signal: AbortSignal) {
    const exchange = createExchangePurchaseClient()
    const receipt = await exchange.receipt(item, job, signal)
    observe(item.jobId, { receipt, settlement: undefined })
    if (item.quote?.seller) {
      try { observe(item.jobId, { settlement: await exchange.sellerSettlement(item, receipt, signal) }) }
      catch { signal.throwIfAborted() }
    }
  }

  function start() {
    if (!service || usePrivatePay || pendingSameService || (service.kind === 'paid' && !payer)) return
    void run('start', async signal => withExchangePaymentLock(`create:${accountScope}:${service.id}`, async () => {
      const existing = readExchangePurchases(window.localStorage, accountScope)
        .find(item => item.serviceId === service.id && pendingPurchase(item, observations[item.jobId]))
      if (existing) {
        setPurchases(previous => [existing, ...previous.filter(item => item.jobId !== existing.jobId)])
        setActiveId(existing.jobId)
        setMessage('This service already has a saved purchase. Check the original job first.')
        return
      }
      const input = exchangeInput(inputText)
      const exchange = createExchangePurchaseClient()
      const previousAttempt = readExchangeCreate(window.localStorage, accountScope, service.id)
      if (createPending && !previousAttempt) {
        throw new Error('The original Exchange request is missing. Check saved jobs before starting another request.')
      }
      const replayReservation = previousAttempt
        ? reserveExchangeCreate(window.localStorage, accountScope, service.id, input, previousAttempt.idempotent, service.kind === 'paid' ? payer : undefined)
        : undefined
      if (inputError && !replayReservation) throw new Error(inputError)
      const supported = await exchange.idempotency(signal, service.seller)
      if (service.seller && !supported) throw new SellerCheckoutUnavailable('Recoverable seller checkout is currently unavailable.')
      const { attempt, replay } = replayReservation ?? reserveExchangeCreate(window.localStorage, accountScope, service.id, input, supported, service.kind === 'paid' ? payer : undefined)
      setCreatePending(true)
      if (replay && (!attempt.idempotent || !supported)) {
        throw new Error('This Exchange request could not be recovered safely. Check saved jobs before contacting support.')
      }
      try {
        const { purchase: saved, job, pending, expired } = await exchange.start(service.id, input, service.kind === 'paid', attempt, signal)
        const stored = save(saved)
        observe(saved.jobId, { job })
        setActiveId(saved.jobId)
        if (pending) setMessage('Exchange is preparing the original job. Check its status or retry this same request.')
        else {
          finishExchangeCreate(window.localStorage, accountScope, service.id, attempt.token)
          setCreatePending(false)
          if (expired) setMessage('The original quote expired. The job was saved and you can request a new quote.')
        }
        if (job.receiptId) await observeDelivery(stored, job, signal)
      } catch (error) {
        if (error instanceof ExchangeInputRejected && !replay) {
          finishExchangeCreate(window.localStorage, accountScope, service.id, attempt.token)
          setCreatePending(false)
        }
        throw error
      }
    }))
  }

  function check(item: Purchase) {
    setActiveId(item.jobId)
    void run('status', async signal => {
      const exchange = createExchangePurchaseClient()
      const job = await exchange.status(item, signal)
      observe(item.jobId, { job, receipt: undefined, settlement: undefined, retryProof: false })
      if (job.receiptId && job.status === 'completed') {
        await observeDelivery(item, job, signal)
      }
      if (item.payment && job.status !== 'completed') {
        const chain = await paymentRpc.status(item.payment.signature, signal)
        observe(item.jobId, { chain })
        if (chain === 'finalized' && item.payment.stage === 'proof-unknown' && job.status === 'awaiting_payment' &&
            !job.started && !job.paymentVerified) {
          observe(item.jobId, { retryProof: await exchange.idempotency(signal, Boolean(item.quote?.seller)) })
        }
      }
    })
  }

  function prepare() {
    if (!purchase?.quote || purchase.payment || !payer || purchase.quotedPayer !== payer) return
    const quote = purchase.quote
    void run('review', async signal => {
      const transaction = await createExchangePurchaseClient().build(quote, payer, signal)
      setReview(await paymentRpc.review(transaction, signal))
    })
  }

  function approve() {
    if (!purchase || purchase.payment || !review || review.payer !== payer) return
    const signingPassphrase = localWalletUnlocked ? undefined : passphrase || undefined
    void run('approve', async signal => withExchangePaymentLock(purchase.jobId, async () => {
      const latest = readExchangePurchases(window.localStorage, accountScope).find(item => item.jobId === purchase.jobId)
      if (!latest || latest.payment) throw new Error('Check the original job before trying another payment.')
      const rpc = paymentRpc
      const exchange = createExchangePurchaseClient()
      const job = await exchange.status(latest, signal)
      if (job.status !== 'awaiting_payment' || job.started || job.paymentVerified) {
        throw new Error('This Exchange job is no longer awaiting an unsigned payment.')
      }
      if (latest.quote?.seller) await exchange.requireSellerCheckout(signal)
      await rpc.isCurrent(review, signal)
      let signed: string
      if (selectedLocal) {
        const vault = await import('./lib/walletVault')
        const record = (await vault.listWallets()).find(item => item.id === selectedLocal.id && item.solanaAddress === payer)
        signal.throwIfAborted()
        if (!record) throw new Error('The selected local wallet changed.')
        signed = await vault.signPreparedSolanaTransaction(record, signingPassphrase, review.prepared, review.payer)
      } else {
        const connected = currentWallets.current.filter(canSign).find(wallet =>
          selectedExternal && wallet.id === selectedExternal.id && wallet.wallet === selectedExternal.wallet && wallet.address === payer)
        if (!connected) throw new Error('The selected payer is no longer connected.')
        signed = await signWithExternalSolanaWallet(connected, { ...review.prepared, allowWalletTransactionChanges: true })
      }
      signal.throwIfAborted()
      let signature: string
      try { signature = checkExchangeSignature(review, signed) }
      catch (error) {
        if (selectedLocal) throw error
        const adjustedReview = await rpc.reviewWalletAdjustment(review, signed, signal)
        setReview(adjustedReview)
        setMessage('Your wallet adjusted this payment. Review it again before signing. No payment has been sent.')
        return
      }
      if (latest.quote?.seller) await exchange.requireSellerCheckout(signal)
      await rpc.isCurrent(review, signal)
      const original = { ...latest, payment: { payer: review.payer, signature, stage: 'submitted' as const } }
      save(original)
      setReview(undefined); setPassphrase('')
      observe(original.jobId, { chain: 'pending' })
      try { await rpc.submit(signed, signature, signal) }
      catch { throw new Error('Submission could not be confirmed. Check the saved signature before taking another action.') }
      setMessage('Payment submitted to Solana. Check the original status before submitting its proof to Exchange.')
    }))
  }

  function verify(item: Purchase) {
    if (!item.payment || observed?.chain !== 'finalized' || (item.payment.stage === 'proof-unknown' && !observed.retryProof)) return
    void run('proof', async signal => withExchangePaymentLock(item.jobId, async () => {
      const latest = readExchangePurchases(window.localStorage, accountScope).find(purchase => purchase.jobId === item.jobId)
      if (!latest?.payment || latest.payment.signature !== item.payment?.signature) {
        throw new Error('Check the original Exchange job before trying again.')
      }
      const exchange = createExchangePurchaseClient()
      const job = await exchange.status(latest, signal)
      observe(item.jobId, { job, retryProof: false })
      if (job.status !== 'awaiting_payment' || job.started || job.paymentVerified) {
        setMessage('Exchange is already handling this job. Check its status for delivery.')
        return
      }
      if (latest.quote?.seller) await exchange.requireSellerCheckout(signal)
      else if (latest.payment.stage === 'proof-unknown' && !await exchange.idempotency(signal)) {
        throw new Error('This Exchange service could not verify support for resubmitting proof. Continue checking the original job.')
      }
      if (await paymentRpc.status(latest.payment.signature, signal) !== 'finalized') {
        throw new Error('The original transaction is still awaiting finality on Solana.')
      }
      const uncertain = { ...latest, payment: { ...latest.payment, stage: 'proof-unknown' as const } }
      save(uncertain)
      try {
        const result = await exchange.submitProof(latest, signal)
        if (result === 'verifying') {
          save({ ...latest, payment: { ...latest.payment, stage: 'verifying' } })
          setMessage('Exchange is verifying the saved signature. You can verify that same payment again.')
          return
        }
        observe(item.jobId, { job: result })
        if (result.receiptId && result.status === 'completed') await observeDelivery(latest, result, signal)
      } catch (error) {
        if (error instanceof SellerCheckoutUnavailable) throw error
        throw new Error('Exchange confirmation was interrupted. Check the original job for delivery before contacting support.')
      }
    }))
  }

  if (!service && !purchases.length) return null
  const visiblePurchases = selectedPayerId === undefined ? purchases : purchases.filter(item => item.serviceId === serviceId)
  const paidReceipt = Boolean(purchase?.quote && observed?.receipt)
  const sellerQuote = purchase?.quote?.seller
  const canMutateSeller = !sellerQuote || sellerAvailable === true
  const isPayable = purchase?.quote && purchase.quote.expiresAt > Date.now() && !purchase.payment &&
    (!observed?.job || (observed.job.status === 'awaiting_payment' && !observed.job.started && !observed.job.paymentVerified))
  const canChoosePayer = (service?.kind === 'paid' && (usePrivatePay || !service.seller || sellerAvailable === true) && !pendingSameService) ||
    (isPayable && canMutateSeller)
  return <section className="service-detail card-surface" aria-label="Service checkout and orders">
    {service?.kind === 'paid' && <div className="service-run-side">
      {paymentMethod === undefined && <label>Payment method<select value={usePrivatePay ? 'privatepay' : 'direct'} disabled={!!activity || directRecovery}
        onChange={event => setPaymentChoice({ serviceId: service.id, method: event.target.value === 'privatepay' ? 'privatepay' : 'direct' })}>
        <option value="direct">Direct USDC</option>
        <option value="privatepay">Job-specific PrivatePAY</option>
      </select></label>}
      {directRecovery && <p>The original job uses Direct USDC. Continue it using the saved request or job.</p>}
    </div>}
    {sellerRelevant && !usePrivatePay && sellerAvailable !== true && <div className="service-run-side">
      <p>{sellerAvailable === undefined ? 'Checking seller checkout availability…' :
        'Recoverable seller checkout is unavailable. You can still check an original job or receipt.'}</p>
      {service?.seller && service.kind === 'paid' && service.catalogPrice &&
        <p>Listed service price {service.catalogPrice}. The exact buyer total and fee breakdown require a seller quote.</p>}
      {sellerAvailable === false && <button className="button-secondary" type="button" disabled={!!activity}
        onClick={() => void run('capability', async signal => {
          setSellerAvailable(await createExchangePurchaseClient().idempotency(signal, true))
        })}>Check seller checkout availability</button>}
    </div>}
    {canChoosePayer && selectedPayerId === undefined && <div className="service-run-side">
      {external.length || local.length ? <label>Solana payer<select value={payerId} disabled={!!activity}
        onChange={event => setPayerId(event.target.value)}>
        <option value="">Choose a signing wallet</option>
        {external.map(wallet => <option value={`external:${wallet.id}`} key={`external:${wallet.id}`}>{wallet.name} · {wallet.address}</option>)}
        {local.map(wallet => <option value={`vault:${wallet.id}`} key={`vault:${wallet.id}`}>On-device wallet · {wallet.solanaAddress}</option>)}
      </select></label> : <p>Connect a Solana signing wallet or use an on-device wallet to pay.</p>}
      <button type="button" className="text-action" disabled={!!activity} onClick={onOpenWallets}>Open Wallets</button>
    </div>}
    {service && usePrivatePay && <>
      {inputMessage && <p role={inputMessageIsError ? 'alert' : 'status'}
        className={`service-input-notice ${inputMessageIsError ? 'is-invalid' : 'is-guidance'}`}>{inputMessage}</p>}
      <ExchangeJobPrivatePay key={`${accountScope}:${service.id}`} service={service} inputText={inputText} inputError={inputError}
        accountScope={accountScope} payer={payer ?? ''} signerId={payerId} connectedWallets={connectedWallets} onOpenWallets={onOpenWallets} />
    </>}
    {service && !usePrivatePay && <div className="service-run-side">
      {inputMessage && <p role={inputMessageIsError ? 'alert' : 'status'}
        className={`service-input-notice ${inputMessageIsError ? 'is-invalid' : 'is-guidance'}`}>{inputMessage}</p>}
      {pendingSameService ? <button className="button-secondary" type="button" disabled={!!activity}
        onClick={() => check(pendingSameService)}>Continue saved request</button>
        : (!service.seller || sellerAvailable === true) && <button className="button-primary" type="button" onClick={start}
          disabled={!!activity || Boolean(inputError && !createPending) || (service.kind === 'paid' && !payer)}>
          {activity === 'start' ? 'Starting…' : createPending ? 'Recover original service request' :
            service.kind === 'paid' ? service.seller ? 'Create exact seller quote' : 'Create exact quote' : 'Run free service'}<ArrowRight size={15} />
        </button>}
      {createPending && <p>Restore the original service input and payer to recover a request whose response was interrupted.</p>}
    </div>}
    {visiblePurchases.length > 0 && <label>Saved requests<select value={activeId} disabled={!!activity}
      onChange={event => { const item = purchases.find(job => job.jobId === event.target.value); if (item) check(item) }}>
      <option value="">Choose a request</option>
      {visiblePurchases.map((item, index) => <option key={item.jobId} value={item.jobId}>
        {serviceDisplayName(item.serviceId, service)} · Request {index + 1}
      </option>)}
    </select></label>}
    {purchase && <div className="service-job-status">
      <h3>{serviceDisplayName(purchase.serviceId, service)}</h3>
      <details className="service-purchase-details"><summary>Payment details</summary>
      <p>Request reference <code>{purchase.jobId}</code></p>
      {purchase.quote && <div className="mandate-terms"><dl>
        <div>
        <dt>{sellerQuote ? 'Buyer total to Exchange treasury' : 'Exact service price'}</dt><dd>{formatUsdc(purchase.quote.units)} USDC</dd>
        </div>
        {sellerQuote && <>
          <div><dt>Seller proceeds</dt><dd>{formatUsdc(sellerQuote.proceeds)} USDC</dd></div>
          <div><dt>Platform fee</dt><dd>{formatUsdc(sellerQuote.platformFee)} USDC</dd></div>
          <div><dt>Processing fee</dt><dd>{formatUsdc(sellerQuote.processingFee)} USDC</dd></div>
          <div><dt>Seller payout address</dt><dd><code>{sellerQuote.payoutAddress}</code></dd></div>
        </>}
        <div>
        <dt>Payment network</dt><dd>Solana Mainnet</dd>
        </div><div>
        <dt>Service target</dt><dd>{purchase.quote.target === 'solana-mainnet-beta' ? 'Solana Mainnet' : purchase.quote.target.replaceAll('-', ' ')}</dd>
        </div><div>
        <dt>Quoted payer</dt><dd><code>{purchase.quotedPayer}</code></dd>
        </div><div>
        <dt>{sellerQuote ? 'Exchange treasury' : 'Recipient'}</dt><dd><code>{purchase.quote.owner}</code></dd>
        </div><div>
        <dt>Recipient USDC account</dt><dd><code>{purchase.quote.tokenAccount}</code></dd>
        </div><div>
        <dt>Quote expires</dt><dd>{new Date(purchase.quote.expiresAt).toLocaleString()}</dd>
        </div>
      </dl></div>}
      {purchase.payment && <p>Transaction reference <code>{purchase.payment.signature}</code></p>}
      </details>
      {isPayable && canMutateSeller && <div className="service-run-side">
        <p>{sellerQuote ? 'You send one public USDC transfer to the Exchange treasury. Exchange handles the seller payout separately.' :
          'Solana records this USDC payment publicly.'}</p>
        {payer !== purchase.quotedPayer && <p>Select the wallet shown as the quoted payer to review this payment.</p>}
        {payer === purchase.quotedPayer && payer && !review && <button className="button-secondary" type="button"
          disabled={!!activity} onClick={prepare}>Review payment transaction</button>}
        {review && <div>
          <p>Network fee <b>{solanaFeeLabel(review.feeLamports)}</b>{review.rentLamports > 0 && <>. A new USDC payment account may need a one-time reserve of up to <b>{solanaFeeLabel(review.rentLamports)}</b>.</>}</p>
          {review.walletAdjusted && <p role="status">Your wallet adjusted this payment. Review the current network fee and confirm again before it is sent.</p>}
          {selectedLocal && !localWalletUnlocked && <label>Unlock using your current wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
          {selectedLocal && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Review the amount and network costs, then approve.</p>}
          <button type="button" className="button-primary" onClick={approve} disabled={!!activity || Boolean(selectedLocal && !localWalletUnlocked && !passphrase)}>
            {review.walletAdjusted ? 'Confirm updated review and approve in wallet' : `Approve and send ${formatUsdc(review.quote.units)} USDC`}
          </button>
          <button type="button" className="text-action" disabled={!!activity} onClick={() => { setReview(undefined); setPassphrase('') }}>Cancel payment review</button>
        </div>}
      </div>}
      {purchase.quote && <p><b>{sellerQuote ? 'Buyer payment' : 'Payment'}</b> {paidReceipt || observed?.job?.paymentVerified ? 'Verified by Exchange' : observed?.chain === 'finalized' ? 'Finalized on Solana. Exchange verification may still be pending.'
        : observed?.chain === 'failed' ? 'Failed on Solana; the service transfer did not settle.'
          : purchase.payment ? 'Original submission is awaiting confirmation' : observed?.job?.status === 'recovery_required' ? 'Exchange reports it accepted a payment'
            : purchase.quote.expiresAt <= Date.now() ? 'Quote expired' : 'Awaiting payment'}</p>}
      <p><b>Service delivery</b> {observed?.job?.status === 'completed' ?
        sellerQuote && !observed.receipt ? 'Exchange reports completion. Delivery receipt is unverified.' : 'Completed' :
        observed?.job?.status === 'recovery_required'
        ? 'Recovery required. The service will not be replayed automatically.' : observed?.job?.started ? 'Processing'
          : observed?.job?.status?.replaceAll('_', ' ') ?? 'Check delivery status.'}</p>
      {sellerQuote && <p><b>Seller payout</b> {observed?.settlement?.status === 'settled' ? <>Exchange records a separate payout. Signature <code>{observed.settlement.payoutSignature}</code></> :
        observed?.settlement?.status === 'pending' ? 'Pending scheduled settlement.' :
          observed?.receipt?.sellerPayoutPending ? 'Pending when the delivery receipt was issued. Current payout status is unavailable.' :
            'Payout has yet to be confirmed.'}</p>}
      {purchase.payment?.stage === 'proof-unknown' && !paidReceipt && <p>{observed?.retryProof
        ? 'You can send the original proof again. This uses the saved signature and requires no wallet approval or new payment.'
        : 'Exchange may already have received the proof. Check this job for updates before contacting support.'}</p>}
      {observed?.job?.status === 'completed' && observed.job.result !== undefined && (!sellerQuote || observed.receipt) &&
        <details><summary>View service result</summary><pre>{JSON.stringify(observed.job.result, null, 2)}</pre></details>}
      {observed?.receipt && <a href={`${PRIVATEPAY_ORIGIN}/api/receipts/${encodeURIComponent(observed.receipt.id)}`} target="_blank" rel="noreferrer">Open verified receipt <ExternalLink size={12} /></a>}
      <button className="button-secondary" type="button" disabled={!!activity} onClick={() => check(purchase)}>Refresh status</button>
      {purchase.payment && canMutateSeller && (purchase.payment.stage !== 'proof-unknown' || observed?.retryProof) && observed?.chain === 'finalized' &&
        observed.job?.status === 'awaiting_payment' && !observed.job.started && !observed.job.paymentVerified &&
        <button className="button-primary" type="button" disabled={!!activity} onClick={() => verify(purchase)}>
          {purchase.payment.stage === 'proof-unknown' ? 'Resubmit original payment proof' : 'Verify original payment for delivery'}
        </button>}
    </div>}
    <p role="status">{activity ? 'Working on this Exchange job…' : message}</p>
  </section>
}
