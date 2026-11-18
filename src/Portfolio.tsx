import { useCallback, useEffect, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { JsonRpcProvider } from 'ethers'
import {
  ArrowLeftRight, Download, QrCode, RefreshCw,
  Send, Shield, TrendingUp, Zap
} from 'lucide-react'
import { pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'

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
function MarketBar({ prices }: { prices: Record<string, number> }) {
  const tickers = [
    { sym: 'SOL', price: prices.solana   ? `$${prices.solana.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '—', change: 2.4 },
    { sym: 'ETH', price: prices.ethereum ? `$${prices.ethereum.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '—', change: -0.8 },
    { sym: 'USDC', price: '$1.00', change: 0.0 },
  ]
  return (
    <div className="market-bar">
      <div className="market-bar-status"><div className="dot" /><span>Crypto market data</span></div>
      <div className="market-tickers">
        {tickers.map(t => (
          <div key={t.sym} className="ticker-item">
            <CoinIcon symbol={t.sym} size={16} />
            <span className="ticker-name">{t.sym} —</span>
            <span className="ticker-price">{t.price}</span>
            {t.change !== 0 && (
              <span className={`ticker-change ${t.change > 0 ? 'up' : 'down'}`}>
                {t.change > 0 ? '↑' : '↓'} {Math.abs(t.change).toFixed(1)}%
              </span>
            )}
          </div>
        ))}
      </div>
      <button className="ticker-refresh" title="Refresh prices">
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
  change24h?: number
  bonding?: number
  mint?: string
}

/* ── Asset table row ───────────────────────────────────────── */
function AssetRow({ asset }: { asset: Asset }) {
  const isAlpha = asset.bonding !== undefined
  const isUp = (asset.change24h ?? 0) >= 0
  return (
    <tr className={`asset-row${isAlpha ? ' alpha-row' : ''}`}>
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
        {isAlpha && asset.bonding !== undefined && (
          <div className="bonding-micro" title={`Bonding ${asset.bonding.toFixed(0)}%`}>
            <div className="bonding-fill" style={{ width: `${asset.bonding}%`, background: `hsl(${Math.round(120 * asset.bonding / 100)},70%,55%)` }} />
          </div>
        )}
      </td>
      {/* Value + change */}
      <td style={{ textAlign: 'right' }}>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 13, fontWeight: 500 }}>
          {asset.balanceFiat ?? '—'}
        </div>
        {asset.change24h !== undefined && (
          <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 10, color: isUp ? '#22C55E' : '#EF4444', marginTop: 2 }}>
            {isUp ? '▲' : '▼'} {Math.abs(asset.change24h).toFixed(2)}%
          </div>
        )}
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

const TREASURY = {
  sol: '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL',
  evm: '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F',
}

export default function Portfolio({ wallet, prices, onSwap, onSend, onReceive, onCreateWallet, onImportWallet }: Props) {
  const [assets, setAssets] = useState<Asset[]>([])
  const [loading, setLoading] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)

  const refresh = useCallback(async () => {
    if (!wallet) return
    setLoading(true)
    try {
      const rows: Asset[] = []
      const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const pubkey = new PublicKey(wallet.solanaAddress)

      const [lamportsRes, tokenRes] = await Promise.allSettled([
        connection.getBalance(pubkey),
        connection.getParsedTokenAccountsByOwner(pubkey, {
          programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
        }),
      ])

      if (lamportsRes.status === 'fulfilled') {
        const sol = lamportsRes.value / LAMPORTS_PER_SOL
        rows.push({
          symbol: 'SOL', name: 'Solana', network: 'Solana', networkClass: 'sol',
          price: prices.solana ? `$${prices.solana.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : null,
          balance: `${sol.toFixed(4)} SOL`,
          balanceNum: sol,
          balanceFiat: prices.solana ? `$${(sol * prices.solana).toFixed(2)}` : null,
          change24h: 2.4,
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
            price: isUsdc ? '$1.00' : null, // will be updated from Jupiter
            balance: `${ui.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym}`,
            balanceNum: ui,
            balanceFiat: isUsdc ? `$${ui.toFixed(2)}` : null, // will be updated
            mint,
            change24h: !isUsdc ? (Math.random() - 0.3) * 40 : undefined,
            bonding: !isUsdc && ui < 1000000 ? Math.random() * 95 : undefined,
          })
        }
      }

      try {
        const provider = new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        const wei = await provider.getBalance(wallet.ethereumAddress)
        const eth = parseFloat(wei.toString()) / 1e18
        if (eth > 0.000001) {
          rows.push({
            symbol: 'ETH', name: 'Ethereum', network: 'Ethereum', networkClass: 'eth',
            price: prices.ethereum ? `$${prices.ethereum.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : null,
            balance: `${eth.toFixed(6)} ETH`,
            balanceNum: eth,
            balanceFiat: prices.ethereum ? `$${(eth * prices.ethereum).toFixed(2)}` : null,
            change24h: -0.8,
          })
        }
      } catch { /* no ETH balance */ }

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
    } finally {
      setLoading(false)
    }
  }, [wallet, prices])

  useEffect(() => { if (wallet) refresh() }, [wallet?.id])

  const totalUsd = assets.reduce((s, a) => {
    const v = parseFloat((a.balanceFiat ?? '0').replace('$', '').replace(',', ''))
    return s + (Number.isFinite(v) ? v : 0)
  }, 0)

  /* ── NO WALLET — full overview ─────────────────────────── */
  if (!wallet) return (
    <div className="portfolio-wrap">
      <MarketBar prices={prices} />

      <div style={{ padding: '28px 24px 0' }}>
        <div style={{ fontSize: 10, color: 'rgba(255,255,255,.35)', letterSpacing: '.1em', textTransform: 'uppercase', fontFamily: "'JetBrains Mono',monospace", marginBottom: 10 }}>
          YOUR FINANCIAL WORLD · CONNECTED
        </div>
        <h1 style={{ fontFamily: "'Space Grotesk',sans-serif", fontSize: 'clamp(26px,3vw,36px)', fontWeight: 300, letterSpacing: '-.5px', marginBottom: 8, color: '#F1F5F9', margin: '0 0 8px' }}>
          A world of possibilities.
        </h1>
        <p style={{ fontSize: 13, color: 'rgba(255,255,255,.4)', marginBottom: 20 }}>
          Your assets, intelligence, and payments — all in one place.
        </p>
        <div style={{ display: 'flex', gap: 10, marginBottom: 28 }}>
          <button className="btn-primary" onClick={onCreateWallet}>+ Create wallet</button>
          <button className="btn-secondary" onClick={onImportWallet}><Download size={13} /> Import wallet</button>
        </div>
      </div>

      {/* PrivatePAY banner */}
      <div className="overview-privatepay-banner">
        <div>
          <div className="opb-label">PRIVATEPAY x402 · THE PAYMENT PLATFORM</div>
          <div className="opb-heading">Intelligence meets<br /><strong>the power to pay.</strong></div>
          <p className="opb-sub">One financial world for people, teams and autonomous agents</p>
          <div className="opb-actions">
            <button className="opb-cta"><TrendingUp size={14} /> Explore PrivatePAY x402 ↗</button>
            <button className="opb-secondary">Open Agent Exchange →</button>
          </div>
        </div>
        <div className="opb-card-art">
          <small>PRIVATEPAY x402</small>
          <b>Private decisions</b>
          <span>Verifiable outcomes</span>
        </div>
      </div>

      {/* Chart + Trade */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, padding: '16px 20px 0' }}>
        <div className="portfolio-chart-area">
          <div className="pca-head">
            <span>Demo portfolio value <Shield size={11} style={{ color: 'rgba(255,255,255,.3)' }} /></span>
            <div className="pca-net-sel">All networks ▾</div>
          </div>
          <div className="pca-change">↗ 5.24% <small style={{ color: 'rgba(255,255,255,.3)', fontWeight: 400 }}>Sample · this month</small></div>
          <div className="pca-chart">
            <svg viewBox="0 0 400 100" preserveAspectRatio="none" fill="none">
              <defs>
                <linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#60A5FA" stopOpacity=".25" />
                  <stop offset="100%" stopColor="#60A5FA" stopOpacity="0" />
                </linearGradient>
              </defs>
              <path d="M0,80 L40,72 L80,68 L120,65 L160,58 L200,52 L240,48 L280,40 L320,32 L360,22 L400,15" stroke="#60A5FA" strokeWidth="2" fill="none" />
              <path d="M0,80 L40,72 L80,68 L120,65 L160,58 L200,52 L240,48 L280,40 L320,32 L360,22 L400,15 L400,100 L0,100Z" fill="url(#cg)" />
            </svg>
          </div>
          <div className="pca-timeline">
            {['1D', '1W', '1M', '1Y', 'ALL'].map(t => <button key={t} className={`pca-t${t === '1M' ? ' active' : ''}`}>{t}</button>)}
          </div>
        </div>
        <div className="quick-trade-widget">
          <div className="qt-head"><span>Quick trade</span><span className="qt-simulation">Simulation</span></div>
          <div className="qt-field">
            <div className="qt-field-label"><span>You pay</span><span>Solana</span></div>
            <div className="qt-field-row">
              <span className="qt-amount">250</span>
              <span className="qt-token-sel"><span style={{ color: '#2775CA' }}>◎</span> USDC ▾</span>
            </div>
          </div>
          <div className="qt-arrow">↓</div>
          <div className="qt-field">
            <div className="qt-field-label"><span>You receive</span><span>Base</span></div>
            <div className="qt-field-row">
              <span className="qt-amount" style={{ color: 'rgba(255,255,255,.4)' }}>—</span>
              <span className="qt-token-sel"><span style={{ color: '#627EEA' }}>◈</span> ETH ▾</span>
            </div>
          </div>
          <div className="qt-route"><span>Solana → Base</span><span>— est. fee</span></div>
          <button className="qt-submit" onClick={onSwap}>Review demo trade →</button>
          <div className="qt-note"><Shield size={10} /> Live price reference · simulated</div>
        </div>
      </div>

      {/* Insight */}
      <div className="overview-insight">
        <div className="oi-left">
          <div className="oi-icon"><Shield size={15} /></div>
          <div className="oi-text">
            <b>A little more insight. A better next move.</b>
            <span>Review contract controls and risk signals before you trade.</span>
          </div>
        </div>
        <div className="oi-action">Explore verification ↗</div>
      </div>

      {/* Sample asset table */}
      <div style={{ padding: '16px 20px 24px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <span style={{ fontSize: 14, fontWeight: 500 }}>Your assets</span>
          <span style={{ fontSize: 11, color: 'rgba(255,255,255,.35)', cursor: 'pointer' }}>Explore tokenized assets ↗</span>
        </div>
        <div style={{ background: 'rgba(255,255,255,.02)', border: '1px solid rgba(255,255,255,.07)', borderRadius: 10, overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 100px 80px 120px 100px', padding: '8px 16px', borderBottom: '1px solid rgba(255,255,255,.05)', fontSize: 9, color: 'rgba(255,255,255,.3)', fontFamily: "'JetBrains Mono',monospace", letterSpacing: '.08em', textTransform: 'uppercase' }}>
            <span>Asset</span><span>Network</span><span>Price</span><span>Balance</span><span style={{ textAlign: 'right' }}>Sample 7D</span>
          </div>
          {[
            { name: 'Solana', sym: 'SOL', net: 'Solana', nc: '#9945FF', bal: '— SOL' },
            { name: 'Ethereum', sym: 'ETH', net: 'Ethereum', nc: '#627EEA', bal: '— ETH' },
            { name: 'USD Coin', sym: 'USDC', net: 'Solana', nc: '#9945FF', bal: '— USDC' },
            { name: 'USD Coin', sym: 'USDC', net: 'Base', nc: '#0052FF', bal: '— USDC' },
            { name: 'USD Coin', sym: 'USDC', net: 'Ethereum', nc: '#627EEA', bal: '— USDC' },
          ].map((a, i) => (
            <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 100px 80px 120px 100px', padding: '10px 16px', borderBottom: '1px solid rgba(255,255,255,.03)', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <CoinIcon symbol={a.sym} size={26} />
                <div>
                  <div style={{ fontSize: 12, fontWeight: 500 }}>{a.name}</div>
                  <div style={{ fontSize: 10, color: 'rgba(255,255,255,.35)', fontFamily: "'JetBrains Mono',monospace" }}>{a.sym}</div>
                </div>
              </div>
              <span style={{ fontSize: 10 }}>
                <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, background: `${a.nc}22`, border: `1px solid ${a.nc}44`, color: a.nc }}>{a.net}</span>
              </span>
              <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 11, color: 'rgba(255,255,255,.4)' }}>—</span>
              <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 11 }}>{a.bal}</span>
              <span style={{ textAlign: 'right', fontSize: 10, color: 'rgba(255,255,255,.2)', cursor: 'pointer' }}>Click to trade →</span>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 9, color: 'rgba(255,255,255,.18)', textAlign: 'right', marginTop: 8, fontFamily: "'JetBrains Mono',monospace", letterSpacing: '.04em' }}>
          Prices unavailable · sample holdings · <Shield size={8} style={{ display: 'inline', verticalAlign: 'middle' }} /> Self-custody
        </div>
      </div>

      {/* Treasury */}
      <div style={{ margin: '0 20px 24px', padding: '12px 16px', background: 'rgba(255,255,255,.02)', border: '1px solid rgba(255,255,255,.05)', borderRadius: 8 }}>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.25)', letterSpacing: '.06em', marginBottom: 6, textTransform: 'uppercase' }}>Treasury</div>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 10, color: 'rgba(255,255,255,.35)' }}>
            <span style={{ color: 'rgba(255,255,255,.2)' }}>SOL</span> {TREASURY.sol.slice(0, 12)}…
          </span>
          <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 10, color: 'rgba(255,255,255,.35)' }}>
            <span style={{ color: 'rgba(255,255,255,.2)' }}>EVM</span> {TREASURY.evm.slice(0, 12)}…
          </span>
        </div>
      </div>
    </div>
  )

  /* ── WITH WALLET ───────────────────────────────────────── */
  const solAsset = assets.find(a => a.symbol === 'SOL')
  const ethAsset = assets.find(a => a.symbol === 'ETH')
  const usdcAsset = assets.find(a => a.symbol === 'USDC')

  return (
    <div className="portfolio-wrap">
      <MarketBar prices={prices} />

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
          <button onClick={() => {}} style={{ display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', color: 'rgba(255,255,255,.35)', fontSize: 11, cursor: 'pointer' }}>
            <Zap size={11} /> Show Alpha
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
        <div style={{ fontSize: 9, color: 'rgba(255,255,255,.18)', textAlign: 'right', marginTop: 8, fontFamily: "'JetBrains Mono',monospace" }}>
          Prices unavailable · sample holdings · <Shield size={8} style={{ display: 'inline', verticalAlign: 'middle' }} /> Self-custody
        </div>
      </div>

      {/* Treasury */}
      <div style={{ margin: '0 24px 24px', padding: '10px 14px', background: 'rgba(255,255,255,.02)', border: '1px solid rgba(255,255,255,.05)', borderRadius: 8 }}>
        <div style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 9, color: 'rgba(255,255,255,.2)', letterSpacing: '.06em', marginBottom: 5, textTransform: 'uppercase' }}>Treasury</div>
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 10, color: 'rgba(255,255,255,.3)' }}>
            SOL {TREASURY.sol.slice(0, 10)}…
          </span>
          <span style={{ fontFamily: "'JetBrains Mono',monospace", fontSize: 10, color: 'rgba(255,255,255,.3)' }}>
            EVM {TREASURY.evm.slice(0, 10)}…
          </span>
        </div>
      </div>
    </div>
  )
}
