import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { Capacitor } from '@capacitor/core'
import { getWalletProviderId } from './lib/externalWallets'
import { formatUsdc, usdcUnits, type PaymentOwner } from './lib/privatepay'
import {
  createPrivatePayBalanceClient, originalFundingSignature, privatePayFundingUrl, signExternalBalanceChallenge,
  supportsBalanceRead, type BalanceWallet,
} from './lib/privatePayBalance'
import type { WalletRecord } from './lib/walletVault'

export type PrivatePayBalanceProps = { owner?: PaymentOwner; localPayer?: WalletRecord; externalPayer?: BalanceWallet }

const client = createPrivatePayBalanceClient()
const rawErrorText = (reason: unknown) => reason instanceof Error ? reason.message : 'Unknown balance error.'
function balanceErrorText(reason: unknown) {
  const message = rawErrorText(reason)
  if (/401|403|login|challenge|signature|unauthori[sz]ed|forbidden/i.test(message))
    return 'We couldn’t read this protected balance. Check that the selected wallet is the one that holds it, then try again. No payment was sent.'
  if (/timeout|network|fetch|502|503|unavailable/i.test(message))
    return 'The protected balance service did not respond. Check your connection and try again. No payment was sent.'
  return 'We couldn’t read this protected balance. Try again or contact support. No payment was sent.'
}

function openInNativeBrowser(event: MouseEvent<HTMLAnchorElement>, onError: () => void) {
  if (!Capacitor.isNativePlatform()) return
  event.preventDefault()
  const url = event.currentTarget.href
  void import('@capacitor/browser').then(({ Browser }) => Browser.open({ url })).catch(onError)
}

type FundingReview = { amount: string; signature: string }
function restoreFunding(key: string): FundingReview | undefined {
  try {
    const stored = sessionStorage.getItem(key)
    if (!stored) return
    const value = JSON.parse(stored)
    if (typeof value.amount === 'string' && typeof value.signature === 'string' &&
      (!value.amount || formatUsdc(usdcUnits(value.amount)) === value.amount) &&
      (!value.signature || originalFundingSignature(value.signature) === value.signature)) return { amount: value.amount, signature: value.signature }
  } catch { /* Tab storage can be unavailable. The original signature also works after a manual return. */ }
}

function Funding({ scope, local }: { scope: string; local: boolean }) {
  const storageKey = `pdao.privatepay.funding.v1:${scope}`
  const [review, setReview] = useState(() => restoreFunding(storageKey))
  const [amount, setAmount] = useState('')
  const [signature, setSignature] = useState(review?.signature ?? '')
  const [status, setStatus] = useState<Awaited<ReturnType<typeof client.fundingStatus>>>()
  const [error, setError] = useState('')
  const [errorDetails, setErrorDetails] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => active.current?.abort(), [])
  let reviewedAmount = ''
  try { reviewedAmount = formatUsdc(usdcUnits(amount)) } catch { /* The amount field explains the accepted format. */ }

  function remember(value?: FundingReview) {
    setReview(value)
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value))
      else sessionStorage.removeItem(storageKey)
    } catch { /* Keep the review in memory for this visit. */ }
  }

  async function checkOriginal() {
    if (active.current) return
    setError('')
    setErrorDetails('')
    setStatus(undefined)
    const request = new AbortController()
    active.current = request
    setBusy(true)
    try {
      const original = originalFundingSignature(review?.signature || signature)
      remember({ amount: review?.amount ?? '', signature: original })
      setSignature(original)
      const outcome = await client.fundingStatus(original, request.signal)
      if (!request.signal.aborted) setStatus(outcome)
    } catch (reason) {
      if (!request.signal.aborted) {
        setError('We couldn’t check that funding transaction. Confirm the transaction ID and try again.')
        setErrorDetails(rawErrorText(reason))
      }
    } finally {
      if (!request.signal.aborted) setBusy(false)
      active.current = null
    }
  }

  const clear = () => { remember(); setSignature(''); setStatus(undefined); setError(''); setErrorDetails(''); setAmount('') }
  return <details className="payment-step">
    <summary>{review ? `Finish checking protected USDC${review.amount ? ` · ${review.amount} USDC` : ''}` : 'Set up or add protected USDC'}</summary>
    {!review && <>
      <label>Amount (USDC)<input inputMode="decimal" value={amount} placeholder="0.00"
        onChange={event => setAmount(event.target.value)} /></label>
      {amount && !reviewedAmount && <p role="status">Enter 0.000001 to 1,000,000 USDC with up to six decimal places.</p>}
      {local && <p>This balance belongs to the selected wallet. Funding requires that same address in the browser wallet used for approval.</p>}
      <details className="payment-funding-help"><summary>How funding works</summary><p>Continue to the protected payment service, choose {reviewedAmount ? `${reviewedAmount} USDC` : 'an amount'}, and review the transaction in your wallet. Return here after approval to confirm the result.</p></details>
      {reviewedAmount && <a className="button-secondary" href={privatePayFundingUrl} target="_blank" rel="noopener noreferrer" onClick={event => {
        remember({ amount: reviewedAmount, signature: '' })
        setError('')
        setErrorDetails('')
        openInNativeBrowser(event, () => setError('The Exchange could not be opened. Return to setup if you did not submit a deposit.'))
      }}>Continue to funding</a>}
    </>}
    {review?.amount && <p>Amount to confirm: <strong>{review.amount} USDC</strong>.</p>}
    <p>Enter the transaction ID from your wallet activity. Check it before trying to fund again.</p>
    <label>Transaction ID<input value={signature} spellCheck={false} autoCapitalize="none" disabled={busy} readOnly={Boolean(review?.signature)}
      onChange={event => { setSignature(event.target.value); setStatus(undefined); setError('') }} /></label>
    <button type="button" className="button-secondary" disabled={busy || !signature.trim()} onClick={() => void checkOriginal()}>
      {busy ? 'Checking…' : 'Check transaction'}
    </button>
    {status && <p role="status">{{
      unseen: 'The Exchange has no chain status for this signature yet. Keep it and check again.',
      pending: 'This transaction is awaiting finality. Recheck the same signature.',
      failed: 'This transaction finalized with an error. Check your protected balance before deciding whether to fund again.',
      finalized: 'This transaction finalized on Solana Mainnet. Read the protected balance separately to verify the amount available.',
    }[status]}</p>}
    {error && <div role="alert" className="form-error privatepay-user-error"><p>{error}</p>{errorDetails && <details><summary>Technical details</summary><code>{errorDetails}</code></details>}</div>}
    {review?.signature && !busy && status !== 'finalized' && status !== 'failed' && <button type="button" className="text-action"
      onClick={() => { remember({ amount: review.amount, signature: '' }); setStatus(undefined); setError('') }}>Correct the entered signature</button>}
    {review && !busy && (!review.signature || status === 'finalized' || status === 'failed') &&
      <button type="button" className="text-action" onClick={clear}>{review.signature ? 'Close funding review' : 'I did not submit a deposit'}</button>}
  </details>
}

function BalancePanel({ owner, localPayer, externalPayer, scope }: PrivatePayBalanceProps & { scope: string }) {
  const [amount, setAmount] = useState<string>()
  const [error, setError] = useState('')
  const [errorDetails, setErrorDetails] = useState('')
  const [busy, setBusy] = useState(false)
  const [balanceOpen, setBalanceOpen] = useState(false)
  const active = useRef<AbortController | null>(null)
  const [passphrase, setPassphrase] = useState('')
  useLayoutEffect(() => () => active.current?.abort(), [])
  const canRead = Boolean(owner && (localPayer || (externalPayer && supportsBalanceRead(externalPayer))))

  async function read() {
    if (!owner || !canRead || active.current) return
    const request = new AbortController()
    active.current = request
    setBusy(true); setError(''); setErrorDetails('')
    const unlockPhrase = passphrase
    setPassphrase('')
    try {
      const challenge = await client.challenge(owner.payer, request.signal)
      const result = await client.read(owner.payer, challenge, async (message, signal) => {
        if (localPayer) {
          const { signPrivatePayBalanceChallenge } = await import('./lib/walletVault')
          return signPrivatePayBalanceChallenge(localPayer, unlockPhrase, message, signal)
        }
        if (!externalPayer) throw new Error('Select the original balance owner.')
        return signExternalBalanceChallenge(externalPayer, message, signal)
      }, request.signal)
      if (!request.signal.aborted) setAmount(result)
    } catch (reason) {
      if (!request.signal.aborted) {
        setError(balanceErrorText(reason))
        setErrorDetails(rawErrorText(reason))
      }
    } finally {
      if (!request.signal.aborted) setBusy(false)
      active.current = null
    }
  }

  return <details className="payment-step privatepay-balance-panel" aria-label="PrivatePAY protected USDC" open={balanceOpen}
    onToggle={event => setBalanceOpen(event.currentTarget.open)}>
    <summary><span>Protected balance</span><small>{amount !== undefined ? `${amount} USDC` : owner ? 'Check balance' : 'Choose a wallet'}</small></summary>
    {owner && <div className="quote-reference"><span>Selected wallet</span><code title={owner.payer}>{owner.payer.slice(0, 6)}…{owner.payer.slice(-4)}</code></div>}
    {!canRead && <p>{externalPayer ? 'Connect a wallet that supports secure read approvals.' : 'Choose a Solana wallet to view its protected balance.'}</p>}
    {canRead && <p>Your wallet will ask you to approve a read-only message. It cannot send or move funds.</p>}
    {localPayer && canRead && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
    <button type="button" className="button-secondary" disabled={!canRead || busy || Boolean(localPayer && !passphrase)} onClick={() => void read()}>
      {busy ? 'Reading balance…' : amount !== undefined ? 'Refresh balance' : 'Read balance'}
    </button>
    {amount !== undefined && <p role="status">Available protected balance: <strong>{amount} USDC</strong></p>}
    {error && <div role="alert" className="form-error privatepay-user-error"><p>{error}</p>{errorDetails && <details><summary>Technical details</summary><code>{errorDetails}</code></details>}</div>}
    {owner && (error || !canRead) && <details className="privatepay-balance-help">
      <summary>Need help with your balance?</summary>
      <p>If this wallet is available in your browser, connect the same address on MagicBlock One. Open <strong>Payment</strong>, select <strong>USDC</strong>, and read <strong>Shielded</strong> under <strong>You send</strong>.</p>
      <a className="button-secondary" href="https://one.magicblock.app/" target="_blank" rel="noopener noreferrer"
        onClick={event => openInNativeBrowser(event, () => setError('Open one.magicblock.app in the browser that has this wallet.'))}
      >View balance on MagicBlock One</a>
    </details>}
    <Funding scope={scope} local={Boolean(localPayer)} />
  </details>
}

export default function PrivatePayBalance({ owner, localPayer, externalPayer }: PrivatePayBalanceProps) {
  const local = localPayer && owner?.walletId === `local:${localPayer.id}` && owner.payer === localPayer.solanaAddress ? localPayer : undefined
  const external = externalPayer && owner?.walletId === `external:${externalPayer.id}` && owner.payer === externalPayer.address ? externalPayer : undefined
  const scope = JSON.stringify(owner ? [owner.accountScope, owner.walletId, owner.payer] : [])
  const signer = external ? `${getWalletProviderId(external.wallet)}:${supportsBalanceRead(external)}` : local?.id ?? ''
  return <BalancePanel key={`${scope}:${signer}`} scope={scope} owner={owner} localPayer={local} externalPayer={external} />
}
