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
  PDAO_EVM_DIRECT_PAYMENT_TREASURY, assertDirectEvmRouter, clearDirectEvmTokenPending, createDirectEvmTokenPending,
  directEvmAvailableNetworks, directEvmRouterConfig, directEvmTokenPaymentBlocksNewTransactions,
  directEvmTokenPaymentPendingKey,
  finalizeDirectEvmTokenPending,
  formatDirectEvmTokenAmount, newDirectEvmTokenPaymentInput, prepareDirectEvmTokenPayment,
  matchesDirectEvmTokenNativePending,
  readDirectEvmPending, readDirectEvmTokenPending, saveDirectEvmTokenPending, updateDirectEvmTokenPending,
  verifyDirectEvmSettlement, verifyDirectEvmTokenApproval,
  type DirectEvmNetwork, type DirectEvmTokenPaymentPending, type DirectEvmTokenPaymentReview,
} from './lib/directEvmPaymentFlow'
import { readDirectSolanaPending, walletTransactionSubmitLockKey } from './lib/directSolanaPaymentFlow'

type Payer = { id: string; label: string; address: string; local?: WalletRecord; external?: Extract<ConnectedExternalWallet, { chain: 'evm' }> }
const chainIds: Record<DirectEvmNetwork, string> = { ethereum: '0x1', base: '0x2105', arbitrum: '0xa4b1', robinhood: '0x1237', arc: '0x13b2' }
const networkLabels: Record<DirectEvmNetwork, string> = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', robinhood: 'Robinhood Chain', arc: 'Arc' }
const explorers: Partial<Record<DirectEvmNetwork, string>> = {
  ethereum: 'https://etherscan.io/tx/', base: 'https://basescan.org/tx/', arbitrum: 'https://arbiscan.io/tx/',
}
const short = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`

function userMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : ''
  if (/Enter a valid token amount|decimal places|positive token amount/.test(message)) return message
  if (/passphrase did not unlock/i.test(message)) return 'That passphrase did not unlock this wallet. Check it and try again.'
  if (/Unlock this wallet once/i.test(message)) return 'This wallet is locked. Enter its current passphrase to continue.'
  if (/balance does not cover|network costs/i.test(message)) return 'Your balance does not cover this payment and its network costs.'
  if (/review expired/i.test(message)) return 'The review expired. Check the amount and current network fee again.'
  if (/wallet changed|details or wallet changed/i.test(message)) return 'Your wallet or payment details changed. Review the payment again.'
  if (/router|deployment receipt|settings do not match|payment token/i.test(message)) return 'Token checkout is not available for this network yet.'
  if (/declined|rejected by user/i.test(message)) return 'The wallet declined this step.'
  return 'We could not verify this payment. Check its saved status before trying again.'
}

function sameFee(a: NonNullable<DirectEvmTokenPaymentReview['nativeReview']['fee']>, b: NonNullable<DirectEvmTokenPaymentReview['nativeReview']['fee']>) {
  return a.type === b.type && (a.type === 0 && b.type === 0 ? a.gasPrice === b.gasPrice
    : a.type === 2 && b.type === 2 && a.maxFeePerGas === b.maxFeePerGas && a.maxPriorityFeePerGas === b.maxPriorityFeePerGas)
}

function chainNumber(network: DirectEvmNetwork) { return Number(BigInt(chainIds[network])) }

export default function DirectEvmTokenMerchantPayment({ wallets, connectedWallets, onOpenWallets }: {
  wallets: WalletRecord[]
  connectedWallets: ConnectedExternalWallet[]
  onOpenWallets: () => void
}) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const [network, setNetwork] = useState<DirectEvmNetwork | ''>('')
  const deployment = network ? directEvmRouterConfig(network) : null
  const available = useMemo(() => directEvmAvailableNetworks(window.PDAO_CONFIG.directPayment), [])
  const tokens = deployment?.allowedTokens ?? []
  const [tokenAddress, setTokenAddress] = useState('')
  const [payerId, setPayerId] = useState('')
  const [merchant, setMerchant] = useState('')
  const [amount, setAmount] = useState('')
  const [review, setReview] = useState<DirectEvmTokenPaymentReview | null>(null)
  const [pending, setPending] = useState<DirectEvmTokenPaymentPending | null>(null)
  const [status, setStatus] = useState<'pending' | 'confirmed' | 'failed' | 'expired-unverified'>('pending')
  const [hash, setHash] = useState('')
  const [recoveryHash, setRecoveryHash] = useState('')
  const [actualFee, setActualFee] = useState<bigint>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [unlockedWalletId, setUnlockedWalletId] = useState<string | null>(null)
  const operation = useRef(false)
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
  const payer = payers.find(row => row.id === payerId) ?? payers.find(row => row.address.toLowerCase() === pending?.payer.toLowerCase()) ?? (payers.length === 1 ? payers[0] : undefined)
  const currentReview = review && payer && deployment && network === review.input.network && tokenAddress.toLowerCase() === review.input.tokenAddress.toLowerCase() &&
    payer.address.toLowerCase() === review.input.payer.toLowerCase() && merchant.trim() === review.input.merchant && amount.trim() === review.input.amount ? review : null
  const localWalletUnlocked = Boolean(payer?.local && unlockedWalletId === payer.local.id)

  useEffect(() => { if (!network && available[0]) setNetwork(available[0]) }, [network, available])
  useEffect(() => { if (!tokenAddress && tokens[0]) setTokenAddress(tokens[0].address) }, [tokenAddress, tokens])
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
    if (!pending) return
    const matching = payers.find(row => row.address.toLowerCase() === pending.payer.toLowerCase())
    if (matching && payerId !== matching.id) setPayerId(matching.id)
  }, [pending, payers, payerId])

  useEffect(() => {
    const sync = () => {
      try {
        let saved = readDirectEvmTokenPending(window.localStorage)
        if (!saved) return
        const native = readNativePending(window.localStorage)
        if (native && saved.nativePendingId === null && matchesDirectEvmTokenNativePending(saved, native)) {
          saved = updateDirectEvmTokenPending(saved, saved.stage, native.id)
          saveDirectEvmTokenPending(window.localStorage, saved)
        }
        setPending(saved)
        setNetwork(saved.network)
        setTokenAddress(saved.tokenAddress)
        setMerchant(saved.merchant)
        setAmount(formatDirectEvmTokenAmount(BigInt(saved.principal), saved.decimals))
        const ownsNative = native?.id === saved.nativePendingId && native.chain === 'evm' && native.network === saved.network
        if (native && !ownsNative) throw new Error('Another wallet transaction must be resolved before recovering this token payment.')
        if (saved.stage === 'confirmed') {
          setHash(saved.transactionHash ?? '')
          setStatus('confirmed')
        } else if (saved.stage === 'failed') {
          setHash(saved.transactionHash ?? '')
          setStatus('failed')
        } else if (ownsNative) {
          setHash(native.reference ?? '')
          setStatus('pending')
        } else if (saved.stage === 'reset-approval' || saved.stage === 'approve' || saved.stage === 'pay') {
          const restored = updateDirectEvmTokenPending(saved, saved.stage === 'pay' ? 'payment-ready' : 'review', null)
          saveDirectEvmTokenPending(window.localStorage, restored)
          setPending(restored)
          setStatus('pending')
        } else { setHash(''); setStatus('pending') }
      } catch (reason) { setError(reason instanceof Error ? reason.message : 'Saved payment recovery could not be read.') }
    }
    sync()
    const handler = (event: StorageEvent) => {
      if (event.key === directEvmTokenPaymentPendingKey || event.key === nativePendingKey || event.key === null) sync()
    }
    window.addEventListener('storage', handler)
    window.addEventListener(directEvmTokenPaymentPendingKey, sync)
    window.addEventListener(nativePendingKey, sync)
    return () => {
      window.removeEventListener('storage', handler)
      window.removeEventListener(directEvmTokenPaymentPendingKey, sync)
      window.removeEventListener(nativePendingKey, sync)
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

  async function assertCurrent(selected: Payer, expected: { network: DirectEvmNetwork; tokenAddress: string; merchant: string; amount: string }) {
    if (!network || network !== expected.network || tokenAddress.toLowerCase() !== expected.tokenAddress.toLowerCase() ||
        merchant.trim() !== expected.merchant || amount.trim() !== expected.amount) throw new Error('Payment details or wallet changed. Review the payment again.')
    const current = payers.find(row => row.id === selected.id)
    if (!current || current.address.toLowerCase() !== selected.address.toLowerCase() ||
        current.local?.ciphertext !== selected.local?.ciphertext || current.local?.salt !== selected.local?.salt || current.local?.iv !== selected.local?.iv ||
        (current.external?.chain === 'evm' && selected.external?.chain === 'evm' && current.external.provider !== selected.external.provider)) {
      throw new Error('Payment details or wallet changed. Review the payment again.')
    }
    await checkNativeWallet(selected.external, selected.address, expected.network)
    if (selected.local) {
      const record = (await (await import('./lib/walletVault')).listWallets()).find(row => row.id === selected.local!.id)
      if (!record || record.ciphertext !== selected.local.ciphertext || record.salt !== selected.local.salt || record.iv !== selected.local.iv ||
          record.evmAddress.toLowerCase() !== selected.address.toLowerCase() || record.format !== selected.local.format) {
        throw new Error('The local wallet changed. Review the payment again.')
      }
    }
  }

  function startReview() {
    if (!network || !deployment || !payer || !tokenAddress) { setError('Choose a verified network, token, and wallet first.'); return }
    void run(async () => {
      if (!navigator.locks) throw new Error('This browser cannot safely lock wallet transactions. Use a supported browser window.')
      setReview(null)
      if (pending && pending.stage !== 'confirmed' && pending.stage !== 'failed') throw new Error('Check or close the saved token payment before starting another.')
      if (readNativePending(window.localStorage) || readDirectSolanaPending(window.localStorage) ||
          readDirectEvmPending(window.localStorage) || directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) {
        throw new Error('Resolve the earlier wallet payment before starting another.')
      }
      const input = newDirectEvmTokenPaymentInput(network, payer.address, merchant, amount, tokenAddress)
      await assertCurrent(payer, { network, tokenAddress, merchant: merchant.trim(), amount: amount.trim() })
      const prepared = await prepareDirectEvmTokenPayment(rpc, input, deployment)
      await assertCurrent(payer, { network, tokenAddress: prepared.input.tokenAddress, merchant: prepared.input.merchant, amount: prepared.input.amount })
      await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another wallet transaction is starting. Check its status and try again.')
        if (readNativePending(window.localStorage) || readDirectSolanaPending(window.localStorage) ||
            readDirectEvmPending(window.localStorage) || directEvmTokenPaymentBlocksNewTransactions(window.localStorage)) {
          throw new Error('Resolve the earlier wallet payment before starting another.')
        }
        const saved = createDirectEvmTokenPending(input, deployment, prepared)
        saveDirectEvmTokenPending(window.localStorage, saved)
        setPending(saved)
        setReview(prepared)
        setStatus('pending')
        setHash('')
        window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
      })
    })
  }

  async function prepareSavedPayment(saved: DirectEvmTokenPaymentPending) {
    if (!deployment || deployment.router.toLowerCase() !== saved.router.toLowerCase()) throw new Error('The verified checkout router is unavailable.')
    if (saved.deadline <= Math.floor(Date.now() / 1000)) throw new Error('This review expired. Close it and start a fresh payment review.')
    const input = { network: saved.network, payer: saved.payer, merchant: saved.merchant, amount: formatDirectEvmTokenAmount(BigInt(saved.principal), saved.decimals),
      tokenAddress: saved.tokenAddress, orderId: saved.orderId, deadline: saved.deadline }
    const prepared = await prepareDirectEvmTokenPayment(rpc, input, deployment)
    if (prepared.total.toString() !== saved.total || prepared.token.symbol !== saved.symbol || prepared.token.decimals !== saved.decimals) {
      throw new Error('The saved token terms changed. Do not submit another payment.')
    }
    setReview(prepared)
    return prepared
  }

  async function refresh(saved: DirectEvmTokenPaymentPending, suppliedHash?: string) {
    const native = readNativePending(window.localStorage)
    if (!native || native.id !== saved.nativePendingId || !matchesDirectEvmTokenNativePending(saved, native)) {
      throw new Error('The saved wallet transaction does not match this token payment. Do not send another transaction.')
    }
    const result: NativeObservation = await observeNativeTransfer(rpc, native, suppliedHash)
    const persisted = await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, lock =>
      lock && persistNativeObservation(window.localStorage, result))
    if (persisted === null) throw new Error('A wallet transaction is being submitted. Check again shortly.')
    if (!persisted) return
    setActualFee(result.actualFeeUnits)
    if (result.pending.reference) { setHash(result.pending.reference); setRecoveryHash('') }
    if (result.status === 'pending' || result.status === 'expired-unverified') { setStatus(result.status); return }
    if (result.status === 'failed') {
      const failed = await navigator.locks.request(walletTransactionSubmitLockKey, () =>
        finalizeDirectEvmTokenPending(window.localStorage, saved, native.id, 'failed', result.pending.reference ?? saved.transactionHash))
      setPending(failed); setStatus('failed')
      window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
      return
    }

    if (saved.stage === 'pay') {
      const currentDeployment = directEvmRouterConfig(saved.network)
      if (!currentDeployment || currentDeployment.router.toLowerCase() !== saved.router.toLowerCase()) throw new Error('The verified checkout router is unavailable for receipt verification.')
      await verifyDirectEvmSettlement(rpc, currentDeployment, saved, result.pending.reference!, saved.tokenAddress)
      const complete = await navigator.locks.request(walletTransactionSubmitLockKey, () =>
        finalizeDirectEvmTokenPending(window.localStorage, saved, native.id, 'confirmed', result.pending.reference!))
      setPending(complete); setStatus('confirmed')
      window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
      return
    }

    const expectedAllowance = saved.stage === 'reset-approval' ? 0n : BigInt(saved.total)
    await verifyDirectEvmTokenApproval(rpc, saved, result.pending.reference!, expectedAllowance)
    await navigator.locks.request(walletTransactionSubmitLockKey, () => clearNativePending(window.localStorage, native.id))
    const next = updateDirectEvmTokenPending(saved, saved.stage === 'reset-approval' ? 'review' : 'payment-ready', null)
    saveDirectEvmTokenPending(window.localStorage, next)
    setPending(next); setStatus('pending')
    window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
    if (next.stage === 'review' || next.stage === 'payment-ready') await prepareSavedPayment(next)
  }

  useEffect(() => {
    if (!pending || busy || status !== 'pending' || !['reset-approval', 'approve', 'pay'].includes(pending.stage)) return
    const timer = window.setTimeout(() => {
      if (!operation.current) void run(async () => { await refresh(pending) })
    }, 5_000)
    return () => window.clearTimeout(timer)
  }, [busy, pending, status, rpc])

  function submit() {
    if (!currentReview || !payer || !deployment || !pending || !['reset-approval', 'approve', 'pay'].includes(currentReview.action)) return
    const savedReview = currentReview, savedPayer = payer, savedDeployment = deployment, savedPayment = pending
    const signingPassphrase = localWalletUnlocked ? undefined : passphrase || undefined
    void run(async () => {
      if (!navigator.locks) throw new Error('This browser cannot safely lock wallet transactions. Use a supported browser window.')
      await navigator.locks.request(walletTransactionSubmitLockKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another wallet transaction is starting. Check its status and try again.')
        if (readNativePending(window.localStorage) || readDirectSolanaPending(window.localStorage)) throw new Error('Resolve the earlier wallet transaction before starting another.')
        const currentPayment = readDirectEvmTokenPending(window.localStorage)
        if (!currentPayment || currentPayment.id !== savedPayment.id || currentPayment.stage !== savedPayment.stage ||
            currentPayment.nativePendingId !== savedPayment.nativePendingId) {
          throw new Error('The saved token payment changed in another wallet window. Review its current status before continuing.')
        }
        if (savedReview.input.deadline <= Math.floor(Date.now() / 1000)) throw new Error('The review expired. Prepare the payment again.')
        await assertCurrent(savedPayer, { network: savedReview.input.network, tokenAddress: savedReview.input.tokenAddress,
          merchant: savedReview.input.merchant, amount: savedReview.input.amount })
        await assertDirectEvmRouter(rpc, savedDeployment)
        const fresh = await prepareDirectEvmTokenPayment(rpc, savedReview.input, savedDeployment)
        if (fresh.action !== savedReview.action || fresh.total !== savedReview.total || fresh.allowance !== savedReview.allowance ||
            fresh.nativeReview.nonce !== savedReview.nativeReview.nonce || fresh.nativeReview.gas !== savedReview.nativeReview.gas ||
            fresh.nativeReview.intent.data !== savedReview.nativeReview.intent.data || !sameFee(fresh.nativeReview.fee, savedReview.nativeReview.fee)) {
          throw new Error('The token approval, network fee, or wallet changed. Review the latest payment again.')
        }
        let current = updateDirectEvmTokenPending(savedPayment, savedReview.action, null)
        saveDirectEvmTokenPending(window.localStorage, current)
        const externalEvm = savedPayer.external?.chain === 'evm'
          ? (method: string, params: unknown[]) => savedPayer.external!.chain === 'evm'
            ? savedPayer.external!.provider.request({ method, params }) : Promise.reject(new Error('Wallet changed.'))
          : undefined
        try {
          await submitNativeTransfer({
            rpc, review: savedReview.nativeReview, storage: window.localStorage,
            assertCurrent: () => assertCurrent(savedPayer, { network: savedReview.input.network, tokenAddress: savedReview.input.tokenAddress,
              merchant: savedReview.input.merchant, amount: savedReview.input.amount }),
            externalEvm,
            sign: async () => {
              if (!savedPayer.local) throw new Error('Choose a compatible wallet to approve this token payment.')
              const transaction = reviewedEvmTransfer(savedReview.nativeReview)
              const wire = await (await import('./lib/walletVault')).signNativeEvmTransaction(savedPayer.local, signingPassphrase, {
                to: transaction.to, value: BigInt(transaction.value), data: transaction.data, gasLimit: savedReview.nativeReview.gas,
                ...evmFeeTransactionFields(savedReview.nativeReview.fee), chainId: chainNumber(savedReview.input.network), nonce: savedReview.nativeReview.nonce,
              })
              return { wire, reference: reviewedEvmReference(savedReview.nativeReview, wire) }
            },
            onPending: nativePending => {
              current = updateDirectEvmTokenPending(current, savedReview.action, nativePending.id)
              saveDirectEvmTokenPending(window.localStorage, current)
              setPending(current); setHash(nativePending.reference ?? ''); setStatus('pending')
              window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
            },
            onWalletHandoff: (nativePending, outcome) => {
              void outcome.then(async result => {
                const submitted = recordWalletHandoff(window.localStorage, nativePending, result)
                if (!submitted) {
                  clearDirectEvmTokenPending(window.localStorage, current.id)
                  setPending(null); setReview(null); setHash('')
                  window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
                  return
                }
                current = updateDirectEvmTokenPending(current, savedReview.action, submitted.id)
                saveDirectEvmTokenPending(window.localStorage, current)
                setPending(current); setHash(submitted.reference ?? ''); setReview(null)
                window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
              }).catch(() => {})
            },
          })
        } catch (reason) {
          const native = readNativePending(window.localStorage)
          if (native?.chain === 'evm' && native.network === savedReview.input.network && native.from.toLowerCase() === savedReview.input.payer.toLowerCase() &&
              native.to.toLowerCase() === savedReview.nativeReview.intent.to.toLowerCase() && native.units === '0' && native.data === savedReview.nativeReview.intent.data) {
            current = updateDirectEvmTokenPending(current, savedReview.action, native.id)
            saveDirectEvmTokenPending(window.localStorage, current)
            setPending(current); setHash(native.reference ?? ''); setReview(null)
            window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
          } else {
            const ready = updateDirectEvmTokenPending(current, savedPayment.stage === 'payment-ready' ? 'payment-ready' : 'review', null)
            saveDirectEvmTokenPending(window.localStorage, ready)
            setPending(ready)
          }
          throw reason
        }
        setReview(null); setPassphrase('')
      })
    })
  }

  async function clearFlow() {
    if (!pending || (status !== 'confirmed' && status !== 'failed' && pending.nativePendingId !== null)) return
    await navigator.locks.request(walletTransactionSubmitLockKey, () => {
      const native = readNativePending(window.localStorage)
      if (native?.id === pending.nativePendingId) clearNativePending(window.localStorage, native.id)
      clearDirectEvmTokenPending(window.localStorage, pending.id)
    })
    window.dispatchEvent(new Event(directEvmTokenPaymentPendingKey))
    setPending(null); setReview(null); setHash(''); setStatus('pending'); setMerchant(''); setAmount(''); setPassphrase('')
  }

  const actionText = currentReview?.action === 'reset-approval' ? 'Reset existing approval'
    : currentReview?.action === 'approve' ? 'Approve exact amount'
      : 'Pay merchant and PDAO fee'
  const actionNote = currentReview?.action === 'reset-approval'
    ? 'Your wallet has a different token allowance. Reset it before setting the exact amount for this payment.'
    : currentReview?.action === 'approve' ? 'Your wallet will approve only the total shown for this payment.'
      : currentReview?.action === 'pay' ? 'The exact token approval is ready. The merchant payment and PDAO fee settle together.' : ''

  return <section className="direct-merchant-payment payment-step" aria-label="EVM token payment">
    <div className="direct-payment-heading"><div><span className="small-label">EVM MAINNET</span><h3>Pay with a token</h3></div></div>
    <p>Choose an accepted token. The merchant amount and 10% PDAO fee are paid together.</p>
    {!available.length && !pending && <div className="direct-payment-review" role="status"><b>Token checkout is being prepared</b><span>It will open after a router is deployed and its accepted tokens are verified.</span></div>}
    {available.length > 0 && (!pending || pending.stage === 'review' || pending.stage === 'payment-ready') && <>
      <label className="direct-payment-field">Network<select value={network} disabled={busy || Boolean(review) || Boolean(pending)} onChange={event => {
        const next = event.target.value as DirectEvmNetwork
        setNetwork(next); setTokenAddress(directEvmRouterConfig(next)?.allowedTokens[0]?.address ?? ''); setPayerId(''); invalidate()
      }}>
        {available.map(item => <option key={item} value={item}>{networkLabels[item]}</option>)}
      </select></label>
      <label className="direct-payment-field">Token<select value={tokenAddress} disabled={busy || Boolean(review) || Boolean(pending)} onChange={event => { setTokenAddress(event.target.value); invalidate() }}>
        {tokens.map(item => <option key={item.address} value={item.address}>{item.symbol}</option>)}
      </select></label>
      {payers.length === 0 ? <div className="wallet-needed"><span>Create or connect an EVM wallet on {network ? networkLabels[network] : 'a supported network'}.</span><button type="button" className="text-action" onClick={onOpenWallets}>Open wallets</button></div>
        : <label className="direct-payment-field">Pay from<select value={payer?.id ?? ''} disabled={busy || Boolean(pending)} onChange={event => { setPayerId(event.target.value); invalidate() }}>
          {payers.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select></label>}
      <label className="direct-payment-field">Merchant address<input autoComplete="off" spellCheck={false} maxLength={42} value={merchant} disabled={busy || Boolean(review) || Boolean(pending)} onChange={event => { setMerchant(event.target.value); invalidate() }} placeholder="Paste the merchant’s EVM address" /></label>
      <label className="direct-payment-field">Amount ({tokens.find(item => item.address.toLowerCase() === tokenAddress.toLowerCase())?.symbol ?? 'token'})<input inputMode="decimal" maxLength={100} value={amount} disabled={busy || Boolean(review) || Boolean(pending)} onChange={event => { setAmount(event.target.value); invalidate() }} placeholder="0.00" /></label>
      {currentReview ? <div className="direct-payment-review" aria-live="polite">
        <b>{currentReview.action === 'pay' ? 'Review payment' : currentReview.action === 'approve' ? 'Review token approval' : 'Review allowance reset'}</b>
        <span>Network <strong>{network ? networkLabels[network] : ''} Mainnet</strong></span>
        <span>Merchant receives <strong>{formatDirectEvmTokenAmount(currentReview.principal, currentReview.token.decimals)} {currentReview.token.symbol}</strong></span>
        <span>PDAO fee · 10% <strong>{formatDirectEvmTokenAmount(currentReview.fee, currentReview.token.decimals)} {currentReview.token.symbol}</strong></span>
        {currentReview.input.merchant.toLowerCase() === PDAO_EVM_DIRECT_PAYMENT_TREASURY.toLowerCase() &&
          <span>The PDAO treasury receives the principal and fee together.</span>}
        <span className="direct-payment-total">Total token amount <strong>{formatDirectEvmTokenAmount(currentReview.total, currentReview.token.decimals)} {currentReview.token.symbol}</strong></span>
        <span>Network fee (estimate) <strong>{formatDirectEvmTokenAmount(currentReview.nativeReview.feeUnits, 18)} ETH</strong></span>
        <span>Merchant address <strong>{short(currentReview.input.merchant)}</strong></span>
        <details className="direct-payment-more"><summary>Payment details</summary>
          <span>Paying wallet <strong>{short(currentReview.input.payer)}</strong></span>
        </details>
        {actionNote && <p>{actionNote}</p>}
        {payer?.local && !localWalletUnlocked && <label className="direct-payment-field">Unlock using your current wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Current wallet passphrase" /></label>}
        {payer?.local && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Review the amount and tap “{actionText}” to sign this step.</p>}
        <button type="button" className="button-primary" disabled={busy || (Boolean(payer?.local) && !localWalletUnlocked && !passphrase)} onClick={submit}>{busy ? 'Waiting for wallet…' : actionText} <ArrowUpRight size={15} /></button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(clearFlow)}>Cancel review</button>
      </div> : pending
        ? <button type="button" className="button-secondary direct-payment-prepare" disabled={busy} onClick={() => void run(async () => { await prepareSavedPayment(pending) })}>Review saved payment <ArrowRight size={15} /></button>
        : <button type="button" className="button-primary direct-payment-prepare" disabled={busy || !payer || !tokenAddress || !merchant.trim() || !amount.trim()} onClick={startReview}>{busy ? 'Preparing review…' : 'Review payment'} <ArrowRight size={15} /></button>}
    </>}
    {pending && <div className="direct-payment-review" role="status" aria-live="polite">
      <b>{status === 'confirmed' ? 'Payment confirmed' : status === 'failed' ? 'Transaction failed' : status === 'expired-unverified' ? 'Payment status needs checking' :
        pending.stage === 'reset-approval' ? 'Resetting previous token approval · confirming' : pending.stage === 'approve' ? 'Token approval · confirming' : pending.stage === 'payment-ready' ? 'Approval confirmed · payment ready' :
          pending.stage === 'pay' ? 'Payment submitted · confirming' : 'Review the saved payment to continue'}</b>
      <span>{formatDirectEvmTokenAmount(BigInt(pending.principal), pending.decimals)} {pending.symbol} to {short(pending.merchant)}</span>
      <span>PDAO fee · 10% <strong>{formatDirectEvmTokenAmount(BigInt(pending.fee), pending.decimals)} {pending.symbol}</strong></span>
      {actualFee !== undefined && <span>Network fee paid <strong>{formatDirectEvmTokenAmount(actualFee, 18)} ETH</strong></span>}
      {hash && <>{explorers[pending.network] && <a href={`${explorers[pending.network]}${hash}`} target="_blank" rel="noreferrer">View on block explorer <ExternalLink size={13} /></a>}<span>Transaction <strong>{short(hash)}</strong></span></>}
      {pending.stage === 'payment-ready' && <p>The exact token amount is approved. Review and confirm the merchant payment to continue.</p>}
      {['reset-approval', 'approve', 'pay'].includes(pending.stage) && !hash && <>
        <p>If your wallet approved this step but its response was lost, enter the transaction hash to check the same step.</p>
        <label className="direct-payment-field">Transaction hash<input autoComplete="off" spellCheck={false} maxLength={66} value={recoveryHash} onChange={event => setRecoveryHash(event.target.value)} placeholder="0x…" /></label>
        <button type="button" className="button-secondary" disabled={busy || !/^0x[\da-f]{64}$/i.test(recoveryHash.trim())} onClick={() => void run(async () => { await refresh(pending, recoveryHash.trim()) })}>Check this transaction</button>
      </>}
      {['reset-approval', 'approve', 'pay'].includes(pending.stage) && <button type="button" className="text-action" disabled={busy} onClick={() => void run(async () => { await refresh(pending) })}>{busy ? 'Checking…' : 'Check transaction status'}</button>}
      {status === 'expired-unverified' && <p>The network has not confirmed this transaction. Check it before trying again.</p>}
      {(status === 'confirmed' || status === 'failed' || (pending.nativePendingId === null && ['review', 'payment-ready'].includes(pending.stage))) && <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(clearFlow)}>{status === 'confirmed' || status === 'failed' ? 'Start another payment' : 'Close saved payment'}</button>}
    </div>}
    {error && <p className="form-error payment-user-error" role="alert">{error}</p>}
  </section>
}
