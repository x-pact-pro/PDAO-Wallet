import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Transaction } from '@solana/web3.js'
import { StandardEvents, type StandardEventsFeature } from '@wallet-standard/features'
import bs58 from 'bs58'
import { ArrowRight, ArrowUpRight, ExternalLink } from 'lucide-react'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import type { PreparedSolanaTransaction, WalletRecord } from './lib/walletVault'
import { evmFeeTransactionFields } from './lib/evmFees'
import { authorizeWalletConnectTransaction, isWalletConnectSigner } from './lib/walletConnectSigner'
import {
  bytesToNativeBase64, checkNativeWallet, clearNativePending, createAlchemyFirstNativeRpc, nativeAmountLabel, nativeFeeLabel,
  nativeIntent, nativeMaximumDebitLabel, nativePendingKey,
  observeNativeTransfer, persistNativeObservation, readNativePending, recordWalletHandoff, reviewedEvmReference, reviewedEvmTransfer,
  sameNativeIntent, submitNativeTransfer, supportsNativeSend, type ExternalEvmRead, type NativeChain, type NativeNetwork,
  type NativeObservation, type NativePending, type NativeReview, type NativeSendDraft, prepareNativeReview,
} from './lib/nativeSend'
import { readDirectSolanaPending, walletTransactionSubmitLockKey } from './lib/directSolanaPaymentFlow'
import { directEvmTokenPaymentBlocksNewTransactions } from './lib/directEvmPaymentFlow'

type TransferAccount = { id: string; chain: NativeChain; network: NativeNetwork; name: string; address: string; local?: WalletRecord; external?: ConnectedExternalWallet }
type ReviewedAccount = { transfer: NativeReview; account: TransferAccount; revision: number }

function externalEvmRead(account: TransferAccount): ExternalEvmRead | undefined {
  const wallet = account.external
  if (wallet?.chain === 'evm') return (method, params) => wallet.provider.request({ method, params })
}

function sameAccount(previous: TransferAccount, current: TransferAccount | undefined): boolean {
  if (!current || previous.id !== current.id || previous.chain !== current.chain || previous.network !== current.network || previous.address !== current.address
    || previous.local?.id !== current.local?.id || previous.local?.ciphertext !== current.local?.ciphertext) return false
  const a = previous.external
  const b = current.external
  if (a?.chain === 'solana') return b?.chain === 'solana' && a.wallet === b.wallet && a.account === b.account
  if (a?.chain === 'evm') return b?.chain === 'evm' && a.provider === b.provider && a.chainId === b.chainId
  return !b
}

function onAccountChange(account: TransferAccount | undefined, invalidate: () => void) {
  const wallet = account?.external
  if (wallet?.chain === 'solana') {
    const events = wallet.wallet.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents] | undefined
    return events?.on('change', ({ accounts, chains, features }) => {
      if (accounts || chains || features) invalidate()
    })
  }
  if (wallet?.chain === 'evm' && wallet.provider.on && wallet.provider.removeListener) {
    const events = ['accountsChanged', 'chainChanged', 'disconnect']
    for (const event of events) wallet.provider.on(event, invalidate)
    return () => {
      for (const event of events) wallet.provider.removeListener?.(event, invalidate)
    }
  }
}

const fromBase64 = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))

async function signReviewedTransfer(account: TransferAccount, review: NativeReview, passphrase?: string) {
  if (review.chain === 'solana') {
    const prepared: PreparedSolanaTransaction = { transactionBase64: review.preparedBase64, version: 'legacy', requiredSigners: [review.intent.from] }
    const wire = account.external?.chain === 'solana'
      ? await signWithExternalSolanaWallet(account.external, prepared)
      : await (await import('./lib/walletVault')).signPreparedSolanaTransaction(account.local!, passphrase, prepared, review.intent.from)
    const signedBytes = fromBase64(wire)
    const transaction = Transaction.from(signedBytes)
    const original = Transaction.from(fromBase64(review.preparedBase64))
    if (!transaction.signature || bytesToNativeBase64(transaction.serializeMessage()) !== bytesToNativeBase64(original.serializeMessage())
      || !await transaction.verifySignatures()) throw new Error('The Solana signature does not match the reviewed transfer.')
    return { wire: bytesToNativeBase64(signedBytes), reference: bs58.encode(transaction.signature) }
  }
  const { to, value, data } = reviewedEvmTransfer(review)
  const wire = await (await import('./lib/walletVault')).signNativeEvmTransaction(account.local!, passphrase, {
    to, value, data, gasLimit: review.gas, ...evmFeeTransactionFields(review.fee),
    chainId: review.intent.network === 'base' ? 8453 : review.intent.network === 'arbitrum' ? 42161
      : review.intent.network === 'robinhood' ? 4663 : review.intent.network === 'arc' ? 5042 : 1,
    nonce: review.nonce,
  })
  return { wire, reference: reviewedEvmReference(review, wire) }
}

const networkName = (network: NativeNetwork) => network === 'solana' ? 'Solana Mainnet'
  : network === 'base' ? 'Base Mainnet' : network === 'arbitrum' ? 'Arbitrum One'
    : network === 'robinhood' ? 'Robinhood Chain' : network === 'arc' ? 'Arc Mainnet' : 'Ethereum Mainnet'
const transferNetwork = (chain: NativeChain, network?: NativeNetwork): NativeNetwork => network ?? (chain === 'solana' ? 'solana' : 'ethereum')
const evmTransferNetwork = (network: NativeNetwork) => network === 'solana' ? 'ethereum' : network
const shortAddress = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`
function sendUserError(message: string) {
  if (/insufficient funds|insufficientfunds|not enough/i.test(message)) return 'This wallet may not have enough funds for the amount and network fee.'
  if (/wrong network|chain.?id|network mismatch/i.test(message)) return 'The selected wallet is on a different network. Switch networks and review again.'
  if (/declined|rejected by user/i.test(message)) return 'The wallet declined this transfer.'
  if (/invalid.*(address|recipient)|recipient.*invalid/i.test(message)) return 'Check the recipient address and try again.'
  return 'We couldn’t complete this step. Review the details and try again.'
}

export function SendNative({ records, connectedWallets, initialDraft }: {
  records: WalletRecord[]; connectedWallets: ConnectedExternalWallet[]; initialDraft?: NativeSendDraft
}) {
  const { getAccessTokenSilently } = useAuth0()
  const draftChain = initialDraft && (initialDraft.network === 'solana' ? 'solana' : 'evm')
  const [network, setNetwork] = useState<NativeNetwork>(initialDraft?.network ?? 'solana')
  const accounts = useMemo(() => {
    const available: TransferAccount[] = [
      ...records.flatMap(local => [
        ...(local.solanaAddress ? [{ id: `local:sol:${local.id}`, chain: 'solana' as const, network: 'solana' as const, name: 'PDAO Wallet · Solana', address: local.solanaAddress, local }] : []),
        ...(local.evmAddress ? (['ethereum', 'base', 'arbitrum', 'robinhood', 'arc'] as const).map(evmNetwork => ({
          id: `local:evm:${evmNetwork}:${local.id}`, chain: 'evm' as const, network: evmNetwork,
          name: `PDAO Wallet · ${networkName(evmNetwork)}`, address: local.evmAddress, local,
        })) : []),
      ]),
      ...connectedWallets.filter(wallet => wallet.chain === (network === 'solana' ? 'solana' : 'evm')
        && supportsNativeSend(wallet)
        && (wallet.chain !== 'evm' || wallet.chainId.toLowerCase() === (network === 'solana' ? '' : {
          ethereum: '0x1', base: '0x2105', arbitrum: '0xa4b1', robinhood: '0x1237', arc: '0x13b2',
        }[network]))).map(external => ({
        id: external.id, chain: external.chain, network,
        name: `${external.name} · ${networkName(network)}`, address: external.address, external,
      })),
    ]
    return available.filter(account => account.network === network && (!draftChain || account.chain === draftChain))
  }, [records, connectedWallets, draftChain, network])
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const [accountId, setAccountId] = useState('')
  const [recipient, setRecipient] = useState('')
  const [amount, setAmount] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [review, setReview] = useState<ReviewedAccount | null>(null)
  const [observation, setObservation] = useState<NativeObservation | null>(null)
  const [recoveryHash, setRecoveryHash] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [storageError, setStorageError] = useState('')
  const [copiedReference, setCopiedReference] = useState('')
  const selected = accountId ? accounts.find(account => account.id === accountId) : accounts.length === 1 ? accounts[0] : undefined
  const operation = useRef(false)
  const revision = useRef(0)
  const latest = useRef({ selected, recipient, amount })
  const pending = observation?.pending
  const pendingNetwork = pending && transferNetwork(pending.chain, pending.network)
  const status = observation?.status

  useEffect(() => {
    if (!selected?.local) {
      setLocalWalletUnlocked(false)
      return
    }
    setLocalWalletUnlocked(false)
    setPassphrase('')
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(selected.local!.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [selected?.local?.id])

  function invalidate() {
    revision.current++
    setReview(null)
    setPassphrase('')
  }

  const draftRecipient = initialDraft?.to
  const draftAmount = initialDraft?.amount
  useLayoutEffect(() => {
    invalidate()
    setAccountId('')
    setRecipient(draftRecipient ?? '')
    setAmount(draftAmount ?? '')
    setError('')
    if (initialDraft) setNetwork(initialDraft.network)
    if (draftChain) document.getElementById('portfolio-wallet-send')?.focus()
  }, [draftChain, draftRecipient, draftAmount, initialDraft])

  useLayoutEffect(() => {
    if (latest.current.selected && !sameAccount(latest.current.selected, selected)) invalidate()
    latest.current = { selected, recipient, amount }
  }, [selected, recipient, amount])

  useLayoutEffect(() => {
    function changed() {
      invalidate()
    }
    if (!selected) return
    const unsubscribe = onAccountChange(selected, changed)
    return () => { unsubscribe?.() }
  }, [selected])

  useLayoutEffect(() => () => { revision.current++ }, [])

  useEffect(() => {
    function syncPending() {
      try {
        const stored = readNativePending(window.localStorage)
        setObservation(previous => stored
          ? (previous?.pending.id === stored.id && previous.pending.reference === stored.reference && previous.pending.acknowledged === stored.acknowledged
            ? previous : { pending: stored, status: 'pending' })
          : null)
        setStorageError('')
      } catch {
        setStorageError('Native transfer recovery storage is unavailable. Transfers are paused.')
      }
    }
    function storageChanged(event: StorageEvent) {
      if (event.key === nativePendingKey || event.key === null) syncPending()
    }
    syncPending()
    window.addEventListener('storage', storageChanged)
    window.addEventListener(nativePendingKey, syncPending)
    return () => { window.removeEventListener('storage', storageChanged); window.removeEventListener(nativePendingKey, syncPending) }
  }, [])

  async function assertCurrent(saved: ReviewedAccount) {
    function checkIntent() {
      const current = latest.current
      if (saved.revision !== revision.current || !sameAccount(saved.account, current.selected)
        || !sameNativeIntent(saved.transfer.intent, nativeIntent(saved.account.id, saved.account.chain, saved.account.address,
          current.recipient, current.amount, saved.account.chain === 'evm' ? evmTransferNetwork(saved.account.network) : undefined))) {
        throw new Error('The sender or transfer details changed. Review the transfer again.')
      }
    }
    checkIntent()
    if (saved.account.local) {
      const expected = saved.account.local
      const current = (await (await import('./lib/walletVault')).listWallets()).find(row => row.id === expected.id)
      if (!current || current.ciphertext !== expected.ciphertext || current.salt !== expected.salt || current.iv !== expected.iv ||
          current.format !== expected.format || current.solanaAddress !== expected.solanaAddress || current.evmAddress !== expected.evmAddress)
        throw new Error('The on-device wallet changed. Select a wallet and review the transfer again.')
    }
    await checkNativeWallet(saved.account.external, saved.account.address, saved.account.network === 'solana' ? 'ethereum' : saved.account.network)
    checkIntent()
  }

  async function run(task: () => Promise<void>) {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { await task() }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The native transfer could not proceed.') }
    finally { operation.current = false; setBusy(false) }
  }

  function prepare() {
    void run(async () => {
      setReview(null)
      if (!selected) throw new Error('Create or connect a wallet to send assets.')
      if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before preparing another transaction.')
      if (readNativePending(window.localStorage)) throw new Error('Check the outstanding transfer before preparing another.')
      if (readDirectSolanaPending(window.localStorage)) throw new Error('Check the outstanding payment before preparing another transaction.')
      const intent = nativeIntent(selected.id, selected.chain, selected.address, recipient, amount,
        selected.network === 'solana' ? undefined : selected.network)
      const currentRevision = revision.current
      await checkNativeWallet(selected.external, selected.address, selected.network === 'solana' ? 'ethereum' : selected.network)
      const transfer = await prepareNativeReview(rpc, intent, externalEvmRead(selected))
      const saved = { transfer, account: selected, revision: currentRevision }
      await assertCurrent(saved)
      setReview(saved)
    })
  }

  async function checkStatus(record: NativePending, hash?: string) {
    const next = await observeNativeTransfer(rpc, record, hash)
    const saved = await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, lock =>
      lock && persistNativeObservation(window.localStorage, next))
    if (saved === null) throw new Error('The wallet is still submitting the transaction. Check again shortly.')
    if (!saved) return
    setObservation(next)
    if (hash && next.pending.reference !== hash.toLowerCase()) throw new Error('The reviewed transaction was not found yet. Check the hash and try again.')
  }

  useEffect(() => {
    if (busy || !pending?.reference || status !== 'pending') return
    // Read-only checks continue while this screen is open. An RPC outage leaves recovery available.
    const timer = window.setTimeout(async () => {
      if (operation.current) return
      operation.current = true
      try {
        const next = await observeNativeTransfer(rpc, pending)
        const saved = await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, lock =>
          lock && persistNativeObservation(window.localStorage, next))
        if (saved) setObservation(next)
        if (saved === null) setObservation(previous => previous?.pending.id === pending.id ? { ...previous } : previous)
      } catch {
        setObservation(previous => previous?.pending.id === pending.id ? { ...previous } : previous)
      } finally { operation.current = false }
    }, 4_000)
    return () => window.clearTimeout(timer)
  }, [busy, observation, pending, rpc, status])

  function send() {
    if (!review) return
    if (selected?.local && !localWalletUnlocked) {
      setError('Unlock PDAO Wallet on this device before signing the reviewed transfer.')
      return
    }
    const saved = review
    void run(async () => {
      setReview(null)
      setPassphrase('')
      if (!navigator.locks) throw new Error('This browser does not support the lock required to prevent concurrent transfers.')
      await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('A native transfer is already starting in another wallet window.')
        try {
          if (directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) throw new Error('Resolve the saved token payment before sending another transaction.')
          if (readDirectSolanaPending(window.localStorage)) throw new Error('Check the outstanding payment before sending another transaction.')
          if (saved.transfer.chain === 'evm' && saved.account.external?.chain === 'evm' &&
              saved.account.network === 'arc' && isWalletConnectSigner(saved.account.external.provider)) {
            authorizeWalletConnectTransaction(saved.account.external.provider, reviewedEvmTransfer(saved.transfer), Date.now() + 300_000)
          }
          await submitNativeTransfer({
            rpc, review: saved.transfer, storage: window.localStorage, assertCurrent: () => assertCurrent(saved),
            externalEvm: externalEvmRead(saved.account), sign: () => signReviewedTransfer(saved.account, saved.transfer),
            onPending: () => window.dispatchEvent(new Event(nativePendingKey)),
            onWalletHandoff: (reserved, response) => {
              // Once reserved, an external prompt may outlive this screen. Recovery remains read-only.
              void response.then(outcome => navigator.locks.request(walletTransactionSubmitLockKey, () => {
                const current = recordWalletHandoff(window.localStorage, reserved, outcome)
                window.dispatchEvent(new Event(nativePendingKey))
                if (!current && outcome === 'declined') setError('The wallet declined the transfer.')
              })).catch(() => setError('The wallet response could not be saved. Check the hash from your wallet activity.'))
            },
          })
        } catch (reason) {
          if (reason instanceof Error && reason.message.includes('Unlock this wallet')) setLocalWalletUnlocked(false)
          const stored = readNativePending(window.localStorage)
          setObservation(stored ? { pending: stored, status: 'pending' } : null)
          window.dispatchEvent(new Event(nativePendingKey))
          throw reason
        }
      })
    })
  }

  function nextTransfer() {
    if (!pending || (status !== 'confirmed' && status !== 'failed')) return
    void run(async () => {
      await navigator.locks.request(walletTransactionSubmitLockKey, () => clearNativePending(window.localStorage, pending.id))
      window.dispatchEvent(new Event(nativePendingKey))
      // A different send link can open while the original receipt is still on screen.
      const previousRequest = initialDraft?.network === pendingNetwork && draftRecipient === pending.to && draftAmount &&
        nativeIntent('', pending.chain, pending.from, draftRecipient, draftAmount,
          pendingNetwork === 'solana' ? undefined : pendingNetwork).units === BigInt(pending.units)
      invalidate()
      setAmount(previousRequest ? '' : draftAmount ?? '')
      setRecipient(previousRequest ? '' : draftRecipient ?? '')
      setRecoveryHash('')
      setCopiedReference('')
    })
  }

  function selectAccount(id: string) {
    invalidate()
    setPassphrase('')
    setLocalWalletUnlocked(false)
    setAccountId(id)
  }

  async function unlockSelectedWallet() {
    if (!selected?.local || !passphrase || disabled) return
    setError('')
    try {
      const { unlockWallet } = await import('./lib/walletVault')
      await unlockWallet(selected.local, passphrase)
      setPassphrase('')
      setLocalWalletUnlocked(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not unlock this wallet on this device.')
    }
  }

  const disabled = busy || Boolean(pending) || Boolean(storageError)
  const currentReview = review && review.revision === revision.current && sameAccount(review.account, selected) ? review.transfer : null

  return <section id="send-assets" className="send-native card-surface">
    <div className="section-card-heading"><div><span className="small-label">NATIVE TRANSFER</span><h2 id="portfolio-wallet-send" tabIndex={-1}>Send assets</h2></div><span className="heading-icon"><ArrowUpRight size={17} /></span></div>
    {initialDraft && !pending && <p>Transfer request · {networkName(initialDraft.network)}</p>}
    {!accounts.length && !pending && <div className="holdings-message">{draftChain
      ? `Create a local wallet or connect a ${networkName(network)} wallet to review this transfer.`
      : 'Create a local wallet or connect a Solana/EVM wallet to send native assets.'}</div>}
    {(accounts.length > 0 || draftChain) && !pending && <>
      {!initialDraft && <label className="send-field">Network<select disabled={disabled} value={network} onChange={event => {
        invalidate(); setAccountId(''); setNetwork(event.target.value as NativeNetwork)
      }}>
        <optgroup label="Popular"><option value="solana">Solana · SOL</option><option value="ethereum">Ethereum · ETH</option>
          <option value="base">Base · ETH</option><option value="arbitrum">Arbitrum · ETH</option></optgroup>
        <optgroup label="More networks"><option value="robinhood">Robinhood · ETH</option><option value="arc">Arc · USDC</option></optgroup>
      </select></label>}
      <label className="send-field">Wallet<select disabled={disabled} value={selected?.id ?? ''} onChange={event => selectAccount(event.target.value)}>
        {!selected && <option value="" disabled>Select a wallet</option>}
        {accounts.map(item => <option key={item.id} value={item.id}>{item.name} · {item.address.slice(0, 6)}…{item.address.slice(-4)}</option>)}
      </select></label>
      <label className="send-field">Recipient<input disabled={disabled} maxLength={64} value={recipient} onChange={event => { invalidate(); setRecipient(event.target.value) }} placeholder="Paste a public address" autoComplete="off" spellCheck={false} /></label>
      <label className="send-field">Amount ({network === 'solana' ? 'SOL' : network === 'arc' ? 'USDC' : 'ETH'})<input disabled={disabled} maxLength={80} inputMode="decimal" value={amount} onChange={event => { invalidate(); setAmount(event.target.value) }} placeholder="0.00" /></label>
      {currentReview ? <div className="send-review">
        <b className="send-review-title">Review transfer</b>
        <span>Network <b>{networkName(transferNetwork(currentReview.chain, currentReview.intent.network))}</b></span>
        <span>You send <b>{nativeAmountLabel(currentReview.chain, currentReview.intent.units, evmTransferNetwork(currentReview.intent.network ?? 'ethereum'))}</b></span>
        <span>To <b title={currentReview.intent.to}>{shortAddress(currentReview.intent.to)}</b></span>
        <span>Network fee (up to) <b>{nativeFeeLabel(currentReview.chain, currentReview.feeUnits, evmTransferNetwork(currentReview.intent.network ?? 'ethereum'))}</b></span>
        <span>Total (up to) <b>{nativeMaximumDebitLabel(currentReview)}</b></span>
        <details className="send-address-details"><summary>Check full addresses</summary>
          <span>From <code dir="ltr">{currentReview.intent.from}</code></span>
          <span>To <code dir="ltr">{currentReview.intent.to}</code></span>
        </details>
        {selected?.external?.chain === 'evm' && <small>Check the amount, recipient and fee limit in your wallet’s approval screen.</small>}
        {selected?.local && !localWalletUnlocked && <div className="send-unlock">
          <label className="send-field">Unlock PDAO Wallet on this device<input disabled={disabled} type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Wallet passphrase" /></label>
          <button type="button" className="button-secondary" disabled={disabled || !passphrase} onClick={() => void unlockSelectedWallet()}>Unlock once</button>
          <small>Unlock lasts up to five minutes. Review and approve each transfer.</small>
        </div>}
        {selected?.local && localWalletUnlocked && <small role="status">Wallet unlocked on this device. Review and approve this transfer below.</small>}
        <button className="button-primary" onClick={send} disabled={disabled || Boolean(selected?.local && !localWalletUnlocked)}>Sign and send <ArrowUpRight size={15} /></button>
        <button type="button" className="button-secondary" onClick={invalidate} disabled={disabled}>Cancel review</button>
      </div> : <button className="button-primary send-prepare" onClick={prepare} disabled={disabled || !selected || !recipient.trim() || !amount.trim()}>
        {busy ? 'Preparing or signing transfer…' : 'Review transfer'} <ArrowRight size={15} />
      </button>}
    </>}
    {pending && <div className={status === 'confirmed' ? 'send-success' : 'send-review'} role="status" aria-live="polite">
      <b>{status === 'confirmed' ? 'Transfer complete' : status === 'failed' ? 'Transfer failed. Network fees may still apply.'
        : status === 'expired-unverified' ? 'Transfer status is not confirmed. Check your wallet activity before trying again.'
        : pending.acknowledged ? 'Transfer submitted. Waiting for confirmation.' : 'Transfer status is not confirmed. Check your wallet activity before trying again.'}</b>
      <span>{networkName(pendingNetwork!)} · {nativeAmountLabel(pending.chain, BigInt(pending.units), evmTransferNetwork(pendingNetwork!))}</span>
      <details className="send-address-details"><summary>Transfer details</summary>
        <span>From <code dir="ltr">{pending.from}</code></span><span>To <code dir="ltr">{pending.to}</code></span>
        {observation.inclusionHeight && <span>{pending.chain === 'solana' ? 'Confirmation' : 'Block'} <b>{observation.inclusionHeight}</b></span>}
        {pending.feeUnits !== undefined && <span>Reviewed network fee <b>{nativeFeeLabel(pending.chain, BigInt(pending.feeUnits), evmTransferNetwork(pendingNetwork!))}</b></span>}
        {observation.actualFeeUnits !== undefined && <span>Fee charged <b>{nativeFeeLabel(pending.chain, observation.actualFeeUnits, evmTransferNetwork(pendingNetwork!))}</b>
          {pending.feeUnits !== undefined && observation.actualFeeUnits > BigInt(pending.feeUnits) && ' · Exceeds the reviewed fee limit.'}</span>}
      </details>
      {pending.reference && <a href={pending.chain === 'solana' ? `https://solscan.io/tx/${pending.reference}` : `${pendingNetwork === 'base' ? 'https://basescan.org' : pendingNetwork === 'arbitrum' ? 'https://arbiscan.io' : pendingNetwork === 'arc' ? 'https://explorer.arc.io' : 'https://etherscan.io'}/tx/${pending.reference}`} target="_blank" rel="noreferrer">View transfer <ExternalLink size={13} /></a>}
      {pending.reference && <button type="button" className="button-secondary" onClick={async () => {
        const reference = pending.reference
        if (!reference) return
        try { await navigator.clipboard.writeText(reference); setCopiedReference(reference) }
        catch { setError('Copy unavailable. Select the transaction reference above to copy it.') }
      }}>{copiedReference === pending.reference ? 'Copied' : `Copy transaction ${pending.chain === 'solana' ? 'signature' : 'hash'}`}</button>}
      {status === 'confirmed' || status === 'failed' ? <button className="button-secondary" onClick={nextTransfer} disabled={busy}>Start a new transfer</button> : <>
        {pending.externalEvm && <label className="send-field">Transaction ID from wallet activity<input value={recoveryHash} onChange={event => setRecoveryHash(event.target.value)} disabled={busy} placeholder="Paste transaction ID" autoComplete="off" spellCheck={false} /></label>}
        <button className="button-secondary" onClick={() => void run(() => checkStatus(pending, recoveryHash.trim() || undefined))} disabled={busy || (!pending.reference && !recoveryHash.trim())}>Check transaction status</button>
      </>}
    </div>}
    {(error || storageError) && <div className="send-error" role="alert"><p>{sendUserError(error || storageError)}</p></div>}
  </section>
}
