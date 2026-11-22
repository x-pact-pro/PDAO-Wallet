import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowRight, ArrowUpRight, LockKeyhole, ShieldCheck } from 'lucide-react'
import { signWithExternalSolanaWallet } from './lib/externalWallets'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import { PRIVATEPAY_ORIGIN, PRIVATEPAY_RESOURCE, canonical, formatUsdc, usdcUnits } from './lib/privatepay'
import { PRIVATEPAY_STATUS_ENDPOINT, createPrivatePayClient, createPrivatePayStatusReader, signExternalPrivatePayStatus, type PrivatePayStatusSigner } from './lib/privatepayClient'
import { createPrivatePaySession } from './lib/privatepaySession'
import type { PaymentState } from './lib/privatepaySession'

type Props = {
  amount: string
  setAmount: (amount: string) => void
  onToast: (message: string) => void
  onNavigate: (section: 'wallet') => void
  connectedWallets: ConnectedExternalWallet[]
  statusEndpoint?: string
}
const emptyState: PaymentState = { stage: 'idle', busy: false, error: '' }
const emptySnapshot = () => emptyState
const noSubscribe = () => () => {}
type Session = ReturnType<typeof createPrivatePaySession>

export default function Payments({ amount, setAmount, onToast, onNavigate, connectedWallets, statusEndpoint = PRIVATEPAY_STATUS_ENDPOINT }: Props) {
  const { user, isAuthenticated, isLoading } = useAuth0()
  const [resource, setResource] = useState(PRIVATEPAY_RESOURCE)
  const [providerId, setProviderId] = useState('privatedao-agent-exchange')
  const [recipient, setRecipient] = useState('')
  const [merchant, setMerchant] = useState('')
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [payerId, setPayerId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localError, setLocalError] = useState('')
  const [railState, setRailState] = useState<'loading' | 'live' | 'unavailable'>('loading')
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
  const accept = state.review?.challenge.accepts[0]
  const unresolved = attempt?.submitted && !['paid', 'failed', 'expired'].includes(state.stage)

  useEffect(() => {
    let active = true
    void import('./lib/walletVault').then(module => module.listWallets()).then(records => {
      if (active) setWallets(records)
    }).catch(() => { if (active) setLocalError('Local wallet storage could not be read.') })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!payerId) {
      const first = connectedWallets.find(wallet => wallet.chain === 'solana')
      if (wallets[0]) setPayerId(`local:${wallets[0].id}`)
      else if (first) setPayerId(`external:${first.id}`)
    }
  }, [payerId, wallets, connectedWallets])
  useEffect(() => {
    setPassphrase('')
    setLocalError('')
    setMerchant('')
    setHolder(undefined)
    if (!ownerKey) return
    const abort = new AbortController()
    let next: Session
    try {
      const client = createPrivatePayClient(fetch, createPrivatePayStatusReader(statusEndpoint, async (proof, signal) => {
        const sign = statusApproval.current
        statusApproval.current = undefined
        if (!sign || currentOwner.current !== ownerKey) throw new Error('Choose Sign to check payment status for this purchase.')
        return sign(proof, signal)
      }))
      next = createPrivatePaySession({
        owner: JSON.parse(ownerKey), client,
        storage: {
          getItem: key => sessionStorage.getItem(key),
          setItem: (key, value) => sessionStorage.setItem(key, value),
          removeItem: key => sessionStorage.removeItem(key),
        },
        isCurrent: () => currentOwner.current === ownerKey,
      })
      setHolder({ key: ownerKey, session: next })
      void client.route(abort.signal).then(value => {
        if (!abort.signal.aborted && currentOwner.current === ownerKey) setMerchant(value)
      }).catch(() => { if (!abort.signal.aborted) setMerchant('') })
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'PrivatePAY could not be initialized.')
      return
    }
    return () => { abort.abort(); next.dispose() }
  }, [ownerKey, statusEndpoint])
  useEffect(() => {
    const abort = new AbortController()
    void fetch(`${PRIVATEPAY_ORIGIN}/api/privatepay/status`, {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: abort.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('Provider unavailable')
      const value = await response.json() as { operational?: boolean; enabled?: boolean }
      if (!abort.signal.aborted) setRailState(value.operational === true && value.enabled === true ? 'live' : 'unavailable')
    }).catch(() => { if (!abort.signal.aborted) setRailState('unavailable') })
    return () => abort.abort()
  }, [])

  const requestQuote = async () => {
    setLocalError('')
    try {
      await session?.requestQuote(terms ?? { resource, providerId, recipient, amount: usdcUnits(amount) })
    } catch (error) { setLocalError(error instanceof Error ? error.message : 'Invalid payment terms.') }
  }
  const signAndVerify = async () => {
    const signingOwner = ownerKey
    await session?.signAndVerify(async prepared => {
      if (currentOwner.current !== signingOwner) throw new Error('The paying account changed.')
      if (localPayer) {
        const vault = await import('./lib/walletVault')
        if (currentOwner.current !== signingOwner) throw new Error('The paying account changed.')
        return vault.signPreparedSolanaTransaction(localPayer, passphrase, prepared, localPayer.solanaAddress)
      }
      if (!externalPayer || !externalPayer.account.chains.includes('solana:mainnet')
        || externalPayer.account.address !== externalPayer.address) {
        throw new Error('Connect the selected Solana account on Mainnet before signing.')
      }
      return signWithExternalSolanaWallet(externalPayer, prepared)
    })
    if (currentOwner.current === signingOwner) setPassphrase('')
  }
  const reset = () => {
    try { session?.reset(); setPassphrase(''); setLocalError('') }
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
    try { await navigator.clipboard.writeText(terms?.recipient ?? recipient); onToast('Payment recipient copied.') }
    catch { onToast('Clipboard access is unavailable.') }
  }
  return <div className="payments-layout">
    <section className="payment-intro">
      <span className="payment-eyebrow"><LockKeyhole size={15} /> PRIVATEPAY</span>
      <h2>Private payments</h2>
      <p>PrivatePAY is the payment service. It uses x402, an HTTP protocol for payment requests. Review the exact USDC amount and merchant before signing and confirming settlement.</p>
      <div className="payment-rail"><span className="rail-status"><i /> SOLANA MAINNET</span><div><b>{railState === 'live' ? 'PrivatePAY rail ready' : railState === 'loading' ? 'Checking PrivatePAY rail…' : 'PrivatePAY status unavailable'}</b><small>MagicBlock private settlement · provider status</small></div><ShieldCheck size={19} /></div>
      <div className="payment-disclosure"><ShieldCheck size={17} /><span>Your recovery phrase stays in the local vault. Wallet approval signs this payment; only your separate confirmation requests settlement.</span></div>
      <div className="payment-disclosure"><LockKeyhole size={16} /><span>The facilitator can see payment details. Private settlement is on the ephemeral rollup; deposits and withdrawals have a separate public-chain boundary.</span></div>
    </section>
    <section className="payment-form card-surface">
      <div className="payment-form-head"><span className="small-label">PRIVATEPAY CHECKOUT</span><span className="form-lock"><LockKeyhole size={14} /> {railState === 'live' ? 'CONNECTED' : 'PROVIDER STATUS'}</span></div>
      <label>Paying wallet<select value={payerId} disabled={state.busy} onChange={event => setPayerId(event.target.value)}>
        <option value="">Select a Solana wallet</option>
        {wallets.map(wallet => <option key={wallet.id} value={`local:${wallet.id}`}>PrivateDAO · {wallet.solanaAddress.slice(0, 8)}…{wallet.solanaAddress.slice(-6)}</option>)}
        {connectedWallets.filter(wallet => wallet.chain === 'solana').map(wallet => <option key={wallet.id} value={`external:${wallet.id}`}>{wallet.name} · {wallet.address.slice(0, 8)}…{wallet.address.slice(-6)}</option>)}
      </select>{payer && <small className="payer-address">{payer}</small>}</label>
      {!payer && <div className="wallet-needed"><span>Connect or select a Solana wallet to pay.</span><button className="text-action" onClick={() => onNavigate('wallet')}>Open wallets <ArrowUpRight size={14} /></button></div>}
      <label>Service resource<input value={terms?.resource ?? resource} disabled={Boolean(attempt) || state.busy} onChange={event => setResource(event.target.value)} /></label>
      <label>Provider ID<input value={terms?.providerId ?? providerId} disabled={Boolean(attempt) || state.busy} onChange={event => setProviderId(event.target.value)} /></label>
      <label>Expected merchant / recipient<input value={terms?.recipient ?? recipient} disabled={Boolean(attempt) || state.busy} onChange={event => setRecipient(event.target.value)} placeholder="Solana recipient address" /></label>
      {merchant && !attempt && <div className="quote-reference"><span>Service merchant</span><code>{merchant}</code><button className="text-action" onClick={() => setRecipient(merchant)}>Use this recipient</button></div>}
      <label>Requested amount (USDC)<div className="amount-field"><input inputMode="decimal" value={terms ? formatUsdc(terms.amount) : amount} disabled={Boolean(attempt) || state.busy} onChange={event => setAmount(event.target.value)} /><span>USDC</span></div></label>
      {['idle', 'challenge'].includes(state.stage) && <button className="button-primary payment-quote" onClick={() => void requestQuote()} disabled={state.busy || !session}>{state.busy ? 'Requesting…' : <><ArrowRight size={16} /> {attempt ? 'Resume same payment quote' : 'Request exact quote'}</>}</button>}
      {(localError || state.error) && <div className="form-error" role="alert">{localError || state.error}</div>}
      {attempt && <div className="quote-result" aria-live="polite">
        <div className="quote-result-heading">Exact payment review <span>{state.stage.replaceAll('_', ' ')}</span></div>
        <div className="quote-value">{formatUsdc(attempt.intent.amount)} USDC</div>
        <p data-privatepay-fee-disclosure>Signing authorizes only the displayed USDC transfer to this recipient. Extra transfers and token spending approvals are rejected.</p>
        <section className="quote-detail-grid" aria-label="Fee disclosure">
          <div><small>COMMERCIAL FEE</small><b>Not itemized in this quote</b></div>
          <div><small>NETWORK FEE</small><b>Review the separate network fee estimate in your wallet when available</b></div>
        </section>
        <section className="quote-detail-grid">
          <div><small>NETWORK</small><b>Solana Mainnet</b></div><div><small>SETTLEMENT</small><b>Private ephemeral rollup</b></div>
          <div className="quote-recipient"><small>RECIPIENT</small><code>{attempt.intent.recipient}</code><button className="quote-copy" onClick={() => void copyRecipient()}>Copy</button></div>
          <div><small>REVIEW EXPIRES</small><b>{attempt.reviewExpiresAt ? new Date(attempt.reviewExpiresAt).toLocaleString() : 'Awaiting challenge'}</b></div>
        </section>
        {attempt.requestId && <div className="quote-reference"><span>Request</span><code>{attempt.requestId}</code></div>}
        {attempt.paymentId && <div className="quote-reference"><span>Payment</span><code>{attempt.paymentId}</code></div>}
        {accept && <section className="quote-detail-grid"><div><small>TRANSACTION</small><b>Legacy · buyer signer only</b></div><div><small>BLOCKHASH VALID THROUGH</small><b>{accept.extra.lastValidBlockHeight}</b></div></section>}
        {localPayer && (state.stage === 'review' || attempt.paymentId) && <label className="payment-passphrase">Unlock local wallet<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} autoComplete="current-password" /></label>}
        {state.stage === 'review' && <section className="payment-step">
          {!localPayer && <div className="payment-wallet-approval"><ShieldCheck size={17} /><span>{externalPayer?.name} will ask you to review and approve this payment.</span></div>}
          <p>The transfer amount, mint-derived accounts, recipient, payer and payment memo are checked before wallet approval.</p>
          <button className="button-primary payment-step-button" onClick={() => void signAndVerify()} disabled={state.busy || railState !== 'live' || Boolean(localPayer && !passphrase)}>{state.busy ? 'Signing and verifying…' : 'Sign & verify payment'}</button>
        </section>}
        {state.stage === 'verification_pending' && <section className="payment-step"><p>Verification is not confirmed. No settlement has been requested.</p><button className="button-secondary" disabled={state.busy} onClick={() => void signAndVerify()}>Retry verification of the same proof</button></section>}
        {state.stage === 'verified' && <section className="payment-step verified-step"><p>Facilitator verification passed. Confirm this exact payment to request settlement.</p><button className="button-primary" disabled={state.busy} onClick={() => void session?.submit()}>Confirm payment & settle</button></section>}
        {state.stage === 'pending' && <section className="payment-step settlement-step"><p>Settlement is unresolved. This attempt is retained across reloads. Checking status does not submit another payment.</p></section>}
        {state.stage === 'paid' && <section className="payment-step settlement-step"><b>Provider confirmed settlement</b><p>Confirmed on the private ephemeral rollup.</p><div className="quote-reference"><span>Private receipt reference</span><code>{state.reference}</code></div><small>This privacy-preserving reference is not a public-chain signature.</small></section>}
        {['failed', 'expired'].includes(state.stage) && <p>The authorized status read reports this payment as {state.stage}.</p>}
        {attempt.paymentId && <section className="payment-step">
          <p>Sign one read-only message with the original payer to check this purchase. Checking status never submits a payment.</p>
          <button className="button-secondary payment-step-button" disabled={state.busy || Boolean(localPayer && !passphrase)} onClick={() => void checkStatus()}>{state.busy ? 'Working…' : 'Sign to check payment status'}</button>
        </section>}
        {state.retryAt && <small>Provider retry time: {new Date(state.retryAt).toLocaleTimeString()}</small>}
        <button className="text-action payment-reset" disabled={state.busy || Boolean(unresolved)} onClick={reset}>Start a new payment</button>
      </div>}
    </section>
  </div>
}
