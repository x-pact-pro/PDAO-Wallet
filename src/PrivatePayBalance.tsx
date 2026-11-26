import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { Capacitor } from '@capacitor/core'
import { getWalletProviderId } from './lib/externalWallets'
import { formatUsdc, usdcUnits, type PaymentOwner } from './lib/privatepay'
import {
  createPrivatePayBalanceClient, originalFundingSignature, privatePayFundingUrl, signExternalBalanceChallenge,
  supportsBalanceRead, type BalanceChallenge, type BalanceWallet,
} from './lib/privatePayBalance'
import type { WalletRecord } from './lib/walletVault'

export type PrivatePayBalanceProps = { owner?: PaymentOwner; localPayer?: WalletRecord; externalPayer?: BalanceWallet }

const client = createPrivatePayBalanceClient()
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : 'The read could not be completed.'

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

function Funding({ scope, payer, local }: { scope: string; payer?: string; local: boolean }) {
  const storageKey = `pdao.privatepay.funding.v1:${scope}`
  const [review, setReview] = useState(() => restoreFunding(storageKey))
  const [amount, setAmount] = useState('')
  const [signature, setSignature] = useState(review?.signature ?? '')
  const [status, setStatus] = useState<Awaited<ReturnType<typeof client.fundingStatus>>>()
  const [error, setError] = useState('')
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
      if (!request.signal.aborted) setError(errorText(reason))
    } finally {
      if (!request.signal.aborted) setBusy(false)
      active.current = null
    }
  }

  const clear = () => { remember(); setSignature(''); setStatus(undefined); setError(''); setAmount('') }
  return <details className="payment-step" open={review ? true : undefined}>
    <summary>Set up or add shielded USDC</summary>
    {!review && <>
      <label>Amount to shield (USDC)<input inputMode="decimal" value={amount} placeholder="0.00"
        onChange={event => setAmount(event.target.value)} /></label>
      {amount && !reviewedAmount && <p role="status">Enter 0.000001 to 1,000,000 USDC with up to six decimal places.</p>}
      {local && <p>You can read this local wallet’s protected balance here. To fund it through the Exchange, a browser wallet must already control this same address. Keep your recovery phrase in your local wallet.</p>}
      <p>Use a browser wallet that offers transaction review and submission on the Exchange, such as the Phantom or Solflare browser wallet.</p>
      <p>On the Exchange, enter {reviewedAmount ? `${reviewedAmount} USDC` : 'your chosen amount'} in the amount field. Choose <strong>Set up private USDC</strong>, select {payer ? 'the same wallet shown above' : 'the wallet to fund'}, then review the amount and network fee in that wallet.</p>
      {reviewedAmount && <a className="button-secondary" href={privatePayFundingUrl} target="_blank" rel="noopener noreferrer" onClick={event => {
        remember({ amount: reviewedAmount, signature: '' })
        setError('')
        openInNativeBrowser(event, () => setError('The Exchange could not be opened. Return to setup if you did not submit a deposit.'))
      }}>Open Exchange funding</a>}
    </>}
    {review?.amount && <p>Funding amount to check on the Exchange: <strong>{review.amount} USDC</strong>.</p>}
    <p>Return here with the original funding signature from the Exchange or your wallet history. If a deposit times out, check that signature before funding again.</p>
    <label>Original funding signature<input value={signature} spellCheck={false} autoCapitalize="none" disabled={busy} readOnly={Boolean(review?.signature)}
      onChange={event => { setSignature(event.target.value); setStatus(undefined); setError('') }} /></label>
    <button type="button" className="button-secondary" disabled={busy || !signature.trim()} onClick={() => void checkOriginal()}>
      {busy ? 'Checking signature…' : 'Check original funding transaction'}
    </button>
    {status && <p role="status">{{
      unseen: 'The Exchange has no chain status for this signature yet. Keep it and check again.',
      pending: 'This transaction is awaiting finality. Recheck the same signature.',
      failed: 'This transaction finalized with an error. Check your protected balance before deciding whether to fund again.',
      finalized: 'This transaction finalized on Solana Mainnet. Read the protected balance separately to verify the amount available.',
    }[status]}</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {review?.signature && !busy && status !== 'finalized' && status !== 'failed' && <button type="button" className="text-action"
      onClick={() => { remember({ amount: review.amount, signature: '' }); setStatus(undefined); setError('') }}>Correct the entered signature</button>}
    {review && !busy && (!review.signature || status === 'finalized' || status === 'failed') &&
      <button type="button" className="text-action" onClick={clear}>{review.signature ? 'Close funding review' : 'I did not submit a deposit'}</button>}
  </details>
}

function BalancePanel({ owner, localPayer, externalPayer, scope }: PrivatePayBalanceProps & { scope: string }) {
  const [proof, setProof] = useState<BalanceChallenge>()
  const [amount, setAmount] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  const password = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => () => active.current?.abort(), [])
  const canRead = Boolean(owner && (localPayer || (externalPayer && supportsBalanceRead(externalPayer))))

  async function read(approval?: BalanceChallenge) {
    if (!owner || !canRead || active.current) return
    const request = new AbortController()
    active.current = request
    setBusy(true); setError(''); setProof(undefined); setAmount(undefined)
    const passphrase = password.current?.value ?? ''
    if (password.current) password.current.value = ''
    try {
      if (approval) {
        const result = await client.read(owner.payer, approval, async (challenge, signal) => {
          if (localPayer) {
            const { signPrivatePayBalanceChallenge } = await import('./lib/walletVault')
            return signPrivatePayBalanceChallenge(localPayer, passphrase, challenge, signal)
          }
          if (!externalPayer) throw new Error('Select the original balance owner.')
          return signExternalBalanceChallenge(externalPayer, challenge, signal)
        }, request.signal)
        if (!request.signal.aborted) setAmount(result)
      } else {
        const challenge = await client.challenge(owner.payer, request.signal)
        if (!request.signal.aborted) setProof(challenge)
      }
    } catch (reason) {
      if (!request.signal.aborted) setError(errorText(reason))
    } finally {
      if (!request.signal.aborted) setBusy(false)
      active.current = null
    }
  }

  return <section className="payment-step" aria-label="PrivatePAY protected USDC">
    <h3>Protected USDC balance</h3>
    {owner && <div className="quote-reference"><span>Solana Mainnet wallet</span><code>{owner.payer}</code></div>}
    {!canRead && <p>{externalPayer ? 'Use a Mainnet wallet that supports signing messages to read this balance.' : 'Select a local or connected Solana payer to read its shielded USDC.'}</p>}
    {canRead && <p>Review and sign the MagicBlock login message to let the Exchange read this wallet’s shielded USDC.</p>}
    {!proof && <button type="button" className="button-secondary" disabled={!canRead || busy} onClick={() => void read()}>
      {busy ? 'Reading…' : 'Request protected balance challenge'}
    </button>}
    {proof && <>
      <p>Message to sign</p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{proof.message}</pre>
      {localPayer && <label>Unlock local wallet for balance read<input type="password" autoComplete="off" ref={password} /></label>}
      <button type="button" className="button-secondary" onClick={() => void read(proof)}>Sign message and read balance</button>
      <button type="button" className="text-action" onClick={() => setProof(undefined)}>Cancel balance read</button>
    </>}
    {amount !== undefined && <p role="status">Authenticated protected balance: <strong>{amount} USDC</strong></p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {owner && (error || !canRead) && <>
      <p>If this wallet is available in your browser, connect the same address on MagicBlock One. Open <strong>Payment</strong>, select <strong>USDC</strong>, and read <strong>Shielded</strong> under <strong>You send</strong>.</p>
      <a className="button-secondary" href="https://one.magicblock.app/" target="_blank" rel="noopener noreferrer"
        onClick={event => openInNativeBrowser(event, () => setError('Open one.magicblock.app in the browser that has this wallet.'))}
      >View balance on MagicBlock One</a>
    </>}
    <Funding scope={scope} payer={owner?.payer} local={Boolean(localPayer)} />
  </section>
}

export default function PrivatePayBalance({ owner, localPayer, externalPayer }: PrivatePayBalanceProps) {
  const local = localPayer && owner?.walletId === `local:${localPayer.id}` && owner.payer === localPayer.solanaAddress ? localPayer : undefined
  const external = externalPayer && owner?.walletId === `external:${externalPayer.id}` && owner.payer === externalPayer.address ? externalPayer : undefined
  const scope = JSON.stringify(owner ? [owner.accountScope, owner.walletId, owner.payer] : [])
  const signer = external ? `${getWalletProviderId(external.wallet)}:${supportsBalanceRead(external)}` : local?.id ?? ''
  return <BalancePanel key={`${scope}:${signer}`} scope={scope} owner={owner} localPayer={local} externalPayer={external} />
}
