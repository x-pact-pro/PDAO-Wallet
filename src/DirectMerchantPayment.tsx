import { useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowRight, ArrowUpRight, ExternalLink } from 'lucide-react'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import { checkNativeWallet, createAlchemyFirstNativeRpc, nativePendingKey, supportsNativeSend } from './lib/nativeSend'
import type { WalletRecord } from './lib/walletVault'
import DirectEvmMerchantPayment from './DirectEvmMerchantPayment'
import { directEvmTokenPaymentBlocksNewTransactions } from './lib/directEvmPaymentFlow'
import { PDAO_SOLANA_DIRECT_PAYMENT_TREASURY } from './lib/directSolanaPayment'
import { DirectSolanaWalletApprovalError, isDirectSolanaWalletApprovalRejection } from './lib/directSolanaPaymentErrors'
import {
  DIRECT_SOLANA_ASSETS, clearDirectSolanaPending, directSolanaPaymentPendingKey,
  formatDirectSolanaAmount, observeDirectSolanaPayment, parseDirectSolanaAmount,
  persistDirectSolanaObservation, prepareDirectSolanaPayment, readDirectSolanaPending,
  retryDirectSolanaPayment, submitDirectSolanaPayment, walletTransactionSubmitLockKey,
  type DirectSolanaAssetKey, type DirectSolanaObservation, type DirectSolanaPaymentReview,
  type DirectSolanaPending,
} from './lib/directSolanaPaymentFlow'
import { directSolanaPaymentMessage } from './lib/directSolanaPaymentMessage'

type Payer = { id: string; label: string; address: string; local?: WalletRecord; external?: Extract<ConnectedExternalWallet, { chain: 'solana' }> }
const short = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`
const base64Bytes = (value: string) => Uint8Array.from(atob(value), character => character.charCodeAt(0))
const formatUnits = (units: bigint, decimals: number) => {
  const digits = units.toString().padStart(decimals + 1, '0')
  const whole = decimals ? digits.slice(0, -decimals) : digits
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, '') : ''
  return fraction ? `${whole}.${fraction}` : whole
}
export default function DirectMerchantPayment({ wallets, connectedWallets, onOpenWallets }: {
  wallets: WalletRecord[]
  connectedWallets: ConnectedExternalWallet[]
  onOpenWallets: () => void
}) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const payers = useMemo<Payer[]>(() => [
    ...wallets.filter(wallet => wallet.solanaAddress).map(wallet => ({
      id: `local:${wallet.id}`, label: `PDAO Wallet · ${short(wallet.solanaAddress)}`, address: wallet.solanaAddress, local: wallet,
    })),
    ...connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> => wallet.chain === 'solana' && supportsNativeSend(wallet))
      .map(wallet => ({ id: `external:${wallet.id}`, label: `${wallet.name} · ${short(wallet.address)}`, address: wallet.address, external: wallet })),
  ], [wallets, connectedWallets])
  const [payerId, setPayerId] = useState('')
  const [asset, setAsset] = useState<DirectSolanaAssetKey>('SOL')
  const [merchant, setMerchant] = useState('')
  const [amount, setAmount] = useState('')
  const [review, setReview] = useState<DirectSolanaPaymentReview | null>(null)
  const [observation, setObservation] = useState<DirectSolanaObservation | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [copied, setCopied] = useState(false)
  const [expiredPaymentChecked, setExpiredPaymentChecked] = useState(false)
  const [rail, setRail] = useState<'solana' | 'evm'>('solana')
  const operation = useRef(false)
  const payer = payers.find(row => row.id === payerId) ?? (payers.length === 1 ? payers[0] : undefined)
  const pending = observation?.pending
  const currentReview = review && review.input.payer === payer?.address && review.input.merchant === merchant.trim() &&
    review.input.amount === amount.trim() && review.input.asset === asset ? review : null

  useEffect(() => { if (!payerId && payers[0]) setPayerId(payers[0].id) }, [payerId, payers])
  useEffect(() => {
    if (!payer?.local) {
      setLocalWalletUnlocked(false)
      return
    }
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(payer.local!.id))
    })
    const sessionChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ walletId?: string; unlocked?: boolean }>).detail
      if (detail?.walletId === payer.local!.id && typeof detail.unlocked === 'boolean') setLocalWalletUnlocked(detail.unlocked)
    }
    refresh()
    const timer = window.setInterval(refresh, 15_000)
    window.addEventListener('pdao-wallet-session-state', sessionChanged)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('pdao-wallet-session-state', sessionChanged)
    }
  }, [payer?.local?.id])
  useEffect(() => {
    const sync = () => {
      try {
        const saved = readDirectSolanaPending(window.localStorage)
        setObservation(previous => saved
          ? previous?.pending.id === saved.id && previous.pending.acknowledged === saved.acknowledged ? previous : { pending: saved, status: 'pending' }
          : null)
      } catch (reason) { setError(reason instanceof Error ? reason.message : 'Saved payment recovery could not be read.') }
    }
    const storageChanged = (event: StorageEvent) => { if (event.key === directSolanaPaymentPendingKey || event.key === null) sync() }
    sync()
    window.addEventListener('storage', storageChanged)
    window.addEventListener(directSolanaPaymentPendingKey, sync)
    return () => { window.removeEventListener('storage', storageChanged); window.removeEventListener(directSolanaPaymentPendingKey, sync) }
  }, [])

  async function run(task: () => Promise<void>) {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { await task() }
    catch (reason) {
      if (reason instanceof Error && (reason.message.includes('Unlock this wallet once') || reason.message.includes('passphrase did not unlock'))) setLocalWalletUnlocked(false)
      try {
        const saved = readDirectSolanaPending(window.localStorage)
        if (saved) {
          setObservation(previous => previous?.pending.id === saved.id ? previous : { pending: saved, status: 'pending' })
          setError('A signed payment is saved and being checked. Do not submit it again until its status is resolved.')
          return
        }
      } catch {
        setError('The saved payment status could not be checked. Do not submit another payment yet.')
        return
      }
      setError(directSolanaPaymentMessage(reason))
    }
    finally { operation.current = false; setBusy(false) }
  }

  function invalidate() { setReview(null); setPassphrase(''); setError('') }

  async function assertCurrent(selected: Payer, expected: { merchant: string; amount: string; asset: DirectSolanaAssetKey }) {
    const current = payers.find(row => row.id === selected.id)
    if (!current || current.address !== selected.address || merchant.trim() !== expected.merchant ||
        amount.trim() !== expected.amount || asset !== expected.asset) throw new Error('Payment details or wallet changed. Review the payment again.')
    await checkNativeWallet(selected.external, selected.address)
    if (selected.local) {
      const record = (await (await import('./lib/walletVault')).listWallets()).find(row => row.id === selected.local!.id)
      if (!record || record.ciphertext !== selected.local.ciphertext || record.salt !== selected.local.salt || record.iv !== selected.local.iv ||
          record.solanaAddress !== selected.address || record.format !== selected.local.format) throw new Error('The local wallet changed. Select it and review the payment again.')
    }
  }

  function prepare() {
    if (!payer) { setError('Choose a Solana wallet first.'); return }
    void run(async () => {
      setReview(null)
      if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before starting another transaction.')
      if (readDirectSolanaPending(window.localStorage)) throw new Error('Check the previous direct payment before starting another.')
      if (window.localStorage.getItem(nativePendingKey)) throw new Error('Check the pending wallet transfer before starting a payment.')
      const input = { payer: payer.address, merchant: merchant.trim(), amount: amount.trim(), asset }
      parseDirectSolanaAmount(input.amount, input.asset)
      await checkNativeWallet(payer.external, payer.address)
      const next = await prepareDirectSolanaPayment(rpc, input)
      await assertCurrent(payer, input)
      setReview(next)
    })
  }

  async function refresh(record: DirectSolanaPending) {
    const result = await observeDirectSolanaPayment(rpc, record)
    const persisted = await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, lock =>
      lock && persistDirectSolanaObservation(window.localStorage, result))
    if (persisted === null) throw new Error('A wallet transaction is being submitted. Check again shortly.')
    if (!persisted) return
    setObservation({ ...result, pending: readDirectSolanaPending(window.localStorage) ?? result.pending })
  }

  useEffect(() => {
    if (busy || !pending || observation?.status !== 'pending') return
    const timer = window.setTimeout(() => {
      if (!operation.current) void run(async () => { await refresh(pending) }).catch(() => {})
    }, 5_000)
    return () => window.clearTimeout(timer)
  }, [busy, pending, observation, rpc])

  function submit() {
    if (!currentReview || !payer) return
    const savedReview = currentReview, savedPayer = payer
    const signingPassphrase = passphrase
    void run(async () => {
      if (!navigator.locks) throw new Error('This browser cannot safely lock wallet transactions. Use the regular wallet send screen.')
      await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another wallet transaction is starting. Check its status and try again.')
        if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before starting another transaction.')
        if (window.localStorage.getItem(nativePendingKey)) throw new Error('Check the pending wallet transfer before starting a payment.')
        const directPending = readDirectSolanaPending(window.localStorage)
        if (directPending) throw new Error('Check the previous direct payment before starting another.')
        await submitDirectSolanaPayment({
          rpc, review: savedReview, storage: window.localStorage,
          assertCurrent: () => assertCurrent(savedPayer, { merchant: savedReview.input.merchant, amount: savedReview.input.amount, asset: savedReview.input.asset }),
          sign: async prepared => {
            let encoded: string
            if (savedPayer.external) {
              try { encoded = await signWithExternalSolanaWallet(savedPayer.external, prepared) }
              catch (reason) {
                if (isDirectSolanaWalletApprovalRejection(reason)) {
                  throw new DirectSolanaWalletApprovalError()
                }
                throw reason
              }
            } else {
              // Keep local vault, lock, and passphrase errors intact for recovery guidance.
              encoded = await (await import('./lib/walletVault')).signPreparedSolanaTransaction(savedPayer.local!, signingPassphrase || undefined, prepared, savedPayer.address)
            }
            return base64Bytes(encoded)
          },
          onPending: record => {
            setObservation({ pending: record, status: 'pending' })
            window.dispatchEvent(new Event(directSolanaPaymentPendingKey))
          },
        })
        setReview(null)
        setPassphrase('')
        setLocalWalletUnlocked(Boolean(savedPayer.local))
      })
    })
  }

  async function clearCompleted() {
    if (!pending || !(['confirmed', 'failed'].includes(observation?.status ?? '') ||
        (observation?.status === 'expired-unverified' && expiredPaymentChecked))) return
    await navigator.locks.request(walletTransactionSubmitLockKey, () => clearDirectSolanaPending(window.localStorage, pending.id))
    window.dispatchEvent(new Event(directSolanaPaymentPendingKey))
    setObservation(null)
    setReview(null)
    setMerchant('')
    setAmount('')
    setExpiredPaymentChecked(false)
  }

  async function retrySavedPayment(record: DirectSolanaPending) {
    if (!navigator.locks) throw new Error('This browser cannot safely lock wallet transactions. Use the regular wallet send screen.')
    await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Another wallet transaction is starting. Check its status and try again.')
      if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage) || window.localStorage.getItem(nativePendingKey)) {
        throw new Error('Resolve the other pending wallet transaction before resending this payment.')
      }
      const saved = readDirectSolanaPending(window.localStorage)
      if (!saved || saved.id !== record.id) throw new Error('The saved payment changed. Check its status before taking another action.')
      const result = await retryDirectSolanaPayment({ rpc, storage: window.localStorage, pendingInput: saved, onPending: updated => {
        setObservation({ pending: updated, status: 'pending' })
        window.dispatchEvent(new Event(directSolanaPaymentPendingKey))
      } })
      setObservation(result)
    })
  }

  const reviewQuote = currentReview
  return <div className="direct-payment-stack">
    <div className="direct-payment-rail" role="group" aria-label="Payment network">
      <button type="button" aria-pressed={rail === 'solana'} className={rail === 'solana' ? 'active' : ''} onClick={() => setRail('solana')}>Solana</button>
      <button type="button" aria-pressed={rail === 'evm'} className={rail === 'evm' ? 'active' : ''} onClick={() => setRail('evm')}>EVM networks</button>
    </div>
    {rail === 'evm' ? <DirectEvmMerchantPayment wallets={wallets} connectedWallets={connectedWallets} onOpenWallets={onOpenWallets} /> : <section className="direct-merchant-payment payment-step" aria-label="Direct merchant payment">
    <div className="direct-payment-heading"><div><span className="small-label">SOLANA MAINNET</span><h3>Pay a public address</h3></div></div>
    <p>Pay a merchant address with SOL, official USDC, USDT, or PDAO. The 10% PDAO fee is shown before signing. This public payment is separate from PrivatePAY checkout.</p>
    {!pending && <>
      {payers.length === 0 ? <div className="wallet-needed"><span>Create or connect a Solana wallet to pay a merchant.</span><button type="button" className="text-action" onClick={onOpenWallets}>Open wallets</button></div> : <label className="direct-payment-field">Pay from<select value={payer?.id ?? ''} disabled={busy} onChange={event => { setPayerId(event.target.value); invalidate() }}>
        {payers.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select></label>}
      <label className="direct-payment-field">Asset<select value={asset} disabled={busy || Boolean(review)} onChange={event => { setAsset(event.target.value as DirectSolanaAssetKey); setAmount(''); invalidate() }}>
        {Object.entries(DIRECT_SOLANA_ASSETS).map(([symbol, token]) => <option key={symbol} value={symbol}>{token.name} · {symbol}</option>)}
      </select></label>
      <label className="direct-payment-field">Merchant address<input autoComplete="off" spellCheck={false} maxLength={44} value={merchant} disabled={busy || Boolean(review)} onChange={event => { setMerchant(event.target.value); invalidate() }} placeholder="Paste the merchant’s Solana address" /></label>
      <label className="direct-payment-field">Amount ({asset})<input inputMode="decimal" maxLength={100} value={amount} disabled={busy || Boolean(review)} onChange={event => { setAmount(event.target.value); invalidate() }} placeholder="0.00" /></label>
      {reviewQuote ? <div className="direct-payment-review" aria-live="polite">
        <b>Review payment</b>
        <span>Network <strong>Solana Mainnet</strong></span>
        <span>{reviewQuote.transfer.payer === reviewQuote.transfer.merchant ? 'Payment amount · returns to your wallet' : 'Merchant receives'} <strong>{formatDirectSolanaAmount(reviewQuote.transfer.principal, asset)} {asset}</strong></span>
        {reviewQuote.transfer.payer === reviewQuote.transfer.merchant && <p role="status">The recipient is your paying wallet. The payment amount returns to you; the 10% fee and network cost are still charged.</p>}
        <span>PDAO fee · 10% <strong>{formatDirectSolanaAmount(reviewQuote.transfer.fee, asset)} {asset}</strong></span>
        {reviewQuote.transfer.merchant === PDAO_SOLANA_DIRECT_PAYMENT_TREASURY &&
          <p role="status">The PDAO treasury receives the merchant amount and fee together.</p>}
        <span className="direct-payment-total">{reviewQuote.transfer.payer === reviewQuote.transfer.merchant ? 'Payment cost' : 'You pay'} <strong>{formatDirectSolanaAmount(reviewQuote.transfer.payer === reviewQuote.transfer.merchant ? reviewQuote.transfer.fee : reviewQuote.transfer.total, asset)} {asset}</strong></span>
        {reviewQuote.rentLamports > 0n && <span>One-time token account setup <strong>{formatUnits(reviewQuote.rentLamports, 9)} SOL</strong></span>}
        <span>Network fee (estimate) <strong>{formatUnits(reviewQuote.networkFeeLamports, 9)} SOL</strong></span>
        <details className="direct-payment-more"><summary>Payment details</summary>
          <span>Paying wallet <strong>{short(reviewQuote.transfer.payer)}</strong></span>
        </details>
        <span>Merchant address <strong>{short(reviewQuote.transfer.merchant)}</strong></span>
        {payer?.local && !localWalletUnlocked && <label className="direct-payment-field">Unlock using your current wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Current wallet passphrase" /></label>}
        {payer?.local && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Review the amount and tap “Approve and pay” to sign this payment.</p>}
        <button type="button" className="button-primary" disabled={busy || (Boolean(payer?.local) && !localWalletUnlocked && !passphrase)} onClick={submit}>{busy ? 'Signing and sending…' : 'Approve and pay'} <ArrowUpRight size={15} /></button>
        <button type="button" className="button-secondary" disabled={busy} onClick={invalidate}>Cancel review</button>
      </div> : <button type="button" className="button-primary direct-payment-prepare" disabled={busy || !payer || !merchant.trim() || !amount.trim()} onClick={prepare}>{busy ? 'Preparing review…' : 'Review payment'} <ArrowRight size={15} /></button>}
    </>}
    {pending && observation && <div className="direct-payment-review" role="status" aria-live="polite">
      <b>{observation.status === 'confirmed' ? 'Payment confirmed' : observation.status === 'failed' ? 'Payment failed' : observation.status === 'expired-unverified' ? 'Payment status needs checking' : pending.acknowledged ? 'Payment submitted · confirming' : 'Payment signature saved · checking network'}</b>
      <span>{formatDirectSolanaAmount(BigInt(pending.principal), pending.asset)} {pending.asset} to {short(pending.merchant)}</span>
      <span>PDAO fee · 10% <strong>{formatDirectSolanaAmount(BigInt(pending.fee), pending.asset)} {pending.asset}</strong></span>
      {observation.actualFeeLamports !== undefined && <span>Network fee paid <strong>{formatUnits(observation.actualFeeLamports, 9)} SOL</strong></span>}
      {observation.slot !== undefined && <span>Confirmed at slot <strong>{observation.slot.toLocaleString()}</strong></span>}
      <a href={`https://solscan.io/tx/${pending.reference}`} target="_blank" rel="noreferrer">View on Solscan <ExternalLink size={13} /></a>
      <button type="button" className="button-secondary" disabled={busy} onClick={() => { void navigator.clipboard.writeText(pending.reference).then(() => setCopied(true)).catch(() => setError('Clipboard access is unavailable.')) }}>{copied ? 'Copied' : 'Copy transaction reference'}</button>
      <button type="button" className="text-action" disabled={busy} onClick={() => void run(async () => { await refresh(pending) })}>{busy ? 'Checking…' : 'Check payment status'}</button>
      {observation.status === 'pending' && pending.signedTransactionBase64 && <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(async () => { await retrySavedPayment(pending) })}>{busy ? 'Checking…' : 'Resend saved payment'}</button>}
      {observation.status === 'expired-unverified' && <>
        <p>The network did not return a final status. Check the transaction on Solscan before clearing this saved payment.</p>
        <label className="direct-payment-field"><input type="checkbox" checked={expiredPaymentChecked} onChange={event => setExpiredPaymentChecked(event.target.checked)} /> I checked Solscan and confirmed the payment did not settle.</label>
      </>}
      {(['confirmed', 'failed'].includes(observation.status) || observation.status === 'expired-unverified') &&
        <button type="button" className="button-secondary" disabled={busy || (observation.status === 'expired-unverified' && !expiredPaymentChecked)} onClick={() => void run(clearCompleted)}>
          {observation.status === 'expired-unverified' ? 'Clear saved payment' : 'Start another payment'}
        </button>}
    </div>}
    {error && <p className="form-error payment-user-error" role="alert">{error}</p>}
    </section>}
  </div>
}
