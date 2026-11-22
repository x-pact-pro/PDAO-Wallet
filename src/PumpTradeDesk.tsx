import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { StandardEvents, type StandardEventsFeature } from '@wallet-standard/features'
import { canSignMainnetSwap, signWithExternalSolanaWallet, type ConnectedExternalWallet } from './lib/externalWallets'
import type { JupiterChainState, JupiterReceipt } from './lib/jupiterOrder'
import { SwapReceiptDetails } from './SwapReceiptDetails'
import { parseLaunchTokenInput } from './lib/launchTokenInput'
import { PUMP_SLIPPAGE_BPS, type PumpAmount, type PumpQuote, type PumpSelection, type PumpSlippageBps } from './lib/pumpCurve'
import { describePumpPriceReview, pumpTradeAdapter } from './lib/pumpTrade'
import { tradePriceSummary } from './lib/executionPrice'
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
  }): Promise<void>
  readReceipt(): JupiterReceipt | null
  readStatus(receipt: JupiterReceipt): Promise<JupiterChainState>
}

export type PumpTradeDeskProps = {
  connectedWallets: readonly ConnectedExternalWallet[]
  onOpenWallets: () => void
  onOpenRoutedSwap?: (mint: string, side: 'buy' | 'sell') => void
  onReviewQuote?: (summary: string, signal: AbortSignal) => Promise<{ answer: string }>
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
  pending: 'Waiting for Solana confirmation',
  confirmed: 'Confirmed on Solana',
  finalized: 'Finalized on Solana',
  failed: 'Solana finalized the transaction with an error',
  expired: 'The blockhash expired without an observed transaction',
  unavailable: 'Solana status unavailable. The transaction may still land.',
}

const isTerminal = (status: JupiterChainState) => ['finalized', 'failed', 'expired'].includes(status)
const errorMessage = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback

export function pumpTradeReviewCurrent(quote: PumpDeskQuote, selection: PumpTradeSelection, now: number) {
  return now < quote.expiresAt && quote.selection.mint === selection.mint && quote.selection.payer === selection.payer
    && quote.selection.side === selection.side && quote.selection.amount === selection.amount
    && quote.slippageBps === (quote.selection.slippageBps ?? PUMP_SLIPPAGE_BPS)
    && quote.slippageBps === (selection.slippageBps ?? PUMP_SLIPPAGE_BPS)
}

export function PumpTradeQuoteDetails({ quote, expired }: { quote: PumpDeskQuote; expired: boolean }) {
  const price = tradePriceSummary(describePumpPriceReview(quote))
  return <>
    <h3>Review transaction</h3>
    {expired && <p role="alert">This quote expired. Request a fresh quote.</p>}
    <dl>
      <dt>Route</dt><dd>{quote.route}</dd>
      <dt>Token mint</dt><dd><code dir="ltr">{quote.selection.mint}</code></dd>
      <dt>Signing wallet</dt><dd><code dir="ltr">{quote.selection.payer}</code></dd>
      <dt>{quote.selection.side === 'buy' ? 'SOL spend budget' : 'Tokens to sell'}</dt><dd>{formatAmount(quote.input)}</dd>
      <dt>Expected output</dt><dd>{formatAmount(quote.output)}</dd>
      <dt>Minimum received</dt><dd>{formatAmount(quote.minimum)}</dd>
      <dt>Expected execution rate</dt><dd><bdi dir="ltr">{price.quoted} {price.direction}</bdi></dd>
      <dt>Minimum execution rate</dt><dd><bdi dir="ltr">{price.minimum} {price.direction}</bdi></dd>
      <dt>Slippage limit</dt><dd>{quote.slippageBps / 100}%</dd>
      {quote.fees.map(fee => <Fee key={fee.label} fee={fee} />)}
      <dt>Quote expires</dt><dd><time dateTime={new Date(quote.expiresAt).toISOString()}>{new Date(quote.expiresAt).toLocaleTimeString()}</time></dd>
    </dl>
  </>
}

function Fee({ fee }: { fee: PumpDeskQuote['fees'][number] }) {
  return <><dt>{fee.label}</dt><dd>{formatAmount(fee.amount)}</dd></>
}

export default function PumpTradeDesk(props: PumpTradeDeskProps) {
  return <PumpTradeDeskView {...props} adapter={pumpTradeAdapter} />
}

export function PumpTradeDeskView({ connectedWallets, onOpenWallets, onOpenRoutedSwap, onReviewQuote, adapter }: PumpTradeDeskProps & { adapter: PumpTradeAdapter }) {
  const titleId = useId()
  const [tokenInput, setTokenInput] = useState('')
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('')
  const [slippageBps, setSlippageBps] = useState<PumpSlippageBps>(0)
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [review, setReview] = useState<{ quote: PumpDeskQuote; revision: number } | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [expired, setExpired] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'quote' | 'execute' | null>(null)
  const [observation, setObservation] = useState<{ receipt: JupiterReceipt; status: JupiterChainState } | null>(null)
  const [receiptReady, setReceiptReady] = useState(false)
  const [analysis, setAnalysis] = useState<{ text: string; error: boolean } | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const operation = useRef<{ controller: AbortController; kind: 'quote' | 'execute' } | null>(null)
  const reviewRequest = useRef<AbortController | null>(null)
  const revision = useRef(0)
  const mounted = useRef(false)
  const wallets = useMemo<TradeWallet[]>(() => [
    ...connectedWallets.filter(canSignMainnetSwap).map(wallet =>
      ({ id: `external:${wallet.id}`, name: wallet.name, address: wallet.address, external: wallet })),
    ...localWallets.map(wallet => ({ id: `local:${wallet.id}`, name: 'PrivateDAO local wallet', address: wallet.solanaAddress, local: wallet })),
  ], [connectedWallets, localWallets])
  const wallet = wallets.find(option => option.id === walletId)
  const activeWallet = useRef(wallet)
  const receipt = observation?.receipt
  const pending = Boolean(observation && !isTerminal(observation.status))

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
    setAccepted(false)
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
      if (!controller.signal.aborted) setLocalWallets(records)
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
  }, [adapter, receipt])

  useEffect(() => {
    if (!review) return
    const timer = window.setTimeout(() => {
      setExpired(true)
      setAccepted(false)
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
    catch (reason) { if (!controller.signal.aborted) setError(errorMessage(reason, 'The transaction could not proceed.')) }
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
    edit()
    const identity = parseLaunchTokenInput(tokenInput)
    if (!identity) { setError('Enter a Solana token mint or a supported Pump.fun or GMGN token link.'); return }
    const exactAmount = amount.trim()
    if (!/^\d{1,20}(\.\d{1,18})?$/.test(exactAmount) || !/[1-9]/.test(exactAmount)) {
      setError('Enter a positive decimal amount.')
      return
    }
    const startRevision = revision.current
    const selection = { mint: identity.mint, side, amount: exactAmount, payer: wallet.address, slippageBps }
    void run('quote', async signal => {
      const quote = await adapter.quote(selection, signal)
      signal.throwIfAborted()
      if (revision.current !== startRevision || !sameWallet(wallet, activeWallet.current)) return
      if (!pumpTradeReviewCurrent(quote, selection, Date.now())) throw new Error('The quote expired or its details changed. Request a fresh quote.')
      setReview({ quote, revision: startRevision })
    })
  }

  function execute() {
    if (!review || !wallet || !accepted || expired || busy || pending || !receiptReady || (wallet.local && !passphrase)) return
    const { quote, revision: reviewRevision } = review
    const localPassphrase = passphrase
    setPassphrase('')
    setAccepted(false)
    cancelAnalysis()
    void run('execute', async signal => {
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (revision.current !== reviewRevision || !sameWallet(wallet, activeWallet.current) ||
            (wallet.external && !canSignMainnetSwap(wallet.external)) ||
            !pumpTradeReviewCurrent(quote, { mint: parseLaunchTokenInput(tokenInput)?.mint ?? '', side, amount: amount.trim(), payer: wallet.address, slippageBps }, Date.now())) {
          throw new Error('This quote expired or the signing wallet changed. Request a fresh quote.')
        }
      }
      try {
        assertCurrent()
        await adapter.execute(quote, {
          signal,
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
            return signPreparedSolanaTransaction(latest, localPassphrase, prepared, wallet.address)
          },
          onReceipt(next) { if (mounted.current) setObservation({ receipt: next, status: 'pending' }) },
        })
      } finally {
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
  return <section className="pump-trade-desk card-surface" aria-labelledby={titleId}>
    <header>
      <span className="small-label">SOLANA MAINNET</span>
      <h2 id={titleId}>Trade on Pump.fun</h2>
    </header>
    <form onSubmit={requestQuote}>
      <div className="pump-trade-fields">
        <label className="pump-trade-wide">Token mint or verified share link
          <input value={tokenInput} onChange={event => { edit(); setAmount(''); setTokenInput(event.target.value) }} disabled={inputsLocked}
            dir="ltr" spellCheck={false} autoCapitalize="none" autoComplete="off" maxLength={2048} placeholder="Solana mint or supported share link" />
          <small>Share links identify the mint. This desk quotes active Pump.fun bonding curves.</small>
        </label>
        <label>Side<select value={side} disabled={inputsLocked} onChange={event => { edit(); setAmount(''); setSide(event.target.value === 'sell' ? 'sell' : 'buy') }}>
          <option value="buy">Buy</option><option value="sell">Sell</option>
        </select></label>
        <label>{side === 'buy' ? 'Amount in SOL' : 'Amount in tokens'}
          <input value={amount} inputMode="decimal" maxLength={39} disabled={inputsLocked}
            onChange={event => { edit(); setAmount(event.target.value) }} />
        </label>
        <label className="pump-trade-wide">Price protection
          <select value={slippageBps} disabled={inputsLocked} onChange={event => {
            const value = Number(event.target.value)
            if (value === 0 || value === 50 || value === 100) {
              edit()
              setSlippageBps(value)
            }
          }}>
            <option value={0}>Quoted price or better (0%)</option>
            <option value={50}>Allow up to 0.5% lower</option>
            <option value={100}>Allow up to 1% lower</option>
          </select>
        </label>
        <label className="pump-trade-wide">Signing wallet
          <select value={walletId} disabled={inputsLocked} onChange={event => { edit(); setWalletId(event.target.value) }}>
            <option value="">Select a Solana wallet</option>
            {wallets.map(option => <option key={option.id} value={option.id}>{option.name} · {option.address.slice(0, 6)}…{option.address.slice(-5)}</option>)}
          </select>
        </label>
      </div>
      <div className="pump-trade-actions">
        {wallet
          ? <button type="submit" className="button-secondary" disabled={Boolean(busy || pending || !receiptReady)}>Get quote</button>
          : <button type="button" className="button-secondary" onClick={onOpenWallets}>Open Wallets</button>}
        {busy === 'quote' && <button type="button" className="button-secondary" onClick={edit}>Cancel quote</button>}
        {routedMint && onOpenRoutedSwap && <button type="button" className="button-secondary" disabled={inputsLocked}
          onClick={() => { edit(); onOpenRoutedSwap(routedMint, side) }}>Check routed liquidity</button>}
      </div>
    </form>
    {busy && <p role="status">{busy === 'quote' ? 'Fetching and inspecting quote…' : 'Checking the quote and waiting for wallet approval…'}</p>}
    {error && <p role="alert">{error}</p>}
    {approvedReview && <section className="pump-trade-summary" aria-label="Trade review">
      <PumpTradeQuoteDetails quote={approvedReview} expired={expired} />
      {wallet?.local && !expired && <label>Local vault passphrase
        <input type="password" autoComplete="current-password" value={passphrase} disabled={inputsLocked}
          onChange={event => setPassphrase(event.target.value)} />
      </label>}
      <label className="pump-trade-accept">
        <input type="checkbox" checked={accepted} disabled={Boolean(expired || busy || pending)} onChange={event => setAccepted(event.target.checked)} />
        I reviewed the mint, wallet, amounts and fees.
      </label>
      <div className="pump-trade-actions">
        <button type="button" className="button-primary" onClick={execute}
          disabled={Boolean(expired || busy || pending || !accepted || !receiptReady || (wallet?.local && !passphrase))}>Approve in wallet and submit</button>
        {onReviewQuote && <button type="button" className="button-secondary" onClick={() => void askAboutQuote()}
          disabled={Boolean(expired || busy || analyzing)}>{analyzing ? 'Reviewing…' : 'Ask PDAO to review'}</button>}
        <button type="button" className="button-secondary" onClick={edit} disabled={busy === 'execute'}>Discard quote</button>
      </div>
      {analysis && <p role={analysis.error ? 'alert' : 'status'} dir="auto">{analysis.text}</p>}
    </section>}
    {observation && receipt && <section className="pump-trade-summary" role="status">
      <h3>{chainLabel[observation.status]}</h3>
      <a href={`https://solscan.io/tx/${encodeURIComponent(receipt.signature)}`} target="_blank" rel="noopener noreferrer">View transaction on Solscan</a>
      <code dir="ltr">{receipt.signature}</code>
      {(observation.status === 'finalized' || observation.status === 'failed') && <SwapReceiptDetails key={receipt.signature} receipt={receipt} />}
    </section>}
  </section>
}
