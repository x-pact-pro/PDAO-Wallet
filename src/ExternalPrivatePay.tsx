import { useLayoutEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { getWalletProviderId, signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import { exchangeInput, withExchangePaymentLock } from './lib/exchangePurchase'
import { formatUsdc, PRIVATEPAY_RESOURCE } from './lib/privatepay'
import type { WalletRecord } from './lib/walletVault'
import type { NativeNetwork, NativeSendDraft } from './lib/nativeSend'
import { merchantRecordKey, merchantStatus, openMerchantCheckout, parseExternalLink, prepareMerchantPayment, readMerchantOffer,
  canRetryMerchant, isCurrentMerchantPurchase, recordMerchantDispatch, reserveMerchant, restoreMerchantSignature, savedMerchantPurchases, signMerchantPayment,
  startNextMerchantPurchase, submitMerchantPayment, terminalMerchantStatus, type SavedMerchantPurchase, type ExternalLink, type MerchantOffer, type MerchantCheckout,
  type MerchantReview, type MerchantSignature, type MerchantStatus } from './lib/externalPrivatePay'
import { createSellerHandoff, readSellerOffer, savedSellerOffer, type SellerOffer } from './lib/externalPrivatePaySeller'

export type ExternalPrivatePayProps = {
  payer?: string
  treasury: string
  onOpenWalletConnect: (link: string) => void
  onOpenAddressPayment: (draft: NativeSendDraft) => void
  localPayer?: WalletRecord
  externalPayer?: Extract<ConnectedExternalWallet, { chain: 'solana' }>
  onOpenExchange?: () => void
}

export default function ExternalPrivatePay(props: ExternalPrivatePayProps) {
  // Use the same local recovery namespace as Agent exchange. No access token is requested.
  const auth = useAuth0()
  const scope = auth.isLoading || (auth.isAuthenticated && !auth.user?.sub) ? undefined : auth.user?.sub ?? 'guest'
  return <Panel key={JSON.stringify([scope, props.payer, props.treasury, props.localPayer?.id, props.externalPayer?.id, props.externalPayer?.solanaChain, props.externalPayer && getWalletProviderId(props.externalPayer.wallet)])} {...props} scope={scope} />
}

type Selection = MerchantOffer | SellerOffer | Extract<ExternalLink, { rail: 'walletconnect' }>
type Payment = { key: string; checkout: MerchantCheckout; observation: MerchantStatus; dispatched?: string; retryable?: boolean; review?: MerchantReview; signed?: MerchantSignature }

function Panel({ scope, payer, treasury, onOpenWalletConnect, onOpenAddressPayment, onOpenExchange, localPayer, externalPayer }: ExternalPrivatePayProps & { scope?: string }) {
  const [link, setLink] = useState(''), [selection, setSelection] = useState<Selection>()
  const [addressNetwork, setAddressNetwork] = useState<NativeNetwork>('solana')
  const [recipientAddress, setRecipientAddress] = useState('')
  const [recipientAmount, setRecipientAmount] = useState('')
  const [payment, setPayment] = useState<Payment>(), [jobId, setJobId] = useState('')
  const [input, setInput] = useState('{}'), [password, setPassword] = useState(''), [error, setError] = useState('')
  const [busy, setBusy] = useState(false), [purchases, setPurchases] = useState<SavedMerchantPurchase[]>([])
  const [selectedKey, setSelectedKey] = useState<string>(), [historyRevision, setHistoryRevision] = useState(0)
  const current = useRef<AbortController | undefined>(undefined)
  const signerId = localPayer && localPayer.solanaAddress === payer && !externalPayer ? `vault:${localPayer.id}` :
    !localPayer && externalPayer && externalPayer.address === payer && externalPayer.account.address === payer &&
    externalPayer.account.chains.includes('solana:mainnet') && (!externalPayer.solanaChain || externalPayer.solanaChain === 'solana:mainnet') ?
      `external:${externalPayer.id}` : undefined
  useLayoutEffect(() => {
    current.current?.abort(); current.current = undefined
    setBusy(false); setPassword(''); setPayment(undefined)
  }, [localPayer, externalPayer?.account, externalPayer?.wallet])
  useLayoutEffect(() => () => { current.current?.abort(); current.current = undefined }, [])
  useLayoutEffect(() => {
    if (!scope || !payer) return
    let active = true
    void savedMerchantPurchases(localStorage, scope, payer).then(rows => {
      if (active) setPurchases(rows)
    }).catch(() => { if (active) setError('Original checkouts could not be read on this device.') })
    const prefix = merchantRecordKey(scope, payer)
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (!event.key || event.key.startsWith(prefix))) setHistoryRevision(n => n + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => { active = false; window.removeEventListener('storage', onStorage) }
  }, [scope, payer, historyRevision])

  function reset(value: string) {
    current.current?.abort(); current.current = undefined
    setBusy(false); setLink(value); setSelection(undefined); setPayment(undefined); setSelectedKey(undefined); setJobId(''); setError(''); setPassword(''); setInput('{}')
  }
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller; setBusy(true); setError('')
    try { await action(controller.signal) }
    catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not check this purchase.') }
    finally { if (current.current === controller) { current.current = undefined; setBusy(false) } }
  }
  function inspect(value: string, originalKey?: string) {
    reset(value)
    setSelectedKey(originalKey)
    void run(async signal => {
      const parsed = parseExternalLink(value)
      const original = parsed.rail === 'exchange' && scope && payer ? await savedSellerOffer(parsed, treasury, scope, payer, localStorage) : undefined
      const selected = parsed.rail === 'exchange' ? original ?? await readSellerOffer(parsed, treasury, signal)
        : parsed.rail === 'magicblock' ? await readMerchantOffer(parsed, signal) : parsed
      signal.throwIfAborted(); setSelection(selected)
    })
  }
  function merchantAction(action: 'open' | 'status' | 'prepare' | 'sign' | 'submit' | 'retry' | 'next') {
    if (!scope || !payer || selection?.rail !== 'magicblock') return
    const name = merchantRecordKey(scope, payer, selection.url)
    void run(signal => withExchangePaymentLock(name, async () => {
      signal.throwIfAborted()
      if (selection.merchant === payer) throw new Error('Select a payer different from this merchant.')
      const saved = reserveMerchant(localStorage, name, payment?.key ?? selectedKey)
      setSelectedKey(saved.key)
      if (action === 'open') setHistoryRevision(n => n + 1)
      const checkout = payment?.checkout ?? (await openMerchantCheckout(selection, payer, saved.key, signal)).checkout
      const status = await merchantStatus(checkout, saved.signature, signal)
      signal.throwIfAborted()
      const observed: Payment = { key: saved.key, checkout, observation: status, dispatched: saved.signature, retryable: canRetryMerchant(status, saved, signerId) }
      setPayment(observed)
      if (action === 'next') {
        const next = startNextMerchantPurchase(localStorage, name, saved.key, status)
        setSelectedKey(next.key); setPayment(undefined); setPassword(''); setHistoryRevision(n => n + 1)
        // The new key is durable before POST. A lost creation response reopens this same purchase.
        const opened = await openMerchantCheckout(selection, payer, next.key, signal)
        const observation = await merchantStatus(opened.checkout, undefined, signal)
        signal.throwIfAborted(); setPayment({ key: next.key, checkout: opened.checkout, observation })
        return
      }
      if (action === 'open' || action === 'status' || status.status !== 'created' || status.signature) return
      if (!isCurrentMerchantPurchase(localStorage, name, saved.key)) return
      if (saved.signature) {
        if (action !== 'retry' || !observed.retryable || !saved.wireHash) return
        const review = await prepareMerchantPayment(checkout, signal)
        const signed = await restoreMerchantSignature(review, saved.signature, saved.wireHash)
        const settled = await submitMerchantPayment(review, signed, signal)
        signal.throwIfAborted(); setPayment({ ...observed, dispatched: signed.signature, retryable: false, observation: settled })
        return
      }
      if (action === 'prepare') {
        const review = await prepareMerchantPayment(checkout, signal)
        signal.throwIfAborted(); setPayment({ ...observed, review }); return
      }
      if (!payment?.review || payment.review.checkout !== checkout) throw new Error('Review the original checkout again.')
      const review = payment.review
      if (action === 'sign') {
        setPayment({ ...observed, review })
        try {
          const signed = await signMerchantPayment(review, async prepared => {
            signal.throwIfAborted()
            if (!signerId) throw new Error('Select the original Mainnet signing wallet.')
            if (externalPayer) return signWithExternalSolanaWallet(externalPayer, prepared)
            if (!localPayer || localPayer.solanaAddress !== payer) throw new Error('Select the original on-device wallet.')
            const vault = await import('./lib/walletVault')
            signal.throwIfAborted()
            return vault.signPreparedSolanaTransaction(localPayer, password, prepared, payer)
          }, signal)
          signal.throwIfAborted(); setPayment({ ...observed, review, signed })
        } finally { if (!signal.aborted) setPassword('') }
        return
      }
      if (!payment.signed || !signerId) throw new Error('Approve the exact merchant payment before submitting.')
      if (Date.now() >= review.expiresAt) throw new Error('The original checkout expired. Check its status.')
      const { signature } = payment.signed
      recordMerchantDispatch(localStorage, name, saved.key, payment.signed, signerId)
      setPayment({ ...observed, dispatched: signature })
      const settled = await submitMerchantPayment(review, payment.signed, signal)
      signal.throwIfAborted(); setPayment({ ...observed, dispatched: signature, observation: settled })
    }))
  }
  function sellerCheckout() {
    if (!scope || !payer || selection?.rail !== 'exchange') return
    void run(async signal => {
      const original = await createSellerHandoff(selection, scope, payer, exchangeInput(input), localStorage, signal)
      signal.throwIfAborted()
      if (!original.jobId) throw new Error('The original job is pending. Recover it with the same service input.')
      setJobId(original.jobId)
    })
  }
  const merchant = selection?.rail === 'magicblock' ? selection : undefined
  const seller = selection?.rail === 'exchange' ? selection : undefined
  const canPrepare = payment?.observation.status === 'created' && !payment.observation.signature && !payment.dispatched && payment.observation.expiresAt > Date.now()
  const addressAsset = addressNetwork === 'solana' ? 'SOL' : addressNetwork === 'arc' ? 'USDC' : 'ETH'
  return <section className="payment-form card-surface" aria-label="External service payment">
    <h3>Pay a service or any public address</h3>
    <p>Browse registered global marketplace services, review a compatible merchant checkout link, or prepare a direct wallet transfer to a public address. Direct transfers are public and have no PDAO commission.</p>
    {onOpenExchange && <button type="button" className="button-secondary" onClick={onOpenExchange}>Browse global marketplace services</button>}
    <form onSubmit={event => { event.preventDefault(); inspect(link) }}>
      <label>Merchant or service payment link<input type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={500} value={link}
        onChange={event => reset(event.target.value)} placeholder="Compatible MagicBlock, Agent Exchange or WalletConnect Pay link" /></label>
      <button type="submit" className="button-secondary" disabled={busy || !link}>Review link</button>
    </form>
    <form className="external-address-payment" onSubmit={event => {
      event.preventDefault()
      onOpenAddressPayment({ network: addressNetwork, to: recipientAddress.trim(), amount: recipientAmount.trim() })
    }}>
      <label>Network<select value={addressNetwork} disabled={busy} onChange={event => setAddressNetwork(event.target.value as NativeNetwork)}>
        <option value="solana">Solana · SOL</option><option value="ethereum">Ethereum · ETH</option>
        <option value="base">Base · ETH</option><option value="arbitrum">Arbitrum · ETH</option>
        <option value="robinhood">Robinhood · ETH</option><option value="arc">Arc · USDC</option>
      </select></label>
      <label>Recipient address<input type="text" autoComplete="off" spellCheck={false} maxLength={64} value={recipientAddress}
        onChange={event => setRecipientAddress(event.target.value)} placeholder="Paste a public address from any source" /></label>
      <label>Amount ({addressAsset})<input type="text" inputMode="decimal" autoComplete="off" maxLength={80} value={recipientAmount}
        onChange={event => setRecipientAmount(event.target.value)} placeholder="0.00" /></label>
      <button type="submit" className="button-secondary" disabled={!recipientAddress.trim() || !recipientAmount.trim()}>
        Review in wallet
      </button>
      <small>Wallet review shows the exact recipient, amount and network fee before signing. Direct address transfers are not private.</small>
    </form>
    {purchases.length > 0 && <label>Original MagicBlock checkouts<select value="" disabled={busy} onChange={event => {
      const original = purchases.find(row => row.id === event.target.value)
      if (original) inspect(original.url, original.key)
    }}>
      <option value="">Select a payment ID</option>{purchases.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
    </select></label>}
    {selection?.rail === 'walletconnect' && <button type="button" className="button-primary" onClick={() => onOpenWalletConnect(selection.url)}>Continue in WalletConnect Pay</button>}
    {merchant && <>
      <h4>MagicBlock merchant offer</h4>{merchant.description && <p><bdi>{merchant.description}</bdi></p>}
      {merchant.resource && <p>Service resource · <bdi>{merchant.resource}</bdi></p>}
      <dl><dt>Merchant recipient</dt><dd><code>{merchant.merchant}</code></dd>
        <dt>Buyer total · merchant receives</dt><dd>{formatUsdc(merchant.amount)} USDC</dd><dt>PDAO commission</dt><dd>None on this direct link</dd>
        <dt>Provider fee</dt><dd>{payment?.review ? '0 USDC verified' : '0 USDC required at preparation'}</dd>
        <dt>Rollup transaction fee</dt><dd>{payment?.review ? '0 lamports verified' : '0 lamports required at preparation'}</dd></dl>
      <p>Both accounts need delegated USDC on the same private Mainnet validator. A shield deposit has its own fees.</p>
      <a href={`${PRIVATEPAY_RESOURCE}#privatepay-shield`} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open USDC funding setup</a>
      {!payment && <button type="button" className="button-secondary" disabled={busy || !payer || !scope || payer === merchant.merchant}
        onClick={() => merchantAction('open')}>Open or recover original checkout</button>}
      {payer === merchant.merchant && <p>Choose a payer different from the merchant.</p>}
    </>}
    {payment && <>
      <div className="quote-reference"><span>Original MagicBlock payment</span><code>{payment.checkout.id}</code></div>
      <p role="status">{payment.observation.status === 'paid' ? 'Provider confirms rollup payment. Service delivery is unconfirmed.' : payment.dispatched && payment.observation.status === 'created'
        ? 'Submission outcome is unresolved. Check this original payment.' : `Provider status: ${payment.observation.status}.`}</p>
      {(payment.observation.signature || payment.dispatched) && <code>{payment.observation.signature ?? payment.dispatched}</code>}
      <button type="button" className="text-action" disabled={busy} onClick={() => merchantAction('status')}>Check original payment status</button>
      {terminalMerchantStatus(payment.observation) && purchases.some(row => row.id === payment.checkout.id && row.latest) &&
        <button type="button" className="button-secondary" disabled={busy} onClick={() => merchantAction('next')}>Start next purchase</button>}
      {payment.retryable && <button type="button" className="button-secondary" disabled={busy} onClick={() => merchantAction('retry')}>Retry original signed payment</button>}
      {canPrepare && !payment.review && <button type="button" className="button-secondary" disabled={busy} onClick={() => merchantAction('prepare')}>Review merchant payment</button>}
      {canPrepare && payment.review && !payment.signed && <>
        <p>Pay from <code>{payer}</code>. Review expires {new Date(payment.review.expiresAt).toLocaleString()}.</p>
        {signerId && localPayer && <label>Unlock on-device wallet<input type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} /></label>}
        {!signerId && <p>Select the original signing wallet to approve this payment.</p>}
        <button type="button" className="button-secondary" disabled={busy || !signerId || Boolean(localPayer && !password)} onClick={() => merchantAction('sign')}>Sign reviewed payment</button>
      </>}
      {canPrepare && payment.signed && <button type="button" className="button-primary" disabled={busy} onClick={() => merchantAction('submit')}>Confirm and submit merchant payment</button>}
    </>}
    {seller && <>
      <h4><bdi>{seller.title}</bdi></h4><dl><dt>Registered service</dt><dd><code>{seller.serviceId}</code></dd><dt>Seller payout address</dt><dd><code>{seller.payout}</code></dd>
        <dt>Seller receives after delivery</dt><dd>{formatUsdc(seller.proceeds)} USDC</dd>
        <dt>Platform commission</dt><dd>{formatUsdc(seller.platform)} USDC · received by PDAO Wallet treasury <code>{seller.owner}</code></dd>
        <dt>Processing fee</dt><dd>{formatUsdc(seller.processing)} USDC</dd>
        {seller.mode === 'privatepay' && <><dt>PDAO Wallet PrivatePAY fee</dt><dd>{formatUsdc(seller.privatePayFee)} USDC · received by PDAO Wallet treasury <code>{seller.owner}</code></dd></>}
        <dt>Merchant / service provider payout address</dt><dd><code>{seller.payout}</code></dd>
        <dt>Payment collection address (x402 payTo)</dt><dd><code>{seller.owner}</code></dd>
        <dt>Total charged</dt><dd>{formatUsdc(seller.total)} USDC</dd>
        <dt>Network fees</dt><dd>{seller.mode === 'privatepay' ? 'Zero-fee rollup transfer. Shield funding has separate network fees.' : 'Network fee and account rent are reviewed separately in SOL.'}</dd></dl>
      {!jobId && <><label>Payment method<select value={seller.mode} disabled={busy} onChange={event => {
        const base = seller.url.split('?')[0]
        inspect(event.target.value === 'privatepay' ? `${base}?payment_mode=privatepay` : base)
      }}><option value="direct">Direct USDC</option><option value="privatepay">Job-specific PrivatePAY</option></select></label>
        <label>Service input (JSON)<textarea value={input} onChange={e => setInput(e.target.value)} disabled={busy} /></label>
        {seller.inputFields.length > 0 && <p>Published fields: {seller.inputFields.join(', ')}</p>}
        <button type="button" className="button-secondary" disabled={busy || !payer || !scope} onClick={sellerCheckout}>Create or recover original seller quote</button></>}
      {jobId && <p role="status">{seller.mode === 'privatepay' ? 'Open this seller service in Agent exchange, choose Job-specific PrivatePAY and restore the original input to review' : 'Open Agent exchange → Saved Exchange jobs and select'} <code>{jobId}</code>.</p>}
      {onOpenExchange && <button type="button" className="text-action" onClick={onOpenExchange}>Open Agent exchange</button>}
    </>}
    {(merchant || seller) && !payer && <p>Select a Solana payer to open a checkout.</p>}
    {busy && <p role="status">Checking the original request…</p>}{error && <p role="alert" className="form-error">{error}</p>}
  </section>
}
