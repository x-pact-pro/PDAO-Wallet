import { useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowRight, ArrowUpRight, ExternalLink } from 'lucide-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import {
  checkNativeWallet, clearNativePending, createAlchemyFirstNativeRpc, nativePendingKey, observeNativeTransfer,
  persistNativeObservation, readNativePending, recordWalletHandoff, reviewedEvmReference, reviewedEvmTransfer,
  submitNativeTransfer, supportsNativeSend, type NativeObservation,
} from './lib/nativeSend'
import { evmFeeTransactionFields } from './lib/evmFees'
import type { WalletRecord } from './lib/walletVault'
import {
  DIRECT_EVM_NETWORKS, PDAO_EVM_DIRECT_PAYMENT_TREASURY, assertDirectEvmRouter, attachNativePending, clearDirectEvmPending,
  createDirectEvmPending, directEvmAvailableNetworks, directEvmRouterConfig, directEvmPaymentPendingKey,
  directEvmTokenPaymentBlocksNewTransactions,
  formatDirectEvmAmount, newDirectEvmPaymentInput, prepareDirectEvmPayment, readDirectEvmPending,
  saveDirectEvmPending, verifyDirectEvmSettlement, type DirectEvmObservation,
  type DirectEvmPaymentPending, type DirectEvmPaymentReview,
} from './lib/directEvmPaymentFlow'
import { readDirectSolanaPending, walletTransactionSubmitLockKey } from './lib/directSolanaPaymentFlow'
import DirectEvmTokenMerchantPayment from './DirectEvmTokenMerchantPayment'

type EvmNetwork = (typeof DIRECT_EVM_NETWORKS)[number]
type Payer = { id: string; label: string; address: string; local?: WalletRecord; external?: Extract<ConnectedExternalWallet, { chain: 'evm' }> }
const short = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`
const chainIds: Record<EvmNetwork, string> = { ethereum: '0x1', base: '0x2105', arbitrum: '0xa4b1', robinhood: '0x1237', arc: '0x13b2' }
const networkLabels: Record<EvmNetwork, string> = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', robinhood: 'Robinhood Chain', arc: 'Arc' }
const explorers: Record<EvmNetwork, string | null> = {
  ethereum: 'https://etherscan.io/tx/', base: 'https://basescan.org/tx/',
  arbitrum: 'https://arbiscan.io/tx/', robinhood: null, arc: null,
}

function userMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : ''
  if (/Enter a valid positive amount|positive amount|decimal places/.test(message)) return message
  if (/passphrase did not unlock/i.test(message)) return 'That passphrase did not unlock this wallet. Check it and try again.'
  if (/Unlock this wallet once/i.test(message)) return 'This wallet is locked. Enter its current passphrase to continue.'
  if (/balance does not cover|not enough/i.test(message)) return 'Your balance does not cover the payment and its network costs.'
  if (/review expired/i.test(message)) return 'The review expired. Check the amount and current network fee again.'
  if (/wallet changed|account changed|details or wallet changed/i.test(message)) return 'Your wallet or payment details changed. Review the payment again.'
  if (/router|deployment receipt|settings do not match/i.test(message)) return 'Direct checkout is not available on this network yet.'
  if (/declined|rejected by user/i.test(message)) return 'The wallet declined this payment.'
  return 'We could not verify this payment. Check its saved status before trying again.'
}

function sameFee(a: NonNullable<DirectEvmPaymentReview['nativeReview']['fee']>, b: NonNullable<DirectEvmPaymentReview['nativeReview']['fee']>) {
  return a.type === b.type && (a.type === 0 && b.type === 0 ? a.gasPrice === b.gasPrice
    : a.type === 2 && b.type === 2 && a.maxFeePerGas === b.maxFeePerGas && a.maxPriorityFeePerGas === b.maxPriorityFeePerGas)
}

function evmChainId(network: EvmNetwork): number { return Number(BigInt(chainIds[network])) }

function DirectEvmNativePayment({ wallets, connectedWallets, onOpenWallets }: {
  wallets: WalletRecord[]
  connectedWallets: ConnectedExternalWallet[]
  onOpenWallets: () => void
}) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const available = useMemo(() => directEvmAvailableNetworks(window.PDAO_CONFIG.directPayment), [])
  const [network, setNetwork] = useState<EvmNetwork | ''>(available[0] ?? '')
  const payers = useMemo<Payer[]>(() => {
    if (!network) return []
    return [
      ...wallets.filter(wallet => wallet.evmAddress).map(wallet => ({
        id: `local:${wallet.id}`, label: `PDAO Wallet · ${short(wallet.evmAddress)}`, address: wallet.evmAddress, local: wallet,
      })),
      ...connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'evm' }> =>
        wallet.chain === 'evm' && wallet.chainId.toLowerCase() === chainIds[network] && supportsNativeSend(wallet))
        .map(wallet => ({ id: `external:${wallet.id}`, label: `${wallet.name} · ${short(wallet.address)}`, address: wallet.address, external: wallet })),
    ]
  }, [wallets, connectedWallets, network])
  const [payerId, setPayerId] = useState('')
  const [merchant, setMerchant] = useState('')
  const [amount, setAmount] = useState('')
  const [review, setReview] = useState<DirectEvmPaymentReview | null>(null)
  const [pending, setPending] = useState<DirectEvmPaymentPending | null>(null)
  const [status, setStatus] = useState<DirectEvmObservation['status']>('pending')
  const [hash, setHash] = useState('')
  const [recoveryHash, setRecoveryHash] = useState('')
  const [actualFee, setActualFee] = useState<bigint>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [unlockedWalletId, setUnlockedWalletId] = useState<string | null>(null)
  const operation = useRef(false)
  const payer = payers.find(row => row.id === payerId) ?? (payers.length === 1 ? payers[0] : undefined)
  const deployment = network ? directEvmRouterConfig(network) : null
  const currentReview = review && payer && network === review.input.network && payer.address.toLowerCase() === review.input.payer.toLowerCase() &&
    merchant.trim() === review.input.merchant && amount.trim() === review.input.amount ? review : null
  const localWalletUnlocked = Boolean(payer?.local && unlockedWalletId === payer.local.id)

  useEffect(() => { if (!payerId && payers[0]) setPayerId(payers[0].id) }, [payerId, payers])
  useEffect(() => {
    if (!payer?.local) {
      setUnlockedWalletId(null)
      return
    }
    let active = true
    const walletId = payer.local.id
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setUnlockedWalletId(isWalletSessionUnlocked(walletId) ? walletId : null)
    })
    const sessionChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ walletId?: string; unlocked?: boolean }>).detail
      if (detail?.walletId === walletId && typeof detail.unlocked === 'boolean') setUnlockedWalletId(detail.unlocked ? walletId : null)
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
        setPending(readDirectEvmPending(window.localStorage))
        const native = readNativePending(window.localStorage)
        if (native?.chain === 'evm' && native.data) setHash(native.reference ?? '')
      } catch (reason) { setError(reason instanceof Error ? reason.message : 'Saved payment recovery could not be read.') }
    }
    sync()
    const handler = (event: StorageEvent) => { if (event.key === directEvmPaymentPendingKey || event.key === nativePendingKey || event.key === null) sync() }
    const sameTab = () => sync()
    window.addEventListener('storage', handler)
    window.addEventListener(directEvmPaymentPendingKey, sameTab)
    window.addEventListener(nativePendingKey, sameTab)
    return () => {
      window.removeEventListener('storage', handler)
      window.removeEventListener(directEvmPaymentPendingKey, sameTab)
      window.removeEventListener(nativePendingKey, sameTab)
    }
  }, [])

  async function run(task: () => Promise<void>) {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { await task() }
    catch (reason) {
      if (reason instanceof Error && /Unlock this wallet once/i.test(reason.message)) setUnlockedWalletId(null)
      setError(userMessage(reason))
    }
    finally { operation.current = false; setBusy(false) }
  }

  function invalidate() { setReview(null); setPassphrase(''); setError('') }

  async function assertCurrent(selected: Payer, expected: { network: EvmNetwork; merchant: string; amount: string }) {
    if (!network || network !== expected.network || merchant.trim() !== expected.merchant || amount.trim() !== expected.amount) {
      throw new Error('Payment details or wallet changed. Review the payment again.')
    }
    const current = payers.find(row => row.id === selected.id)
    if (!current || current.address.toLowerCase() !== selected.address.toLowerCase() || current.local?.ciphertext !== selected.local?.ciphertext ||
        (current.external?.chain === 'evm' && selected.external?.chain === 'evm' && current.external.provider !== selected.external.provider)) {
      throw new Error('Payment details or wallet changed. Review the payment again.')
    }
    await checkNativeWallet(selected.external, selected.address, expected.network)
    if (selected.local) {
      const record = (await (await import('./lib/walletVault')).listWallets()).find(row => row.id === selected.local!.id)
      if (!record || record.ciphertext !== selected.local.ciphertext || record.evmAddress.toLowerCase() !== selected.address.toLowerCase()) {
        throw new Error('The local wallet changed. Review the payment again.')
      }
    }
  }

  function prepare() {
    if (!network || !deployment || !payer) { setError('Choose a deployed network and an EVM wallet first.'); return }
    void run(async () => {
      setReview(null)
      if (pending || readDirectEvmPending(window.localStorage)) throw new Error('Check the previous direct payment before starting another.')
      if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before starting another transaction.')
      if (readNativePending(window.localStorage) || readDirectSolanaPending(window.localStorage)) throw new Error('Resolve the previous wallet transaction before starting another payment.')
      const input = newDirectEvmPaymentInput(network, payer.address, merchant, amount)
      await assertCurrent(payer, { network, merchant: merchant.trim(), amount: amount.trim() })
      const next = await prepareDirectEvmPayment(rpc, input, deployment)
      await assertCurrent(payer, { network, merchant: next.input.merchant, amount: next.input.amount })
      setReview(next)
    })
  }

  async function refresh(record: DirectEvmPaymentPending, suppliedHash?: string) {
    const native = readNativePending(window.localStorage)
    if (!native || native.id !== record.nativePendingId || native.chain !== 'evm' || native.network !== record.network ||
        native.to.toLowerCase() !== record.router.toLowerCase() || native.from.toLowerCase() !== record.payer.toLowerCase() || native.units !== record.total) {
      throw new Error('The saved wallet transaction does not match this payment. Do not send another payment.')
    }
    const result: NativeObservation = await observeNativeTransfer(rpc, native, suppliedHash)
    const persisted = await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, lock =>
      lock && persistNativeObservation(window.localStorage, result))
    if (persisted === null) throw new Error('A wallet transaction is being submitted. Check again shortly.')
    if (!persisted) return
    if (result.status === 'confirmed') {
      const router = directEvmRouterConfig(record.network)
      if (!router || router.router.toLowerCase() !== record.router.toLowerCase()) throw new Error('The verified checkout router is unavailable for receipt verification.')
      await verifyDirectEvmSettlement(rpc, router, record, result.pending.reference!)
    }
    setHash(result.pending.reference ?? '')
    if (result.pending.reference) setRecoveryHash('')
    setActualFee(result.actualFeeUnits)
    setStatus(result.status)
  }

  useEffect(() => {
    if (!pending || busy || status !== 'pending') return
    const timer = window.setTimeout(() => {
      if (!operation.current) void run(async () => { await refresh(pending) })
    }, 5_000)
    return () => window.clearTimeout(timer)
  }, [busy, pending, status, rpc])

  function submit() {
    if (!currentReview || !payer || !deployment) return
    const savedReview = currentReview, savedPayer = payer, savedDeployment = deployment
    const signingPassphrase = localWalletUnlocked ? undefined : passphrase || undefined
    void run(async () => {
      if (!navigator.locks) throw new Error('This browser cannot safely lock wallet transactions. Use a supported browser window.')
      await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another wallet transaction is starting. Check its status and try again.')
        if (readNativePending(window.localStorage) || readDirectSolanaPending(window.localStorage) || readDirectEvmPending(window.localStorage)) {
          throw new Error('Resolve the previous wallet transaction before starting another payment.')
        }
        if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before starting another transaction.')
        await assertCurrent(savedPayer, { network: savedReview.input.network, merchant: savedReview.input.merchant, amount: savedReview.input.amount })
        await assertDirectEvmRouter(rpc, savedDeployment)
        const fresh = await prepareDirectEvmPayment(rpc, savedReview.input, savedDeployment)
        if (fresh.total !== savedReview.total || fresh.nativeReview.nonce !== savedReview.nativeReview.nonce ||
            fresh.nativeReview.gas !== savedReview.nativeReview.gas || !sameFee(fresh.nativeReview.fee, savedReview.nativeReview.fee)) {
          throw new Error('The network fee or account sequence changed. Review the latest payment again.')
        }
        const saved = createDirectEvmPending(savedReview.input, savedDeployment, savedReview)
        saveDirectEvmPending(window.localStorage, saved)
        let latest = saved
        const externalEvm = savedPayer.external?.chain === 'evm'
          ? (method: string, params: unknown[]) => savedPayer.external!.chain === 'evm'
            ? savedPayer.external!.provider.request({ method, params }) : Promise.reject(new Error('Wallet changed.'))
          : undefined
        try { await submitNativeTransfer({
          rpc, review: savedReview.nativeReview, storage: window.localStorage,
          assertCurrent: () => assertCurrent(savedPayer, { network: savedReview.input.network, merchant: savedReview.input.merchant, amount: savedReview.input.amount }),
          externalEvm,
          sign: async () => {
            if (!savedPayer.local) throw new Error('Choose a compatible wallet to approve this payment.')
            const transaction = reviewedEvmTransfer(savedReview.nativeReview)
            const wire = await (await import('./lib/walletVault')).signNativeEvmTransaction(savedPayer.local, signingPassphrase, {
              to: transaction.to, value: BigInt(transaction.value), data: transaction.data,
              gasLimit: savedReview.nativeReview.gas, ...evmFeeTransactionFields(savedReview.nativeReview.fee),
              chainId: evmChainId(savedReview.input.network), nonce: savedReview.nativeReview.nonce,
            })
            return { wire, reference: reviewedEvmReference(savedReview.nativeReview, wire) }
          },
          onPending: nativePending => {
            latest = attachNativePending(saved, nativePending.id)
            saveDirectEvmPending(window.localStorage, latest)
            setPending(latest)
            setStatus('pending')
            setHash(nativePending.reference ?? '')
            window.dispatchEvent(new Event(directEvmPaymentPendingKey))
          },
          onWalletHandoff: (nativePending, outcome) => {
            void outcome.then(result => {
              const submitted = recordWalletHandoff(window.localStorage, nativePending, result)
              if (!submitted) {
                clearDirectEvmPending(window.localStorage, saved.id)
                setPending(null)
                setReview(null)
                return
              }
              latest = attachNativePending(saved, submitted.id)
              saveDirectEvmPending(window.localStorage, latest)
              setPending(latest)
              setHash(submitted.reference ?? '')
              setReview(null)
              window.dispatchEvent(new Event(directEvmPaymentPendingKey))
            }).catch(() => {})
          },
        }) } catch (reason) {
          const native = readNativePending(window.localStorage)
          if (native?.chain === 'evm' && native.network === savedReview.input.network && native.to.toLowerCase() === savedDeployment.router.toLowerCase() &&
              native.from.toLowerCase() === savedReview.input.payer.toLowerCase() && native.units === savedReview.total.toString() && native.data === savedReview.nativeReview.intent.data) {
            latest = attachNativePending(saved, native.id)
            saveDirectEvmPending(window.localStorage, latest)
            setPending(latest)
            setHash(native.reference ?? '')
            window.dispatchEvent(new Event(directEvmPaymentPendingKey))
          } else {
            clearDirectEvmPending(window.localStorage, saved.id)
          }
          throw reason
        }
        setReview(null)
        setPassphrase('')
      })
    })
  }

  async function clearCompleted() {
    if (!pending || !['confirmed', 'failed'].includes(status)) return
    await navigator.locks.request(walletTransactionSubmitLockKey, () => {
      const native = readNativePending(window.localStorage)
      if (native?.id === pending.nativePendingId) clearNativePending(window.localStorage, native.id)
      clearDirectEvmPending(window.localStorage, pending.id)
    })
    window.dispatchEvent(new Event(directEvmPaymentPendingKey))
    setPending(null); setReview(null); setHash(''); setStatus('pending'); setMerchant(''); setAmount('')
  }

  return <section className="direct-merchant-payment payment-step" aria-label="EVM direct merchant payment">
    <div className="direct-payment-heading"><div><span className="small-label">EVM MAINNET</span><h3>Pay a public address</h3></div></div>
    <p>Pay with ETH through the PDAO checkout router. The merchant amount and 10% PDAO fee are split in one transaction. This public payment is separate from protected checkout.</p>
    {!available.length && !pending && <div className="direct-payment-review" role="status"><b>EVM checkout is being prepared</b><span>Checkout will open after a router has been deployed and its on-chain settings have been verified.</span></div>}
    {available.length > 0 && !pending && <>
      <label className="direct-payment-field">Network<select value={network} disabled={busy || Boolean(review)} onChange={event => { setNetwork(event.target.value as EvmNetwork); setPayerId(''); invalidate() }}>
        {available.map(item => <option key={item} value={item}>{networkLabels[item]}</option>)}
      </select></label>
      {payers.length === 0 ? <div className="wallet-needed"><span>Create or connect an EVM wallet on {network ? networkLabels[network] : 'a supported network'}.</span><button type="button" className="text-action" onClick={onOpenWallets}>Open wallets</button></div>
        : <label className="direct-payment-field">Pay from<select value={payer?.id ?? ''} disabled={busy} onChange={event => { setPayerId(event.target.value); invalidate() }}>
          {payers.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select></label>}
      <label className="direct-payment-field">Merchant address<input autoComplete="off" spellCheck={false} maxLength={42} value={merchant} disabled={busy || Boolean(review)} onChange={event => { setMerchant(event.target.value); invalidate() }} placeholder="Paste the merchant’s EVM address" /></label>
      <label className="direct-payment-field">Amount (ETH)<input inputMode="decimal" maxLength={100} value={amount} disabled={busy || Boolean(review)} onChange={event => { setAmount(event.target.value); invalidate() }} placeholder="0.00" /></label>
      {currentReview ? <div className="direct-payment-review" aria-live="polite">
        <b>Review payment</b>
        <span>Network <strong>{network ? networkLabels[network] : ''} Mainnet</strong></span>
        <span>Merchant receives <strong>{formatDirectEvmAmount(currentReview.principal)} ETH</strong></span>
        <span>PDAO fee · 10% <strong>{formatDirectEvmAmount(currentReview.fee)} ETH</strong></span>
        {currentReview.input.merchant.toLowerCase() === PDAO_EVM_DIRECT_PAYMENT_TREASURY.toLowerCase() &&
          <span>The PDAO treasury receives the principal and fee together.</span>}
        <span className="direct-payment-total">You pay <strong>{formatDirectEvmAmount(currentReview.total)} ETH</strong></span>
        <span>Network fee (estimate) <strong>{formatDirectEvmAmount(currentReview.nativeReview.feeUnits)} ETH</strong></span>
        <span>Merchant address <strong>{short(currentReview.input.merchant)}</strong></span>
        <details className="direct-payment-more"><summary>Payment details</summary>
          <span>Paying wallet <strong>{short(currentReview.input.payer)}</strong></span>
          <span>Checkout contract <strong>{short(currentReview.router)}</strong></span>
          <span>Review expires <strong>{new Date(currentReview.input.deadline * 1000).toLocaleTimeString()}</strong></span>
        </details>
        {payer?.local && !localWalletUnlocked && <label className="direct-payment-field">Unlock using your current wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Current wallet passphrase" /></label>}
        {payer?.local && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Review the amount and tap “Approve and pay” to sign this payment.</p>}
        <button type="button" className="button-primary" disabled={busy || (Boolean(payer?.local) && !localWalletUnlocked && !passphrase)} onClick={submit}>{busy ? 'Signing and sending…' : 'Approve and pay'} <ArrowUpRight size={15} /></button>
        <button type="button" className="button-secondary" disabled={busy} onClick={invalidate}>Cancel review</button>
      </div> : <button type="button" className="button-primary direct-payment-prepare" disabled={busy || !payer || !merchant.trim() || !amount.trim()} onClick={prepare}>{busy ? 'Preparing review…' : 'Review payment'} <ArrowRight size={15} /></button>}
    </>}
    {pending && <div className="direct-payment-review" role="status" aria-live="polite">
      <b>{status === 'confirmed' ? 'Payment confirmed' : status === 'failed' ? 'Payment failed' : status === 'expired-unverified' ? 'Payment status needs checking' : hash ? 'Payment submitted · confirming' : 'Waiting for wallet approval or network status'}</b>
      <span>{formatDirectEvmAmount(BigInt(pending.principal))} ETH to {short(pending.merchant)}</span>
      <span>PDAO fee · 10% <strong>{formatDirectEvmAmount(BigInt(pending.fee))} ETH</strong></span>
      {actualFee !== undefined && <span>Network fee paid <strong>{formatDirectEvmAmount(actualFee)} ETH</strong></span>}
      {hash && <>{explorers[pending.network] && <a href={`${explorers[pending.network]}${hash}`} target="_blank" rel="noreferrer">View on block explorer <ExternalLink size={13} /></a>}<span>Transaction <strong>{short(hash)}</strong></span></>}
      {!hash && <>
        <p>If your wallet approved the payment but the response was lost, paste its transaction hash here to recover the same payment.</p>
        <label className="direct-payment-field">Transaction hash<input autoComplete="off" spellCheck={false} maxLength={66} value={recoveryHash} onChange={event => setRecoveryHash(event.target.value)} placeholder="0x…" /></label>
        <button type="button" className="button-secondary" disabled={busy || !/^0x[\da-f]{64}$/i.test(recoveryHash.trim())} onClick={() => void run(async () => { await refresh(pending, recoveryHash.trim()) })}>Check this transaction</button>
      </>}
      <button type="button" className="text-action" disabled={busy} onClick={() => void run(async () => { await refresh(pending) })}>{busy ? 'Checking…' : 'Check payment status'}</button>
      {status === 'expired-unverified' && <p>The network has not confirmed this payment. Check the transaction in your wallet or explorer before trying again.</p>}
      {['confirmed', 'failed'].includes(status) && <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(clearCompleted)}>Start another payment</button>}
    </div>}
    {error && <p className="form-error payment-user-error" role="alert">{error}</p>}
  </section>
}

export default function DirectEvmMerchantPayment({ wallets, connectedWallets, onOpenWallets }: {
  wallets: WalletRecord[]
  connectedWallets: ConnectedExternalWallet[]
  onOpenWallets: () => void
}) {
  const [asset, setAsset] = useState<'native' | 'token'>('native')
  return <div className="direct-payment-stack">
    <div className="direct-payment-asset-picker" role="group" aria-label="Choose payment asset">
      <button type="button" aria-pressed={asset === 'native'} className={asset === 'native' ? 'active' : ''} onClick={() => setAsset('native')}>ETH</button>
      <button type="button" aria-pressed={asset === 'token'} className={asset === 'token' ? 'active' : ''} onClick={() => setAsset('token')}>Tokens</button>
    </div>
    {asset === 'native'
      ? <DirectEvmNativePayment wallets={wallets} connectedWallets={connectedWallets} onOpenWallets={onOpenWallets} />
      : <DirectEvmTokenMerchantPayment wallets={wallets} connectedWallets={connectedWallets} onOpenWallets={onOpenWallets} />}
  </div>
}
