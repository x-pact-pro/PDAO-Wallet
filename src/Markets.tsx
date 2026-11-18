import { useEffect, useMemo, useState } from 'react'
import { ArrowDownUp, ArrowRight, Bookmark, ChartNoAxesCombined, ExternalLink, RefreshCw, Search, TrendingUp } from 'lucide-react'
import './Markets.css'

interface MarketCoin {
  id: string
  symbol: string
  name: string
  image: string
  current_price: number | null
  price_change_percentage_24h: number | null
  market_cap: number | null
  total_volume: number | null
  sparkline_in_7d?: { price?: number[] }
}
type Mode = 'trending' | 'volume' | 'watchlist'
const STORAGE = 'pdao-wallet-market-watchlist-v1'
function price(n: number | null) {
  if (n === null || !Number.isFinite(n)) return '—'
  return '$' + n.toLocaleString('en-US', { maximumFractionDigits: n >= 1 ? 2 : 6, minimumFractionDigits: n >= 1 ? 2 : 0 })
}
function compact(n: number | null) {
  if (n === null || !Number.isFinite(n)) return '—'
  return '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n)
}
function Sparkline({ prices, rising }: { prices?: number[]; rising: boolean }) {
  const values = (prices || []).filter(x => Number.isFinite(x)).slice(-60)
  if (values.length < 3) return <span className="market-spark-placeholder">—</span>
  const low = Math.min(...values), hi = Math.max(...values)
  const points = values.map((v, i) => `${i * 100 / (values.length - 1)},${29 - ((v - low) / (hi - low || 1)) * 27}`).join(' ')
  const color = rising ? '#22C55E' : '#EF4444'
  return <svg className={rising ? 'market-spark up' : 'market-spark down'} width="100" height="32" viewBox="0 0 100 32" aria-label="Seven-day price trend"><polyline fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" points={points}/></svg>
}

export default function Markets({ onTrade }: { onTrade: () => void }) {
  const [coins, setCoins] = useState<MarketCoin[]>([])
  const [mode, setMode] = useState<Mode>('trending')
  const [query, setQuery] = useState('')
  const [watchlist, setWatchlist] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE) || '[]') as unknown
      return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string').slice(0, 50) : []
    } catch { return [] }
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [updated, setUpdated] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12000)
    setLoading(true); setError('')
    fetch('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h', {
      signal: controller.signal, headers: { accept: 'application/json' },
    }).then(async response => {
      if (!response.ok) throw new Error('Market provider is temporarily unavailable (HTTP ' + response.status + ')')
      const data = await response.json() as unknown
      if (!Array.isArray(data)) throw new Error('Invalid market feed')
      const verified = data.filter((v): v is MarketCoin =>
        !!v && typeof v === 'object' && typeof v.id === 'string' &&
        typeof v.symbol === 'string' && typeof v.name === 'string' &&
        (typeof v.current_price === 'number' || v.current_price === null)) as MarketCoin[]
      if (!verified.length) throw new Error('Market feed has no current prices')
      setCoins(verified)
      setUpdated(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Market feed is unavailable')
    }).finally(() => { clearTimeout(timeout); if (!controller.signal.aborted) setLoading(false) })
    return () => { clearTimeout(timeout); controller.abort() }
  }, [refreshKey])

  const shown = useMemo(() => {
    const filtered = coins.filter(c => c.name.toLowerCase().includes(query.trim().toLowerCase()) ||
      c.symbol.toLowerCase().includes(query.trim().toLowerCase()))
    if (mode === 'watchlist') return filtered.filter(c => watchlist.includes(c.id))
    if (mode === 'volume') return [...filtered].sort((a, b) => (b.total_volume || 0) - (a.total_volume || 0))
    return [...filtered].sort((a, b) => (b.price_change_percentage_24h ?? -999) - (a.price_change_percentage_24h ?? -999))
  }, [coins, query, mode, watchlist])

  function toggle(id: string) {
    setWatchlist(prev => {
      const next = prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id].slice(0, 50)
      localStorage.setItem(STORAGE, JSON.stringify(next))
      return next
    })
  }

  return <section id="markets" className="pdao-markets">
    <div className="pdao-markets-head">
      <div><span className="market-kicker"><TrendingUp size={15}/> LIVE MARKET INTELLIGENCE</span>
        <h2>Explore what moves.</h2>
        <p>Price discovery, personal watchlist and direct access to PDAO trading tools.</p>
      </div>
      <button className="market-refresh" type="button" onClick={() => setRefreshKey(x => x + 1)} disabled={loading} title="Refresh prices"><RefreshCw size={16} className={loading ? 'spin' : ''}/> Refresh</button>
    </div>
    <div className="market-toolbar">
      <div className="market-tabs" role="group" aria-label="Market view">
        <button className={mode === 'trending' ? 'active' : ''} onClick={() => setMode('trending')}>Trending</button>
        <button className={mode === 'volume' ? 'active' : ''} onClick={() => setMode('volume')}>Top Volume</button>
        <button className={mode === 'watchlist' ? 'active' : ''} onClick={() => setMode('watchlist')}>Watchlist <Bookmark size={12}/></button>
      </div>
      <label className="market-search"><Search size={16}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search market assets…" aria-label="Search markets"/></label>
    </div>
    <div className="market-table-head"><span>Token</span><span>7D trend</span><span>Price / 24H</span><span>Volume</span><span/></div>
    {error && <div className="market-feedback" role="alert">{error}. No prices have been fabricated. <button onClick={() => setRefreshKey(x => x + 1)}>Retry</button></div>}
    {loading && <div className="market-feedback"><RefreshCw className="spin" size={16}/> Getting verified market data…</div>}
    {!loading && !error && <div className="market-rows">
      {shown.length ? shown.slice(0, 30).map(coin => {
        const rising = (coin.price_change_percentage_24h ?? 0) >= 0
        return <div className="market-row" key={coin.id}>
          <button className={'watch-star ' + (watchlist.includes(coin.id) ? 'starred' : '')} onClick={() => toggle(coin.id)} title="Toggle watchlist"><Bookmark size={17}/></button>
          <span className="market-coin-name">
            {coin.image && <img src={coin.image} alt="" loading="lazy" referrerPolicy="no-referrer"/>}
            <span><b>{coin.symbol.toUpperCase()}</b><small>{coin.name}</small></span>
          </span>
          <Sparkline prices={coin.sparkline_in_7d?.price} rising={rising}/>
          <span className="market-price"><b>{price(coin.current_price)}</b><small className={rising ? 'rise' : 'fall'}>{rising ? '+' : ''}{coin.price_change_percentage_24h?.toFixed(2) ?? '—'}%</small></span>
          <span className="market-vol"><b>{compact(coin.total_volume)}</b><small>24H VOL</small></span>
          <button className="market-row-trade" onClick={onTrade} title="Open wallet trade"><ArrowDownUp size={15}/><span>Trade</span></button>
        </div>
      }) : <div className="market-feedback">No assets match your current search or watchlist.</div>}
    </div>}
    <div className="market-foot">
      <span><ChartNoAxesCombined size={14}/> Prices: CoinGecko public feed {updated && '· Updated ' + updated} · Not a trading execution quote</span>
      <button onClick={onTrade}>Open Mainnet swap <ArrowRight size={14}/></button>
      <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer">Source <ExternalLink size={13}/></a>
    </div>
  </section>
}
