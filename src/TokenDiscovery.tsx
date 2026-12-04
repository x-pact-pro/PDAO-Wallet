import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowRight, Search } from 'lucide-react'
import { formatUsdPrice } from './lib/formatPrice'
import { effectiveContractPrice, readContractPrices, tokenImageUrl, type ContractPrice } from './lib/contractPrices'
import {
  canOpenTokenSwap, decimalSupply, discoveryArtwork, readTokenIdentity, type DiscoveryNetwork, type TokenIdentity,
} from './lib/tokenDiscovery'
import './TokenDiscovery.css'

export type TokenSwapHandoff = (mint: string, side: 'buy' | 'sell') => void

const networks = { solana: 'Solana Mainnet', ethereum: 'Ethereum Mainnet' } as const
const priceStatus = {
  'single-source': 'Single source',
  stale: 'Stale prices',
  unavailable: 'Price unavailable',
} as const
const sourceStatus = { current: 'Current', stale: 'Stale', unavailable: 'Unavailable' } as const
const timestamp = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' })
const precisePrice = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumSignificantDigits: 3, maximumSignificantDigits: 7 })

export function TokenArtwork({ image, label, address }: { image?: string; label?: string; address: string }) {
  const [failed, setFailed] = useState(false)
  const src = tokenImageUrl(image)
  const initials = Array.from(label?.trim() || address.replace(/^0x/, '')).slice(0, 2).join('').toUpperCase()
  return <span className="token-artwork" aria-hidden="true">
    {initials}
    {src && !failed && <img key={src} src={src} alt="" loading="lazy" crossOrigin="anonymous"
      referrerPolicy="no-referrer" onError={() => setFailed(true)} />}
  </span>
}

function displayPrice(value: number) {
  return value < 1e-8 ? formatUsdPrice(value) : precisePrice.format(value)
}

function TokenPrices({ result, onSignIn }: { result: ContractPrice | null | undefined; onSignIn: () => void }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!result) return
    const tick = () => setNow(Date.now())
    tick()
    const timer = window.setInterval(tick, 10_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [result])
  const quote = result ? effectiveContractPrice(result, now) : result
  return <section className="token-discovery-prices" aria-labelledby="token-prices-title">
    <h4 id="token-prices-title">USD market prices</h4>
    <p className="token-discovery-price-status" role="status">
      {quote?.priceUsd != null && <strong>{displayPrice(quote.priceUsd)} </strong>}
      {quote === undefined ? 'Checking price sources…' : quote ? priceStatus[quote.status] : priceStatus.unavailable}
    </p>
    {quote && <ul aria-label="Price sources">{quote.sources.map(source => <li key={source.provider}>
      <b>{source.provider}</b>
      <span>{source.priceUsd != null && `${displayPrice(source.priceUsd)} · `}{sourceStatus[source.status]}</span>
      {source.observedAt != null && <small>{source.timeBasis === 'retrieved' ? 'Retrieved' : 'Provider timestamp'}{' '}
        <time dateTime={new Date(source.observedAt).toISOString()}>{timestamp.format(source.observedAt)} UTC</time></small>}
    </li>)}</ul>}
    {quote?.status === 'unavailable' && <button type="button" className="button-secondary" onClick={onSignIn}>
      Sign in for live token metadata and prices
    </button>}
  </section>
}

export function TokenDiscovery({ onOpenRoutedSwap }: { onOpenRoutedSwap: TokenSwapHandoff }) {
  const { isAuthenticated, getAccessTokenSilently, loginWithRedirect } = useAuth0()
  const [network, setNetwork] = useState<DiscoveryNetwork>('solana')
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [token, setToken] = useState<TokenIdentity>()
  const [quote, setQuote] = useState<ContractPrice | null>()
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  function clearLookup() {
    pending.current?.abort()
    pending.current = null
    setToken(undefined)
    setQuote(undefined)
    setError('')
    setLoading(false)
  }

  async function lookUp(event: FormEvent) {
    event.preventDefault()
    clearLookup()
    const request = new AbortController()
    pending.current = request
    setLoading(true)
    try {
      const getToken = isAuthenticated ? (options: Parameters<typeof getAccessTokenSilently>[0]) =>
        getAccessTokenSilently(options) : undefined
      const identity = await readTokenIdentity(network, input, AbortSignal.any([request.signal, AbortSignal.timeout(22_000)]), fetch, getToken)
      if (request.signal.aborted) return
      setToken(identity)
      setLoading(false)
      const [result] = await readContractPrices([{ network: identity.network, address: identity.address, decimals: identity.decimals }],
        AbortSignal.any([request.signal, AbortSignal.timeout(16_000)]), getToken).catch(() => [])
      if (!request.signal.aborted) setQuote(result ?? null)
    } catch (reason) {
      if (!request.signal.aborted) {
        setError(reason instanceof Error && reason.name !== 'TimeoutError' ? reason.message : 'The Mainnet lookup timed out. Try again.')
        setLoading(false)
      }
    }
  }

  const name = token?.name ?? quote?.metadata?.name
  const symbol = token?.symbol ?? quote?.metadata?.symbol
  const artwork = token && discoveryArtwork(token, quote)
  return <section className="card-surface token-discovery" aria-labelledby="token-discovery-title">
    <h2 id="token-discovery-title">Find a token by address</h2>
    <form onSubmit={lookUp}>
      <label>Network
        <select value={network} onChange={event => {
          clearLookup()
          setNetwork(event.target.value as DiscoveryNetwork)
          setInput('')
        }}>
          <option value="solana">{networks.solana}</option>
          <option value="ethereum">{networks.ethereum}</option>
        </select>
      </label>
      <label>{network === 'solana' ? 'Mint address or token link' : 'Contract address'}
        <input value={input} required autoComplete="off" spellCheck={false}
          autoCapitalize="off" placeholder={network === 'solana' ? 'Paste a mint or a GMGN or Pump.fun link' : 'Paste a 0x contract address'}
          onChange={event => { clearLookup(); setInput(event.target.value) }} />
      </label>
      <button type="submit" className="button-secondary" disabled={loading || !input.trim()}>
        <Search size={15} aria-hidden="true" /> Look up token
      </button>
    </form>
    <div role="status">
      {loading && <p>Reading {networks[network]}…</p>}
      {error && <p className="token-discovery-error">{error}</p>}
    </div>
    {token && <article className="token-discovery-result" aria-label="Token details" aria-live="polite">
      <header><TokenArtwork key={token.address} image={artwork?.imageUrl}
        label={symbol ?? name} address={token.address} /><h3>{name ?? token.kind}{symbol && <small>{symbol}</small>}</h3></header>
      <dl>
        <div><dt>Network</dt><dd>{networks[token.network]}</dd></div>
        <div><dt>{token.network === 'solana' ? 'Token program' : 'Contract reads'}</dt><dd>{token.network === 'solana' ? token.kind : 'ERC-20 supply and allowance'}</dd></div>
        <div className="token-discovery-address"><dt>{token.network === 'solana' ? 'Mint' : 'Contract'}</dt><dd>{token.address}</dd></div>
        <div><dt>Decimals</dt><dd>{token.decimals ?? 'Unavailable'}</dd></div>
        <div><dt>Total supply in base units</dt><dd>{token.rawSupply}</dd></div>
        {token.decimals !== undefined && <div><dt>Supply at token decimals</dt><dd>{decimalSupply(token.rawSupply, token.decimals)}</dd></div>}
        <div><dt>{token.network === 'solana' ? 'Finalized slot' : 'Finalized block'}</dt><dd>{token.height}</dd></div>
      </dl>
      <TokenPrices result={quote} onSignIn={() => void loginWithRedirect()} />
      {canOpenTokenSwap(token) && <footer><button type="button" className="button-secondary"
        onClick={() => onOpenRoutedSwap(token.address, 'buy')}>Open in Swap <ArrowRight size={14} aria-hidden="true" /></button>
        <p>Enter an amount in Swap to check for a route.</p></footer>}
    </article>}
  </section>
}
