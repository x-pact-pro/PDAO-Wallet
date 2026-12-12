import { LocalWalletSetup } from './LocalWalletSetup'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import type { FormEvent } from 'react'
import { ArrowDownUp, ChevronDown, SlidersHorizontal } from 'lucide-react'
import { getCatalogTradeToken, NATIVE_SOL_ADDRESS, TradeTokenPicker, type TradeToken } from './TradeTokenPicker'
import { TokenArtwork } from './TokenDiscovery'
import { useSwapBalance } from './useSwapBalance'
import { StandardEvents, type StandardEventsFeature } from '@wallet-standard/features'
import { canSignMainnetSwap, signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import type { JupiterChainState, JupiterReceipt } from './lib/jupiterOrder'
import { SwapReceiptDetails } from './SwapReceiptDetails'
import { SwapRecoveryHistory, UnresolvedSwapChoice } from './SwapRecoveryHistory'
import { pumpReceiptKey } from './lib/swapReceiptHistory'
import { parseLaunchTokenInput } from './lib/launchTokenInput'
import { PUMP_MAX_SLIPPAGE_BPS, PUMP_SLIPPAGE_BPS, type PumpAmount, type PumpQuote, type PumpSelection, type PumpSlippageBps } from './lib/pumpCurve'
import { createJupiterTradeRpc, type JupiterTradeRpc } from './lib/jupiterTradeRpc'
import { createPumpTradeAdapter, describePumpPriceReview, withPumpTradeLock } from './lib/pumpTrade'
import { DEFAULT_SWAP_SLIPPAGE_BPS } from './lib/swapAmounts'
import { tradePriceSummary } from './lib/executionPrice'
import { tradeUserMessage } from './lib/tradeUserMessage'
import type { PreparedSolanaTransaction, WalletRecord } from './lib/walletVault'
import './PumpTradeDesk.css'

type ExternalWallet = Extract<ConnectedExternalWallet, { chain: 'solana' }>
type TradeWallet = {
  id: string
  name: string
  address: string
} & ({ external: ExternalWallet; local?: never } | { local: WalletRecord; external?: never })

export type PumpTradeSelection = PumpSelection
export type Amount = PumpAmount
export type PumpDeskQuote = PumpQuote

type PumpTradeAdapter = {
  quote(selection: PumpTradeSelection, signal: AbortSignal): Promise<PumpDeskQuote>
  execute(quote: PumpDeskQuote, options: {
    signal: AbortSignal
    assertCurrent(): void
    sign(transaction: PreparedSolanaTransaction): Promise<string>
    onReceipt(receipt: JupiterReceipt): void
    acknowledgedSignature?: string
  }): Promise<void>
  readReceipt(): JupiterReceipt | null
  readStatus(receipt: JupiterReceipt): Promise<JupiterChainState>
}

export type PumpTradeDeskProps = {
  connectedWallets: readonly ConnectedExternalWallet[]
  onOpenWallets: () => void
  onOpenRoutedSwap?: (mint: string, side: 'buy' | 'sell', draft: { amount: string; slippageMode: 'auto' | 'manual'; slippageBps?: PumpSlippageBps }) => void
  onReviewQuote?: (summary: string, signal: AbortSignal) => Promise<{ answer: string }>
  onSignIn?: () => void
}

function sameWallet(left: TradeWallet | undefined, right: TradeWallet | undefined) {
  return left?.id === right?.id && left?.address === right?.address && left?.local?.ciphertext === right?.local?.ciphertext
    && left?.external?.wallet === right?.external?.wallet && left?.external?.account === right?.external?.account
}

function formatAmount({ units, decimals, asset }: Amount) {
  const scale = 10n ** BigInt(decimals)
  const fraction = (units % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${units / scale}${fraction ? `.${fraction}` : ''} ${asset === 'token' ? 'tokens' : 'SOL'}`
}

const chainLabel: Record<JupiterChainState, string> = {
  pending: 'Waiting for confirmation',
  confirmed: 'Swap confirmed',
  finalized: 'Swap complete',
  failed: 'Swap failed. Network fees may still apply.',
  expired: 'Swap outcome is unconfirmed. Check activity before trying again.',
  unavailable: 'Could not check the swap yet',
}

const isTerminal = (status: JupiterChainState) => ['finalized', 'failed', 'expired'].includes(status)
const errorMessage = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback

export function pumpTradeReviewCurrent(quote: PumpDeskQuote, selection: PumpTradeSelection, now: number) {
  const quoteMode = quote.selection.slippageMode ?? 'manual'
  const selectionMode = selection.slippageMode ?? 'manual'
  const toleranceMatches = quoteMode === selectionMode && (quoteMode === 'auto'
    ? quote.selection.slippageBps === undefined && selection.slippageBps === undefined
    : quote.slippageBps === (quote.selection.slippageBps ?? PUMP_SLIPPAGE_BPS)
      && quote.slippageBps === (selection.slippageBps ?? PUMP_SLIPPAGE_BPS))
  return now < quote.expiresAt && quote.selection.mint === selection.mint && quote.selection.payer === selection.payer
    && quote.selection.side === selection.side && quote.selection.amount === selection.amount
    && toleranceMatches
}

export function PumpTradeQuoteDetails({ quote, expired }: { quote: PumpDeskQuote; expired: boolean }) {
  const price = tradePriceSummary(describePumpPriceReview(quote))
  return <>
    <h3>Review transaction</h3>
    {expired && <p role="alert">This quote expired. Request a fresh quote.</p>}
    <dl>
      <dt>{quote.selection.side === 'buy' ? 'SOL spend budget' : 'Tokens to sell'}</dt><dd>{formatAmount(quote.input)}</dd>
      <dt>Expected output</dt><dd>{formatAmount(quote.output)}</dd>
      <dt>Minimum received</dt><dd>{formatAmount(quote.minimum)}</dd>
      <dt>Price impact</dt><dd>{(quote.priceImpactBps / 100).toFixed(2)}%</dd>
      {quote.fees.map(fee => <Fee key={fee.label} fee={fee} />)}
    </dl>
    <details className="pump-advanced-review"><summary>More swap details</summary><dl>
      <dt>Route</dt><dd>{quote.route}</dd>
      <dt>Token address</dt><dd><code dir="ltr">{quote.selection.mint}</code></dd>
      <dt>Wallet address</dt><dd><code dir="ltr">{quote.selection.payer}</code></dd>
      <dt>Expected price</dt><dd><bdi dir="ltr">{price.quoted} {price.direction}</bdi></dd>
      <dt>Minimum price</dt><dd><bdi dir="ltr">{price.minimum} {price.direction}</bdi></dd>
      <dt>Price protection</dt><dd>{quote.selection.slippageMode === 'auto'
        ? `${(quote.slippageBps / 100).toFixed(2)}% · Automatic`
        : `${(quote.slippageBps / 100).toFixed(2)}% · Custom`}</dd>
      <dt>Quote expires</dt><dd><time dateTime={new Date(quote.expiresAt).toISOString()}>{new Date(quote.expiresAt).toLocaleTimeString()}</time></dd>
    </dl></details>
  </>
}

function Fee({ fee }: { fee: PumpDeskQuote['fees'][number] }) {
  return <><dt>{fee.label}</dt><dd>{formatAmount(fee.amount)}</dd></>
}

export default function PumpTradeDesk(props: PumpTradeDeskProps) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const tradeRpc = useMemo(
    () => createJupiterTradeRpc(options => getAccessTokenSilently(options), globalThis.window?.PDAO_CONFIG?.walletApi, true),
    [getAccessTokenSilently],
  )
  const adapter = useMemo(
    () => createPumpTradeAdapter(tradeRpc.connection(), () => globalThis.localStorage, withPumpTradeLock),
    [tradeRpc],
  )
  return <PumpTradeDeskView {...props} adapter={adapter} tradeRpc={tradeRpc} authenticated={isAuthenticated} />
}

export function PumpTradeDeskView({ connectedWallets, onOpenWallets, onOpenRoutedSwap, onReviewQuote, onSignIn,
  adapter, tradeRpc, authenticated }: PumpTradeDeskProps & {
  adapter: PumpTradeAdapter
  tradeRpc?: JupiterTradeRpc
  authenticated?: boolean
}) {
  const titleId = useId()
  const [tokenInput, setTokenInput] = useState('')
  const [picker, setPicker] = useState<'pay' | 'receive' | null>(null)
  const [pickedToken, setPickedToken] = useState<TradeToken>()
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('')
  const [slippageMode, setSlippageMode] = useState<'auto' | 'manual'>('auto')
  const [slippageBps, setSlippageBps] = useState<PumpSlippageBps>(DEFAULT_SWAP_SLIPPAGE_BPS)
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [review, setReview] = useState<{ quote: PumpDeskQuote; revision: number } | null>(null)
  const [expired, setExpired] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'quote' | 'execute' | null>(null)
  const [observation, setObservation] = useState<{ receipt: JupiterReceipt; status: JupiterChainState } | null>(null)
  const [receiptReady, setReceiptReady] = useState(false)
  const [acknowledgedSignature, setAcknowledgedSignature] = useState<string>()
  const [receiptCheck, setReceiptCheck] = useState(0)
  const [analysis, setAnalysis] = useState<{ text: string; error: boolean } | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const operation = useRef<{ controller: AbortController; kind: 'quote' | 'execute' } | null>(null)
  const reviewRequest = useRef<AbortController | null>(null)
  const revision = useRef(0)
  const mounted = useRef(false)
  const wallets = useMemo<TradeWallet[]>(() => [
    ...localWallets.filter(wallet => wallet.solanaAddress).map(wallet => ({ id: `local:${wallet.id}`, name: 'PDAO Wallet', address: wallet.solanaAddress, local: wallet })),
    ...connectedWallets.filter(canSignMainnetSwap).map(wallet =>
      ({ id: `external:${wallet.id}`, name: wallet.name, address: wallet.address, external: wallet })),
  ], [connectedWallets, localWallets])
  const wallet = wallets.find(option => option.id === walletId)
  const balance = useSwapBalance(wallet?.address ?? '', side === 'buy' ? NATIVE_SOL_ADDRESS : tokenInput, undefined, 0, undefined, tradeRpc)
  const activeWallet = useRef(wallet)
  const receipt = observation?.receipt
  const pending = Boolean(observation && !['finalized', 'failed'].includes(observation.status) &&
    !(observation.status === 'expired' && acknowledgedSignature === observation.receipt.signature))

  useEffect(() => {
    if (!wallet?.local) {
      setLocalWalletUnlocked(false)
      return
    }
    setLocalWalletUnlocked(false)
    setPassphrase('')
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(wallet.local!.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [wallet?.local?.id])

  function clearReview() {
    revision.current++
    const current = operation.current
    current?.controller.abort()
    if (current?.kind === 'quote') {
      operation.current = null
      setBusy(null)
    }
    cancelAnalysis()
    setReview(null)
    setExpired(false)
    setAnalysis(null)
  }

  function cancelAnalysis() {
    reviewRequest.current?.abort()
    reviewRequest.current = null
    setAnalyzing(false)
  }

  useEffect(() => {
    const controller = new AbortController()
    void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(records => {
      if (!controller.signal.aborted) {
        setLocalWallets(records)
        const solanaRecords = records.filter(record => record.solanaAddress)
        if (solanaRecords.length === 1) setWalletId(id => id || `local:${solanaRecords[0].id}`)
      }
    }).catch(() => { /* Connected wallets remain available if local storage cannot be opened. */ })
    return () => controller.abort()
  }, [])

  useLayoutEffect(() => {
    if (!sameWallet(activeWallet.current, wallet)) {
      clearReview()
      setPassphrase('')
    }
    activeWallet.current = wallet
    const provider = wallet?.external?.wallet
    const events = provider?.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents] | undefined
    return events?.on('change', ({ accounts, chains, features }) => {
      if (accounts || chains || features) {
        clearReview()
        setPassphrase('')
      }
    })
  }, [wallet])

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      revision.current++
      operation.current?.controller.abort()
      reviewRequest.current?.abort()
    }
  }, [])

  useEffect(() => {
    function loadReceipt() {
      try {
        const stored = adapter.readReceipt()
        setObservation(previous => previous?.receipt.signature === stored?.signature
          ? previous : stored && { receipt: stored, status: 'pending' })
        setReceiptReady(true)
      } catch {
        setReceiptReady(false)
        setError('Transaction recovery is unavailable. Trading is paused.')
      }
    }
    loadReceipt()
    window.addEventListener('storage', loadReceipt)
    return () => window.removeEventListener('storage', loadReceipt)
  }, [adapter])

  useEffect(() => {
    if (!receipt) return
    let active = true
    let timer: number | undefined
    async function observe(current: JupiterReceipt) {
      const status = await adapter.readStatus(current).catch((): JupiterChainState => 'unavailable')
      if (!active) return
      setObservation(previous => previous?.receipt.signature === current.signature ? { receipt: current, status } : previous)
      if (!isTerminal(status)) timer = window.setTimeout(() => void observe(current), 4_000)
    }
    void observe(receipt)
    return () => { active = false; window.clearTimeout(timer) }
  }, [adapter, receipt, receiptCheck])

  useEffect(() => {
    if (!review) return
    const timer = window.setTimeout(() => {
      setExpired(true)
      setPassphrase('')
      cancelAnalysis()
    }, Math.max(0, review.quote.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [review])

  function edit() {
    clearReview()
    setPassphrase('')
    setError('')
  }

  async function run(kind: NonNullable<typeof busy>, task: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return
    const controller = new AbortController()
    const current = { controller, kind }
    operation.current = current
    setBusy(kind)
    setError('')
    try { await task(controller.signal) }
    catch (reason) {
      if (!controller.signal.aborted) {
        if (reason instanceof Error && reason.message.includes('Unlock this wallet')) setLocalWalletUnlocked(false)
        setError(errorMessage(reason, 'The transaction could not proceed.'))
      }
    }
    finally {
      if (operation.current === current) {
        operation.current = null
        if (mounted.current) setBusy(null)
      }
    }
  }

  function requestQuote(event: FormEvent) {
    event.preventDefault()
    if (busy || pending || !receiptReady || !wallet) return
    if (authenticated === false) {
      setError('Sign in to continue with this Solana trade.')
      return
    }
    edit()
    const identity = parseLaunchTokenInput(tokenInput)
    if (!identity) { setError('Enter a Solana token mint or a supported Pump.fun or GMGN token link.'); return }
    const exactAmount = amount.trim()
    if (!/^\d{1,20}(\.\d{1,18})?$/.test(exactAmount) || !/[1-9]/.test(exactAmount)) {
      setError('Enter a positive decimal amount.')
      return
    }
    const startRevision = revision.current
    const selection = { mint: identity.mint, side, amount: exactAmount, payer: wallet.address, slippageMode,
      ...(slippageMode === 'manual' ? { slippageBps } : {}) }
    void run('quote', async signal => {
      const quote = await adapter.quote(selection, signal)
      signal.throwIfAborted()
      if (revision.current !== startRevision || !sameWallet(wallet, activeWallet.current)) return
      if (!pumpTradeReviewCurrent(quote, selection, Date.now())) throw new Error('The quote expired or its details changed. Request a fresh quote.')
      setReview({ quote, revision: startRevision })
    })
  }

  function execute() {
    if (!review || !wallet || expired || busy || pending || !receiptReady || (wallet.local && !localWalletUnlocked)) return
    const { quote, revision: reviewRevision } = review
    const localPassphrase = passphrase
    cancelAnalysis()
    void run('execute', async signal => {
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (revision.current !== reviewRevision || !sameWallet(wallet, activeWallet.current) ||
            (wallet.external && !canSignMainnetSwap(wallet.external)) ||
            !pumpTradeReviewCurrent(quote, { mint: parseLaunchTokenInput(tokenInput)?.mint ?? '', side, amount: amount.trim(), payer: wallet.address,
              slippageMode, ...(slippageMode === 'manual' ? { slippageBps } : {}) }, Date.now())) {
          throw new Error('This quote expired or the signing wallet changed. Request a fresh quote.')
        }
      }
      try {
        assertCurrent()
        await adapter.execute(quote, {
          signal,
          acknowledgedSignature: acknowledgedSignature === receipt?.signature ? acknowledgedSignature : undefined,
          assertCurrent,
          async sign(prepared) {
            assertCurrent()
            if (wallet.external) return signWithExternalSolanaWallet(wallet.external, prepared)
            const { listWallets, signPreparedSolanaTransaction } = await import('./lib/walletVault')
            const latest = (await listWallets()).find(record => record.id === wallet.local.id)
            assertCurrent()
            if (latest?.ciphertext !== wallet.local.ciphertext || latest.solanaAddress !== wallet.address) {
              throw new Error('The local signing wallet changed. Open Wallets and select it again.')
            }
            if (localPassphrase) {
              await (await import('./lib/walletVault')).unlockWallet(latest, localPassphrase)
              setPassphrase('')
            }
            const signed = await signPreparedSolanaTransaction(latest, undefined, prepared, wallet.address)
            setLocalWalletUnlocked(true)
            return signed
          },
          onReceipt(next) { if (mounted.current) setObservation({ receipt: next, status: 'pending' }) },
        })
      } finally {
        if (signal.aborted) setPassphrase('')
        if (mounted.current) {
          setReview(null)
          setAnalysis(null)
        }
      }
    })
  }

  async function askAboutQuote() {
    if (!review || !onReviewQuote || expired || Date.now() >= review.quote.expiresAt || reviewRequest.current) return
    const { quote } = review
    const controller = new AbortController()
    reviewRequest.current = controller
    setAnalyzing(true)
    setAnalysis(null)
    try {
      const summary = [
        `Review this user-selected Solana spot ${quote.selection.side} for mint ${quote.selection.mint} using ${quote.route}.`,
        `Input: ${formatAmount(quote.input)}. Expected: ${formatAmount(quote.output)}. Minimum received: ${formatAmount(quote.minimum)}. Slippage: ${quote.slippageBps / 100}%.`,
        ...quote.fees.map(fee => `${fee.label}: ${formatAmount(fee.amount)}.`),
        `Quote expiry: ${new Date(quote.expiresAt).toISOString()}. Discuss freshness, liquidity and risks without approving or executing a trade.`,
      ].join(' ')
      const result = await onReviewQuote(summary, controller.signal)
      if (!controller.signal.aborted) setAnalysis({ text: result.answer, error: false })
    } catch {
      if (!controller.signal.aborted) setAnalysis({ text: 'Quote review unavailable. You can still review the amounts and fees above.', error: true })
    } finally {
      if (reviewRequest.current === controller) {
        reviewRequest.current = null
        if (mounted.current) setAnalyzing(false)
      }
    }
  }

  const inputsLocked = busy === 'execute' || pending
  const routedMint = onOpenRoutedSwap ? parseLaunchTokenInput(tokenInput)?.mint : undefined
  const approvedReview = review && review.revision === revision.current ? review.quote : null
  const sol = getCatalogTradeToken('solana', NATIVE_SOL_ADDRESS)!
  function choose(token: TradeToken) {
    setPicker(null)
    if (!picker || inputsLocked || token.chain !== 'solana') return
    const isSol = token.address === NATIVE_SOL_ADDRESS
    const nextSide = (picker === 'pay') === isSol ? 'buy' : 'sell'
    if (side === nextSide && (isSol || token.address === tokenInput)) return
    edit()
    setSide(nextSide)
    setAmount('')
    if (!isSol) { setTokenInput(token.address); setPickedToken(token) }
  }
  function pickerButton(leg: 'pay' | 'receive') {
    const token = ((leg === 'pay') === (side === 'buy')) ? sol : pickedToken
    const label = token?.symbol ?? 'Select token'
    return <button type="button" disabled={inputsLocked} className="swap-asset-button" aria-label={`Choose token to ${leg}, ${label}`} onClick={() => setPicker(leg)}>
      {token && <TokenArtwork address={token.address} image={token.image} label={label}/>}<span>{label}</span><ChevronDown size={16}/>
    </button>
  }
  return <section className="pump-trade-desk pump-market" aria-labelledby={titleId}>
    <header>
      <h2 id={titleId}>Trade on Pump.fun</h2>
    </header>
    {authenticated === false && <div className="pump-trade-summary" role="status">
      <p>Sign in to review and submit a Solana trade.</p>
      {onSignIn && <button type="button" className="button-secondary" onClick={onSignIn}>Sign in to trade</button>}
    </div>}
    {picker && <TradeTokenPicker title={`Select token to ${picker}`} chains={['solana']} onSelect={choose} onClose={() => setPicker(null)} />}
    <form onSubmit={requestQuote}>
      <div className="pump-market-legs">
        <div className="swap-leg"><span className="swap-leg-label">You pay</span><div className="swap-leg-row">
          <input aria-label={side === 'buy' ? 'Amount in SOL' : 'Amount in tokens'} value={amount} inputMode="decimal" maxLength={39} disabled={inputsLocked} placeholder="0"
            onChange={event => { edit(); setAmount(event.target.value) }} />{pickerButton('pay')}</div>
          {balance.balance !== null && <span className="swap-available">Balance {balance.balance} {side === 'buy' ? 'SOL' : pickedToken?.symbol}
            {balance.max && balance.max !== '0' && <button type="button" disabled={inputsLocked} onClick={() => { edit(); setAmount(balance.max!) }}>Max</button>}</span>}
        </div>
        <button type="button" className="swap-flip" disabled={inputsLocked} aria-label="Reverse assets" onClick={() => { edit(); setAmount(''); setSide(side === 'buy' ? 'sell' : 'buy') }}><ArrowDownUp size={20}/></button>
        <div className="swap-leg"><span className="swap-leg-label">You receive</span><div className="swap-leg-row">
          <output aria-label="Estimated amount">{approvedReview ? formatAmount(approvedReview.output) : '—'}</output>{pickerButton('receive')}
        </div></div>
      </div>
      {pickedToken && <details className="pump-advanced-review"><summary>Selected token details</summary><code dir="ltr">{pickedToken.address}</code></details>}
      <details className="swap-settings"><summary><SlidersHorizontal size={17}/><span>Swap settings</span>
        <small>{slippageMode === 'auto' ? 'Auto · PDAO policy' : `${(slippageBps / 100).toFixed(2)}% custom`}</small><ChevronDown size={16}/></summary>
        <fieldset className="pump-trade-wide pump-slippage-control" disabled={inputsLocked}>
          <legend>Price protection mode</legend>
          <label><input type="radio" name="pump-slippage-mode" value="auto" checked={slippageMode === 'auto'}
            onChange={() => { edit(); setSlippageMode('auto') }} /> Auto · PDAO policy</label>
          <label><input type="radio" name="pump-slippage-mode" value="manual" checked={slippageMode === 'manual'}
            onChange={() => { edit(); setSlippageMode('manual') }} /> Custom</label>
          {slippageMode === 'auto'
            ? <small>Auto uses the quoted Pump curve impact to recommend 0.50%–2.00%. This is PDAO policy, not a Pump.fun or Jupiter standard. It never widens after a failed quote. Review the exact minimum received before approval.</small>
            : <label className="pump-trade-wide">Custom price protection · {(slippageBps / 100).toFixed(2)}%
              <input type="range" min="0" max={PUMP_MAX_SLIPPAGE_BPS} step="1" aria-label="Pump price protection"
                aria-valuetext={`${(slippageBps / 100).toFixed(2)}%`} value={slippageBps}
                onChange={event => {
                  const value = Number(event.target.value)
                  if (!Number.isInteger(value) || value < 0 || value > PUMP_MAX_SLIPPAGE_BPS) return
                  edit()
                  setSlippageBps(value)
                }} />
              <small>Custom tolerance is capped at {(PUMP_MAX_SLIPPAGE_BPS / 100).toFixed(2)}%. Review the exact minimum output before approval.</small>
            </label>}
        </fieldset>
      </details>
        {wallets.length > 0 && <label className="pump-trade-wide">Pay from
          <select value={walletId} disabled={inputsLocked} onChange={event => { edit(); setWalletId(event.target.value) }}>
            <option value="">Select a Solana wallet</option>
            {wallets.map(option => <option key={option.id} value={option.id}>{option.name} · {option.address.slice(0, 6)}…{option.address.slice(-5)}</option>)}
          </select>
        </label>}
      <div className="pump-trade-actions">
        {wallet
          ? <button type="submit" className="button-secondary" disabled={Boolean(busy || pending || !receiptReady || authenticated === false)}>Get quote</button>
          : null}
        {!localWallets.length && !pending && !review && <LocalWalletSetup compact summary="Create, restore, or import a wallet" onConnect={onOpenWallets} onSaved={record => {
          edit()
          setLocalWallets(records => [...records, record])
          setWalletId(`local:${record.id}`)
        }} />}
        {busy === 'quote' && <button type="button" className="button-secondary" onClick={edit}>Cancel quote</button>}
        {routedMint && onOpenRoutedSwap && <button type="button" className="button-secondary" disabled={inputsLocked}
          onClick={() => { edit(); onOpenRoutedSwap(routedMint, side, {
            amount, slippageMode, ...(slippageMode === 'manual' ? { slippageBps } : {}),
          }) }}>Open in Swap</button>}
      </div>
    </form>
    {busy && <p role="status">{busy === 'quote' ? 'Fetching and inspecting quote…' : 'Checking the quote and waiting for wallet approval…'}</p>}
    {error && <div className="form-error swap-user-error" role="alert">
      <p>{tradeUserMessage(error)}</p><details><summary>More information</summary><code>{error}</code></details>
    </div>}
    {approvedReview && <section className="pump-trade-summary" aria-label="Trade review">
      <PumpTradeQuoteDetails quote={approvedReview} expired={expired} />
      {wallet?.local && !expired && !localWalletUnlocked && <div className="pump-wallet-unlock">
        <label>Unlock PDAO Wallet on this device
          <input type="password" autoComplete="current-password" value={passphrase} disabled={inputsLocked}
            onChange={event => setPassphrase(event.target.value)} placeholder="Wallet passphrase" />
        </label>
        <button type="button" className="button-secondary" disabled={inputsLocked || !passphrase} onClick={() => {
          const record = wallet.local!
          void import('./lib/walletVault').then(({ unlockWallet }) => unlockWallet(record, passphrase))
            .then(() => { setPassphrase(''); setLocalWalletUnlocked(true); setError('') })
            .catch(reason => setError(errorMessage(reason, 'Could not unlock this wallet on this device.')))
        }}>Unlock once</button>
        <small>Unlock stays in memory until five minutes of inactivity or page close. You still approve every trade here.</small>
      </div>}
      {wallet?.local && localWalletUnlocked && <p role="status">Wallet unlocked on this device. Approve each reviewed trade here.</p>}
      <div className="pump-trade-actions">
        <button type="button" className="button-primary" onClick={execute}
          disabled={Boolean(expired || busy || pending || !receiptReady || (wallet?.local && !localWalletUnlocked))}>{wallet?.local ? 'Approve & sign in PDAO Wallet' : `Confirm with ${wallet?.name ?? 'wallet'}`}</button>
        {onReviewQuote && <button type="button" className="button-secondary" onClick={() => void askAboutQuote()}
          disabled={Boolean(expired || busy || analyzing)}>{analyzing ? 'Reviewing…' : 'Ask PDAO to review'}</button>}
        <button type="button" className="button-secondary" onClick={edit} disabled={busy === 'execute'}>Discard quote</button>
      </div>
      {analysis && <p role={analysis.error ? 'alert' : 'status'} dir="auto">{analysis.text}</p>}
    </section>}
    {observation && receipt && <section className="pump-trade-summary" role="status">
      <h3>{chainLabel[observation.status]}</h3>
      <a href={`https://solscan.io/tx/${encodeURIComponent(receipt.signature)}`} target="_blank" rel="noopener noreferrer">View swap details</a>
      <details className="pump-receipt-reference"><summary>Transaction reference</summary><code dir="ltr">{receipt.signature}</code></details>
      {observation.status === 'expired' && <UnresolvedSwapChoice acknowledged={acknowledgedSignature === receipt.signature}
        onCheck={() => setReceiptCheck(value => value + 1)}
        onContinue={() => { edit(); setAcknowledgedSignature(receipt.signature) }} />}
      {(observation.status === 'finalized' || observation.status === 'failed') && <SwapReceiptDetails key={receipt.signature} receipt={receipt} tradeRpc={tradeRpc} />}
    </section>}
    <SwapRecoveryHistory storageKey={pumpReceiptKey} currentSignature={receipt?.signature} tradeRpc={tradeRpc} />
  </section>
}
