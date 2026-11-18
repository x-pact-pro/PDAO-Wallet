import { useCallback, useEffect, useState } from 'react'
import {
  ArrowLeftRight, Download, QrCode, RefreshCw,
  Send, Shield, TrendingUp, Zap
} from 'lucide-react'
import { pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'
import { useMarketTicker } from './useMarketTicker'

/* ── Coin icon ─────────────────────────────────────────────── */
const LOGOS: Record<string, string> = {
  SOL:  'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
  ETH:  'https://assets.coingecko.com/coins/images/279/small/ethereum.png',
  USDC: 'https://assets.coingecko.com/coins/images/6319/small/usdc.png',
  BNB:  'https://assets.coingecko.com/coins/images/825/small/bnb-icon2_2x.png',
}

function CoinIcon({ symbol, size = 32 }: { symbol: string; size?: number }) {
  const [err, setErr] = useState(false)
  const url = LOGOS[symbol.toUpperCase()]
  const cls = symbol === 'SOL' ? 'sol' : symbol === 'ETH' ? 'eth'
    : symbol === 'USDC' ? 'usdc' : symbol === 'BNB' ? 'bnb' : 'meme'

  return (
    <div className={`coin-icon ${cls}`} style={{ width: size, height: size, fontSize: size * 0.4 }}>
      {url && !err
        ? <img src={url} alt={symbol} onError={() => setErr(true)} />
        : symbol.charAt(0)
      }
    </div>
  )
}

/* ── Market ticker ─────────────────────────────────────────── */
function MarketBar() {
  const { quotes, loading, error, refresh } = useMarketTicker()
  const tickers = [{ sym: 'SOL', id: 'solana' }, { sym: 'ETH', id: 'ethereum' }, { sym: 'USDC', id: 'usd-coin' }].map(asset => ({
    sym: asset.sym,
    price: quotes[asset.id] ? `$${quotes[asset.id].usd.toLocaleString('en-US', { maximumFractionDigits: 4 })}` : '—',
    change: quotes[asset.id]?.usd_24h_change ?? null,
  }))
  return (
    <div className="market-bar">
      <div className="market-bar-status"><span role="status">{error || (loading ? 'Updating prices…' : 'CoinGecko · 24h change')}</span></div>
      <div className="market-tickers">
        {tickers.map(t => (
          <div key={t.sym} className="ticker-item">
            <CoinIcon symbol={t.sym} size={16} />
            <span className="ticker-name">{t.sym} —</span>
            <span className="ticker-price">{t.price}</span>
            {t.change !== null && (
              <span className={`ticker-change ${t.change > 0 ? 'up' : 'down'}`}>
                {t.change > 0 ? '↑' : '↓'} {Math.abs(t.change).toFixed(1)}%
              </span>
            )}
          </div>
        ))}
      </div>
      <button className="ticker-refresh" title="Refresh prices" onClick={refresh} disabled={loading}>
        <RefreshCw size={11} /> Refresh prices
      </button>
    </div>
  )
}

/* ── Asset interface ───────────────────────────────────────── */
interface Asset {
  symbol: string
  name: string
  network: string
  networkClass: string
  price: string | null
  balance: string
  balanceNum: number
  balanceFiat: string | null
  mint?: string
}

/* ── Asset table row ───────────────────────────────────────── */
function AssetRow({ asset }: { asset: Asset }) {
  return (
    <tr className="asset-row">
      {/* Asset name + symbol */}
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <CoinIcon symbol={asset.symbol} size={30} />
          <div>
            <div style={{ fontSize: 13, fontWeight: 500 }}>{asset.name}</div>
            <div style={{ fontSize: 10, color: 'rgba(255,255,255,.35)', fontFamily: "'JetBrains Mono',monospace" }}>
              {asset.symbol}
            </div>
          </div>
        </div>
      </td>
      {/* Network */}
      <td>
        <span className={`net-pill ${asset.networkClass}`}>{asset.network}</span>
      </td>
      {/* Price */}
      <td style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 12, color: 'rgba(255,255,255,.6)' }}>
        {asset.price ?? '—'}
      </td>
      {/* Balance */}
      <td>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 12 }}>{asset.balance}</div>
      </td>
      {/* Value + change */}
      <td style={{ textAlign: 'right' }}>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 13, fontWeight: 500 }}>
          {asset.balanceFiat ?? '—'}
        </div>
      </td>
    </tr>
  )
}

/* ── Props ─────────────────────────────────────────────────── */
interface Props {
  wallet?: WalletRecord
  prices: Record<string, number>
  onSwap: () => void
  onSend: () => void
  onReceive: () => void
  onCreateWallet?: () => void
  onImportWallet?: () => void
  onExplore: (section: 'exchange' | 'markets' | 'payments' | 'bots') => void
}

/* ── Jupiter price API (free, no key) ─────────────────────── */
const JUPITER_KNOWN: Record<string, string> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
  'So11111111111111111111111111111111111111112': 'SOL',
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263': 'BONK',
  'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm': 'WIF',
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN': 'JUP',
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': 'ETH',
}

async function fetchJupiterPrices(mints: string[]): Promise<Record<string, number>> {
  if (!mints.length) return {}
  try {
    const ids = mints.slice(0, 20).join(',')
    const r = await fetch(`https://price.jup.ag/v6/price?ids=${ids}`, {
      headers: { accept: 'application/json' }
    })
    if (!r.ok) return {}
    const data = await r.json() as { data?: Record<string, { price?: number }> }
    const result: Record<string, number> = {}
    for (const [mint, info] of Object.entries(data.data ?? {})) {
      if (info?.price) result[mint] = info.price
    }
    return result
  } catch { return {} }
}

export default function Portfolio({ wallet, prices, onSwap, onSend, onReceive, onCreateWallet, onImportWallet, onExplore }: Props) {
  const [assets, setAssets] = useState<Asset[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)

  const refresh = useCallback(async () => {
    if (!wallet) return
    setLoading(true)
    setLoadError('')
    try {
      const [solanaLib, ethersLib] = await Promise.all([import('@solana/web3.js'), import('ethers')])
      const rows: Asset[] = []
      const connection = new solanaLib.Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const pubkey = new solanaLib.PublicKey(wallet.solanaAddress)

      const [lamportsRes, tokenRes] = await Promise.allSettled([
        connection.getBalance(pubkey),
        connection.getParsedTokenAccountsByOwner(pubkey, {
          programId: new solanaLib.PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        }),
      ])
      if (lamportsRes.status === 'rejected' && tokenRes.status === 'rejected') {
        setLoadError('Could not read Solana balances. Check the network and retry.')
      } else if (lamportsRes.status === 'rejected' || tokenRes.status === 'rejected') {
        setLoadError('Some Solana balances could not be loaded.')
      }

      if (lamportsRes.status === 'fulfilled') {
        const sol = lamportsRes.value / solanaLib.LAMPORTS_PER_SOL
        rows.push({
          symbol: 'SOL', name: 'Solana', network: 'Solana', networkClass: 'sol',
          price: prices.solana ? `$${prices.solana.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : null,
          balance: `${sol.toFixed(4)} SOL`,
          balanceNum: sol,
          balanceFiat: prices.solana ? `$${(sol * prices.solana).toFixed(2)}` : null,
        })
      }

      if (tokenRes.status === 'fulfilled') {
        for (const acc of tokenRes.value.value) {
          const info = acc.account.data.parsed?.info
          const bal = info?.tokenAmount
          if (!bal || parseFloat(bal.uiAmountString) === 0) continue
          const mint = String(info?.mint || '')
          const isUsdc = mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
          const ui = parseFloat(bal.uiAmountString)
          const sym = isUsdc ? 'USDC' : mint.slice(0, 6).toUpperCase()
          rows.push({
            symbol: sym,
            name: isUsdc ? 'USD Coin' : sym,
            network: 'Solana', networkClass: 'sol',
            price: isUsdc && prices.usdCoin ? `$${prices.usdCoin.toFixed(4)}` : null,
            balance: `${ui.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym}`,
            balanceNum: ui,
            balanceFiat: isUsdc && prices.usdCoin ? `$${(ui * prices.usdCoin).toFixed(2)}` : null,
            mint,
          })
        }
      }

      try {
        const provider = new ethersLib.JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        const wei = await provider.getBalance(wallet.ethereumAddress)
        const eth = parseFloat(wei.toString()) / 1e18
        if (eth > 0.000001) {
          rows.push({
            symbol: 'ETH', name: 'Ethereum', network: 'Ethereum', networkClass: 'eth',
            price: prices.ethereum ? `$${prices.ethereum.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : null,
            balance: `${eth.toFixed(6)} ETH`,
            balanceNum: eth,
            balanceFiat: prices.ethereum ? `$${(eth * prices.ethereum).toFixed(2)}` : null,
          })
        }
      } catch { setLoadError(current => current ? `${current} Ethereum balance is also unavailable.` : 'Ethereum balance is unavailable.') }

      // Fetch real prices from Jupiter for all Solana tokens
      const solMints = rows.filter(r => r.mint && r.network === 'Solana').map(r => r.mint!)
      if (solMints.length) {
        const jupPrices = await fetchJupiterPrices(solMints)
        for (const row of rows) {
          if (!row.mint || !jupPrices[row.mint]) continue
          const p = jupPrices[row.mint]
          row.price = `$${p < 0.000001 ? p.toExponential(2) : p < 0.01 ? p.toFixed(6) : p.toFixed(4)}`
          const fiat = row.balanceNum * p
          row.balanceFiat = fiat > 0.001 ? `$${fiat.toFixed(2)}` : null
        }
      }

      setAssets(rows)
      setLastRefresh(new Date())
    } catch {
      setLoadError('Balances could not be refreshed. Check the network and retry.')
    } finally {
      setLoading(false)
    }
  }, [wallet, prices])

  useEffect(() => { if (wallet) refresh() }, [refresh, wallet])

  const totalUsd = assets.reduce((s, a) => {
    const v = parseFloat((a.balanceFiat ?? '0').replace('$', '').replace(',', ''))
    return s + (Number.isFinite(v) ? v : 0)
  }, 0)

  if (!wallet) return (
    <div className="portfolio-wrap">
      <MarketBar />
      <section className="private-overview">
        <header className="private-overview-heading"><span>Your personal workspace</span><h1>Make room for possibility.</h1><p>A clear view of your assets. A thoughtful way to move.</p></header>
        <div className="private-overview-grid">
          <article className="private-account">
            <div className="private-account-heading"><Shield size={22}/><span>Your wallet</span><small>Self-custody</small></div>
            <h2>Everything you hold.<br/>Entirely in your hands.</h2>
            <p>Create a wallet to see your balances, receive assets and review transactions here.</p>
            <div className="private-account-actions"><button className="welcome-enter" onClick={onCreateWallet}>Create wallet <ArrowLeftRight size={17}/></button><button className="btn-secondary" onClick={onImportWallet}><Download size={16}/> Import existing wallet</button></div>
            <div className="private-account-foot"><Shield size={15}/> Your private keys stay under your control.</div>
          </article>
          <article className="private-intelligence">
            <span>Research before your next move</span>
            <h2>A little more clarity.<br/>A better decision.</h2>
            <p>Explore asset research and verification services, with prices published by each provider.</p>
            <button onClick={() => onExplore('exchange')}>Explore intelligence <TrendingUp size={18}/></button>
          </article>
        </div>
        <div className="private-destinations">
          <button onClick={() => onExplore('markets')}><TrendingUp size={23}/><span><b>Markets</b><small>Prices, trends and your watchlist</small></span><span aria-hidden="true">↗</span></button>
          <button onClick={() => onExplore('payments')}><Send size={23}/><span><b>Payments</b><small>Review payment details in one place</small></span><span aria-hidden="true">↗</span></button>
          <button onClick={() => onExplore('bots')}><Zap size={23}/><span><b>Trading workspace</b><small>Strategies and execution policies</small></span><span aria-hidden="true">↗</span></button>
        </div>
        <div className="private-empty-assets"><div><h2>Your assets</h2><p>Your balances appear here after you create or import a wallet.</p></div><QrCode size={36}/></div>
      </section>
    </div>
  )

  /* ── WITH WALLET ───────────────────────────────────────── */
  const solAsset = assets.find(a => a.symbol === 'SOL')
  const ethAsset = assets.find(a => a.symbol === 'ETH')
  const usdcAsset = assets.find(a => a.symbol === 'USDC')

  return (
    <div className="portfolio-wrap">
      <MarketBar />

      {/* Value header */}
      <div style={{ padding: '24px 24px 0' }}>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.35)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 8 }}>
          PORTFOLIO VALUE
        </div>
        <div style={{ fontFamily: "'Space Grotesk',sans-serif", fontSize: 'clamp(32px,4vw,48px)', fontWeight: 300, letterSpacing: '-1.5px', color: '#F1F5F9', marginBottom: 12 }}>
          <span style={{ fontSize: '55%', color: 'rgba(255,255,255,.4)', verticalAlign: 'top', marginTop: '6%', display: 'inline-block', marginRight: 2 }}>$</span>
          {totalUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })}
        </div>
        {/* Chain balances — FIXED: each on its own row */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 16 }}>
          {[
            { sym: 'SOL',  val: solAsset  ? `${solAsset.balanceNum.toFixed(4)} SOL`   : '—', color: '#9945FF' },
            { sym: 'ETH',  val: ethAsset  ? `${ethAsset.balanceNum.toFixed(6)} ETH`   : '—', color: '#627EEA' },
            { sym: 'USDC', val: usdcAsset ? `${usdcAsset.balanceNum.toFixed(2)} USDC` : '—', color: '#2775CA' },
          ].filter(n => n.val !== '—' || assets.length === 0).map(n => (
            <div key={n.sym} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ width: 7, height: 7, borderRadius: '50%', background: n.color, flexShrink: 0 }} />
              <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 11, color: 'rgba(255,255,255,.5)', minWidth: 36 }}>{n.sym}</span>
              <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 11, color: 'rgba(255,255,255,.8)' }}>{n.val}</span>
            </div>
          ))}
        </div>

        {/* Quick actions */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 24 }}>
          <button onClick={onSwap} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '9px 18px', background: '#0066FF', color: '#fff', border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
            <ArrowLeftRight size={14} /> Swap
          </button>
          <button onClick={onSend} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 16px', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.1)', borderRadius: 8, color: 'rgba(255,255,255,.8)', fontSize: 13, cursor: 'pointer' }}>
            <Send size={14} /> Send
          </button>
          <button onClick={onReceive} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 16px', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.1)', borderRadius: 8, color: 'rgba(255,255,255,.8)', fontSize: 13, cursor: 'pointer' }}>
            <QrCode size={14} /> Receive
          </button>
          <button onClick={refresh} disabled={loading} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.08)', borderRadius: 8, color: 'rgba(255,255,255,.5)', fontSize: 11, cursor: 'pointer', marginLeft: 'auto', fontFamily: "'JetBrains Mono',monospace", letterSpacing: '.04em' }}>
            <RefreshCw size={11} className={loading ? 'spin' : ''} />
            {lastRefresh ? lastRefresh.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Asset table */}
      <div style={{ padding: '0 24px 24px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid rgba(255,255,255,.06)' }}>
          <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.35)', textTransform: 'uppercase', letterSpacing: '.1em' }}>YOUR ASSETS</span>
          <button onClick={() => onExplore('markets')} style={{ display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', color: 'rgba(255,255,255,.55)', fontSize: 11, cursor: 'pointer' }}>
            <Zap size={11} /> Explore market signals
          </button>
        </div>

        {loading && assets.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 32, color: 'rgba(255,255,255,.3)' }}>
            <RefreshCw size={22} className="spin" style={{ display: 'block', margin: '0 auto 10px' }} />
            Loading assets…
          </div>
        ) : (
          <table className="asset-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.3)', textTransform: 'uppercase', letterSpacing: '.08em', padding: '0 10px 10px', textAlign: 'left', fontWeight: 400 }}>Asset</th>
                <th style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.3)', textTransform: 'uppercase', letterSpacing: '.08em', padding: '0 10px 10px', textAlign: 'left', fontWeight: 400 }}>Network</th>
                <th style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.3)', textTransform: 'uppercase', letterSpacing: '.08em', padding: '0 10px 10px', textAlign: 'left', fontWeight: 400 }}>Price</th>
                <th style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.3)', textTransform: 'uppercase', letterSpacing: '.08em', padding: '0 10px 10px', textAlign: 'left', fontWeight: 400 }}>Balance</th>
                <th style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.3)', textTransform: 'uppercase', letterSpacing: '.08em', padding: '0 10px 10px', textAlign: 'right', fontWeight: 400 }}>Value</th>
              </tr>
            </thead>
            <tbody>
              {assets.map((asset, i) => <AssetRow key={i} asset={asset} />)}
              {assets.length === 0 && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: 'rgba(255,255,255,.25)', fontSize: 12 }}>
                    No assets found — connect Phantom or MetaMask for external balances
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
        <div style={{ fontSize: 9, color: 'rgba(255,255,255,.4)', textAlign: 'right', marginTop: 8, fontFamily: "'JetBrains Mono',monospace" }}>
          Balance and valuations from connected public networks and live price providers. Unavailable prices are shown as —.
        </div>
      {loadError && <div role="alert" className="market-feedback">{loadError} <button onClick={refresh}>Retry</button></div>}
      </div>
    </div>
  )
}
