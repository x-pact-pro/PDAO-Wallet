import { useEffect, useRef, useState } from 'react'
import { deBridgeHandoff, displaySwapUnits, estimateCrossChain, makeSwapTerms, nativeAsset, oppositeChain, readCrossChainOrder,
  saveTrackedOrder, trackedOrders, type SwapChain, type SwapEstimate, type TrackedOrder } from './lib/crossChainSwap'
import { bridgeUserMessage } from './lib/operationUserMessage'

type Props = { accountScope: string; ethereumAddress?: string; solanaAddress?: string }
export function CrossChainSwap(props: Props) {
  return <CrossChainForm key={JSON.stringify([props.accountScope, props.ethereumAddress, props.solanaAddress])} {...props} />
}
function message(error: unknown) { return bridgeUserMessage(error instanceof Error ? error.message : '') }
function txLink(network: SwapChain, hash: string) {
  return (network === 'solana' ? 'https://solscan.io/tx/' : 'https://etherscan.io/tx/') + encodeURIComponent(hash)
}
function CrossChainForm({ accountScope, ethereumAddress, solanaAddress }: Props) {
  const [source, setSource] = useState<SwapChain>('ethereum'), [amount, setAmount] = useState('')
  const [recipient, setRecipient] = useState(solanaAddress ?? ''), [quote, setQuote] = useState<SwapEstimate | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [expired, setExpired] = useState(false)
  const [id, setId] = useState(''), [saved, setSaved] = useState(() => trackedOrders(accountScope)), [tracking, setTracking] = useState(false)
  const [record, setRecord] = useState<TrackedOrder | null>(null), [trackingError, setTrackingError] = useState('')
  const estimateRequest = useRef<AbortController | null>(null), statusRequest = useRef<AbortController | null>(null)
  const destination = oppositeChain(source), from = nativeAsset[source], to = nativeAsset[destination]
  useEffect(() => () => { estimateRequest.current?.abort(); statusRequest.current?.abort() }, [])
  useEffect(() => {
    if (!quote) return
    const timer = setTimeout(() => setExpired(true), Math.max(0, quote.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [quote])
  function edit() { estimateRequest.current?.abort(); setBusy(false); setQuote(null); setExpired(false); setError('') }
  async function estimate() {
    edit()
    const ctrl = new AbortController(); estimateRequest.current = ctrl; setBusy(true)
    try {
      const result = await estimateCrossChain(makeSwapTerms(source, amount.trim(), recipient), ctrl.signal)
      if (!ctrl.signal.aborted) setQuote(result)
    } catch (e) { if (!ctrl.signal.aborted) setError(message(e)) }
    finally { if (!ctrl.signal.aborted) setBusy(false) }
  }
  async function track(input: string) {
    statusRequest.current?.abort()
    const ctrl = new AbortController(); statusRequest.current = ctrl
    setId(input); setTracking(true); setTrackingError(''); setRecord(null)
    try {
      if (!accountScope || !/^0x[0-9a-f]{64}$/i.test(input.trim())) throw new Error('Enter a complete 0x deBridge order ID.')
      const savedIds = saveTrackedOrder(accountScope, input.trim())
      setSaved(savedIds)
      const result = await readCrossChainOrder(input, ctrl.signal)
      if (!ctrl.signal.aborted) setRecord(result)
    } catch (e) { if (!ctrl.signal.aborted) setTrackingError(message(e)) }
    finally { if (!ctrl.signal.aborted) setTracking(false) }
  }
  const now = Date.now()
  const handoff = quote && !expired && now >= quote.readAt && now < quote.expiresAt ? deBridgeHandoff(quote, now) : null
  return <section className="pump-trade-desk card-surface" aria-label="Cross-chain swap">
    <h2>Cross-chain swap</h2>
    <form className="pump-trade-form" onSubmit={e => { e.preventDefault(); void estimate() }}>
      <label>Direction<select value={source} onChange={e => {
        edit(); const next = e.target.value === 'solana' ? 'solana' : 'ethereum'
        setSource(next); setAmount(''); setRecipient((next === 'solana' ? ethereumAddress : solanaAddress) ?? '')
      }}><option value="ethereum">Ethereum ETH → Solana SOL</option><option value="solana">Solana SOL → Ethereum ETH</option></select></label>
      <label>Amount in {from.symbol}<input value={amount} inputMode="decimal" autoComplete="off" required onChange={e => { edit(); setAmount(e.target.value) }} /></label>
      <label className="pump-trade-wide">{destination === 'solana' ? 'Solana' : 'Ethereum'} receiving address<input value={recipient} autoComplete="off" spellCheck={false} required onChange={e => { edit(); setRecipient(e.target.value) }} /></label>
      <p>deBridge receives the amount and public recipient address when you request an estimate.</p>
      <button type="submit" className="button-secondary" disabled={busy}>{busy ? 'Reading estimate…' : 'Get deBridge estimate'}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {quote && <section aria-label="deBridge estimate"><dl>
      <dt>Input amount</dt><dd>{displaySwapUnits(quote.input, from.decimals)} {from.symbol}</dd>
      <dt>Estimated destination amount</dt><dd>{displaySwapUnits(quote.output, to.decimals)} {to.symbol}</dd>
      <dt>Receiving address</dt><dd><bdi dir="ltr">{quote.recipient}</bdi></dd>
      <dt>Fixed source fee</dt><dd>{displaySwapUnits(quote.fixedFee, from.decimals)} {from.symbol}</dd>
    </dl><details><summary>Route costs and quote time</summary>
      {quote.costs.length > 0 && <ul>{quote.costs.map((cost, i) => <li key={i}>{cost}</li>)}</ul>}
      <p>Route costs are reflected in the output estimate. Source network gas is additional.</p>
      <p>Preview expires <time dateTime={new Date(quote.expiresAt).toISOString()}>{new Date(quote.expiresAt).toLocaleTimeString()}</time>.</p>
    </details>
      {handoff ? <><p>The link prefills the amount and recipient. The final output can change. Check the minimum received and fees in deBridge before signing a new order there.</p>
        <a className="button-primary" href={handoff} target="_blank" rel="noopener noreferrer" onClick={event => {
          try { deBridgeHandoff(quote) } catch { event.preventDefault(); setExpired(true) }
        }}>Review in deBridge ↗</a></> : <p role="status">Estimate expired. Request another estimate to continue.</p>}
    </section>}
    <details><summary>Track a deBridge order</summary>
      <p>Use the order ID from deBridge after external approval. Saved IDs stay in this wallet profile. Anyone with the public ID can look up the order.</p>
      <form onSubmit={e => { e.preventDefault(); void track(id) }}>
        <label>deBridge order ID<input value={id} autoComplete="off" spellCheck={false} required onChange={e => { statusRequest.current?.abort(); setTracking(false); setTrackingError(''); setRecord(null); setId(e.target.value) }} /></label>
        <button className="button-secondary" disabled={tracking || !accountScope}>{tracking ? 'Reading order…' : 'Check order status'}</button>
      </form>
      {saved.length > 0 && <ul aria-label="Saved order IDs">{saved.map(order => <li key={order}><button type="button" className="button-secondary" onClick={() => void track(order)} aria-label={`Check ${order}`}>{order.slice(0, 10)}…{order.slice(-6)}</button></li>)}</ul>}
      {trackingError && <p role="alert">{trackingError}</p>}
      {record && <><dl><dt>deBridge status</dt><dd>{record.state}</dd><dt>Order ID</dt><dd><bdi>{record.id}</bdi></dd>
        <dt>DLN receiving address</dt><dd><bdi>{record.recipient}</bdi></dd>
        <dt>Source transaction</dt><dd>{record.sourceTx ? <a href={txLink(record.source, record.sourceTx)} target="_blank" rel="noopener noreferrer">View source transaction ↗</a> : 'Awaiting reference'}</dd>
        <dt>Input chain</dt><dd>{record.source === 'ethereum' ? 'Ethereum Mainnet' : 'Solana Mainnet'}</dd>
        <dt>Destination transaction</dt><dd>{record.destinationTx ? <a href={txLink(oppositeChain(record.source), record.destinationTx)} target="_blank" rel="noopener noreferrer">View destination transaction ↗</a> : 'Awaiting reference'}</dd>
      </dl><p>This is a public order lookup. The wallet has not verified a match to your estimate or final native-asset delivery.</p></>}
    </details>
  </section>
}
