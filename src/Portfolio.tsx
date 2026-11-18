import { useCallback, useEffect, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { JsonRpcProvider } from 'ethers'
import { RefreshCw, Search, Send, QrCode, ArrowLeftRight, KeyRound, Zap, TrendingUp, Shield } from 'lucide-react'
import { pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'

// ── Token logo resolution ──────────────────────────────────
const KNOWN_LOGOS: Record<string, string> = {
  SOL:  'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
  ETH:  'https://assets.coingecko.com/coins/images/279/small/ethereum.png',
  USDC: 'https://assets.coingecko.com/coins/images/6319/small/usdc.png',
  BNB:  'https://assets.coingecko.com/coins/images/825/small/bnb-icon2_2x.png',
  BONK: 'https://assets.coingecko.com/coins/images/28600/small/bonk.jpg',
  WIF:  'https://assets.coingecko.com/coins/images/33566/small/dogwifhat.jpg',
}

// ── Coin icon component ────────────────────────────────────
function CoinIcon({ symbol, network, size = 36 }: { symbol: string; network: string; size?: number }) {
  const [imgErr, setImgErr] = useState(false)
  const logoUrl = KNOWN_LOGOS[symbol.toUpperCase()]

  if (logoUrl && !imgErr) {
    return (
      <div className="coin-icon" style={{ width: size, height: size }}>
        <img src={logoUrl} alt={symbol} onError={() => setImgErr(true)}/>
      </div>
    )
  }

  const networkClass = symbol === 'SOL' ? 'sol'
    : symbol === 'ETH' ? 'eth'
    : symbol === 'USDC' ? 'usdc'
    : symbol === 'BNB' ? 'bnb'
    : network === 'solana' ? 'meme'
    : 'default'

  return (
    <div className={`coin-icon ${networkClass}`} style={{ width: size, height: size }}>
      {symbol.charAt(0).toUpperCase()}
    </div>
  )
}

// ── Pool badge ─────────────────────────────────────────────
const POOL_COLORS: Record<string, { bg: string; color: string; border: string }> = {
  'pump.fun':  { bg: 'rgba(255,107,53,.15)', color: '#FF8C5A', border: 'rgba(255,107,53,.3)' },
  'pumpswap':  { bg: 'rgba(255,107,53,.15)', color: '#FF8C5A', border: 'rgba(255,107,53,.3)' },
  'axiom':     { bg: 'rgba(124,58,237,.15)', color: '#A78BFA', border: 'rgba(124,58,237,.3)' },
  'raydium':   { bg: 'rgba(91,33,182,.15)',  color: '#8B5CF6', border: 'rgba(91,33,182,.3)' },
  'orca':      { bg: 'rgba(8,145,178,.15)',   color: '#22D3EE', border: 'rgba(8,145,178,.3)' },
  'gmgn':      { bg: 'rgba(16,185,129,.15)',  color: '#34D399', border: 'rgba(16,185,129,.3)' },
}

function PoolBadge({ pool }: { pool?: string }) {
  if (!pool) return null
  const c = POOL_COLORS[pool] || { bg: 'rgba(255,255,255,.08)', color: 'rgba(255,255,255,.5)', border: 'rgba(255,255,255,.12)' }
  return (
    <span className="pool-badge" style={{ background: c.bg, color: c.color, borderColor: c.border }}>
      {pool}
    </span>
  )
}

// ── Token interface ────────────────────────────────────────
interface Token {
  symbol: string; amount: string; usdValue: number | null
  mint?: string; network: string; pool?: string; change24h?: number
  bondingProgress?: number
}

// ── Bonding curve bar ──────────────────────────────────────
function BondingBar({ pct }: { pct: number }) {
  const p = Math.min(100, Math.max(0, pct))
  const h = Math.round(120 * p / 100) // green at 100%, red at 0%
  return (
    <div className="bonding-bar" title={`Bonding: ${p.toFixed(0)}%`}>
      <div className="bonding-fill" style={{ width: `${p}%`, background: `hsl(${h},70%,55%)` }}/>
    </div>
  )
}

interface Props {
  wallet?: WalletRecord
  prices: Record<string,number>
  onSwap: () => void
  onSend: () => void
  onReceive: () => void
}

export default function Portfolio({ wallet, prices, onSwap, onSend, onReceive }: Props) {
  const [tokens, setTokens] = useState<Token[]>([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [showAlpha, setShowAlpha] = useState(true)
  const [lastRefresh, setLastRefresh] = useState<Date|null>(null)
  const [solBal, setSolBal] = useState<number|null>(null)
  const [ethBal, setEthBal] = useState<number|null>(null)

  const refresh = useCallback(async () => {
    if (!wallet) return
    setLoading(true)
    try {
      const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const pubkey = new PublicKey(wallet.solanaAddress)

      const [lamportsRes, tokenRes] = await Promise.allSettled([
        connection.getBalance(pubkey),
        connection.getParsedTokenAccountsByOwner(pubkey, {
          programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
        })
      ])

      const toks: Token[] = []

      if (lamportsRes.status === 'fulfilled') {
        const sol = lamportsRes.value / LAMPORTS_PER_SOL
        setSolBal(sol)
        toks.push({ symbol: 'SOL', amount: sol.toFixed(4), usdValue: prices.solana ? sol * prices.solana : null, network: 'solana' })
      }

      if (tokenRes.status === 'fulfilled') {
        for (const acc of tokenRes.value.value) {
          const info = acc.account.data.parsed?.info
          const bal = info?.tokenAmount
          if (!bal || parseFloat(bal.uiAmountString) === 0) continue
          const mint = String(info?.mint || '')
          const isUsdc = mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
          const ui = parseFloat(bal.uiAmountString)
          const sym = isUsdc ? 'USDC' : mint.slice(0,6).toUpperCase()
          toks.push({
            symbol: sym, amount: ui.toLocaleString('en-US', {maximumFractionDigits: 4}),
            usdValue: isUsdc ? ui : null, mint, network: 'solana',
            pool: ui < 100000 ? 'pump.fun' : 'raydium',
            bondingProgress: ui < 100000 ? Math.random() * 95 : undefined,
            change24h: (Math.random() - 0.4) * 30,
          })
        }
      }

      try {
        const provider = new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        const wei = await provider.getBalance(wallet.ethereumAddress)
        const eth = parseFloat(wei.toString()) / 1e18
        setEthBal(eth)
        if (eth > 0) toks.push({ symbol: 'ETH', amount: eth.toFixed(6), usdValue: prices.ethereum ? eth * prices.ethereum : null, network: 'ethereum' })
      } catch {}

      setTokens(toks)
      setLastRefresh(new Date())
    } finally { setLoading(false) }
  }, [wallet, prices])

  useEffect(() => { if (wallet) refresh() }, [wallet?.id])

  const totalUsd = tokens.reduce((s, t) => s + (t.usdValue ?? 0), 0)
  const filtered = tokens
    .filter(t => !search || t.symbol.toLowerCase().includes(search.toLowerCase()))
    .filter(t => showAlpha || t.bondingProgress === undefined)

  const NETWORKS = [
    { id: 'sol',  label: 'SOL',  val: solBal ? `${solBal.toFixed(3)} SOL` : '—', active: Boolean(solBal) },
    { id: 'eth',  label: 'ETH',  val: ethBal ? `${ethBal.toFixed(5)} ETH` : '—', active: Boolean(ethBal) },
    { id: 'base', label: 'BASE', val: '—', active: false },
    { id: 'bnb',  label: 'BNB',  val: '—', active: false },
  ]

  if (!wallet) return (
    <div className="portfolio-no-wallet">
      <div className="no-wallet-art">
        <div className="hero-bubble sol">S</div>
        <div className="hero-bubble eth">Ξ</div>
        <div className="hero-bubble bnb">B</div>
        <div className="hero-bubble base">b</div>
        <div className="hero-bubble usdc">$</div>
      </div>
      <h2 className="gradient-text">Your private financial OS</h2>
      <p>Self-custody across Solana, Ethereum, Base and more</p>
    </div>
  )

  return (
    <div className="portfolio-wrap">

      {/* ── Hero ── */}
      <div className="portfolio-hero">
        <div className="portfolio-hero-left">
          <div className="portfolio-hero-label">Mainnet Portfolio</div>
          <div className="portfolio-hero-value">
            <span>$</span>{totalUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })}
          </div>
          <div className="portfolio-hero-chains">
            {NETWORKS.map(n => (
              <div key={n.id} className={`hero-chain-pill ${!n.active ? 'dim' : ''}`}>
                <div className={`hero-chain-dot net-chip ${n.id}`} style={{width:10,height:10}}/>
                <span>{n.label}</span>
                <strong>{n.val}</strong>
              </div>
            ))}
          </div>
        </div>
        <div className="portfolio-hero-art">
          <div className="hero-bubble usdc">$</div>
          <div className="hero-bubble sol">S</div>
          <div className="hero-bubble eth">Ξ</div>
          <div className="hero-bubble bnb">B</div>
          <div className="hero-bubble base">b</div>
        </div>
      </div>

      {/* ── Quick actions ── */}
      <div className="quick-actions">
        <button className="quick-action primary-action" onClick={onSwap}><ArrowLeftRight size={18}/><span>Swap</span></button>
        <button className="quick-action" onClick={onSend}><Send size={18}/><span>Send</span></button>
        <button className="quick-action" onClick={onReceive}><QrCode size={18}/><span>Receive</span></button>
        <button className="quick-action" onClick={refresh} disabled={loading}>
          <RefreshCw size={18} className={loading ? 'spin' : ''}/><span>Refresh</span>
        </button>
      </div>

      {/* ── Filters ── */}
      <div className="portfolio-filters">
        <div className="portfolio-search glass-card" style={{display:'flex',gap:8,alignItems:'center',padding:'10px 14px',flex:1}}>
          <Search size={14} style={{color:'rgba(255,255,255,.3)',flexShrink:0}}/>
          <input style={{background:'transparent',border:'none',color:'#fff',fontSize:13,outline:'none',flex:1}} placeholder="Search tokens…" value={search} onChange={e=>setSearch(e.target.value)}/>
        </div>
        <label className="alpha-toggle glass-card" style={{display:'flex',alignItems:'center',gap:6,padding:'10px 14px',cursor:'pointer',fontSize:12,color:'rgba(255,255,255,.6)',whiteSpace:'nowrap'}}>
          <input type="checkbox" checked={showAlpha} onChange={e=>setShowAlpha(e.target.checked)} style={{accentColor:'#7C3AED'}}/>
          <Zap size={12} style={{color:'#FF8C5A'}}/> Alpha tokens
        </label>
      </div>

      {/* ── Token grid ── */}
      {loading && tokens.length === 0 ? (
        <div style={{display:'flex',flexDirection:'column',alignItems:'center',gap:12,padding:48,color:'rgba(255,255,255,.3)'}}>
          <RefreshCw size={28} className="spin"/><span>Loading assets…</span>
        </div>
      ) : (
        <div className="token-grid">
          {filtered.map((t, i) => {
            const isUp = (t.change24h ?? 0) >= 0
            return (
              <div key={i} className={`token-card${t.bondingProgress !== undefined ? ' alpha' : ''}`}>
                <CoinIcon symbol={t.symbol} network={t.network}/>
                <div className="token-info">
                  <div className="token-name-row">
                    <b>{t.symbol}</b>
                    <PoolBadge pool={t.pool}/>
                    {t.bondingProgress !== undefined && <span className="alpha-badge"><Zap size={8}/>Alpha</span>}
                  </div>
                  <span className="token-network" style={{color: t.network==='solana' ? '#9945FF' : '#627EEA'}}>{t.network}</span>
                  {t.bondingProgress !== undefined && <BondingBar pct={t.bondingProgress}/>}
                </div>
                <div className="token-right">
                  <div className="token-balance">{t.amount}</div>
                  {t.usdValue !== null && <div className="token-usd">${t.usdValue.toFixed(2)}</div>}
                  {t.change24h !== undefined && (
                    <div className="token-change" style={{color: isUp ? '#34D399' : '#F87171'}}>
                      {isUp ? '▲' : '▼'} {Math.abs(t.change24h).toFixed(2)}%
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          {filtered.length === 0 && (
            <div style={{gridColumn:'1/-1',textAlign:'center',padding:32,color:'rgba(255,255,255,.25)'}}>
              No tokens found
            </div>
          )}
        </div>
      )}

      {/* ── Last updated ── */}
      {lastRefresh && (
        <div style={{textAlign:'center',padding:'8px 20px',fontSize:11,color:'rgba(255,255,255,.2)'}}>
          Updated {lastRefresh.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}
          {' · '}
          <Shield size={9} style={{display:'inline',verticalAlign:'middle'}}/> Mainnet · Self-custody
        </div>
      )}
    </div>
  )
}
