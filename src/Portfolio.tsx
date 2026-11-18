import { useCallback, useEffect, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { JsonRpcProvider } from 'ethers'
import { ArrowLeftRight, Download, QrCode, RefreshCw, Send, Shield, TrendingUp, Zap } from 'lucide-react'
import { pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'

/* ── Coin icon ─────────────────────────────────────────────── */
const LOGOS: Record<string,string> = {
  SOL:  'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
  ETH:  'https://assets.coingecko.com/coins/images/279/small/ethereum.png',
  USDC: 'https://assets.coingecko.com/coins/images/6319/small/usdc.png',
  BNB:  'https://assets.coingecko.com/coins/images/825/small/bnb-icon2_2x.png',
}
function CoinIcon({ symbol, size = 32 }: { symbol: string; size?: number }) {
  const [err, setErr] = useState(false)
  const url = LOGOS[symbol.toUpperCase()]
  if (url && !err) return (
    <div className="coin-icon" style={{width:size,height:size}}>
      <img src={url} alt={symbol} onError={()=>setErr(true)}/>
    </div>
  )
  const cls = symbol==='SOL'?'sol':symbol==='ETH'?'eth':symbol==='USDC'?'usdc':symbol==='BNB'?'bnb':'meme'
  return <div className={`coin-icon ${cls}`} style={{width:size,height:size}}>{symbol.charAt(0)}</div>
}

/* ── Market ticker ─────────────────────────────────────────── */
interface Ticker { symbol: string; price: string; change: number; network: string }
function MarketBar({ prices }: { prices: Record<string,number> }) {
  const [loading, setLoading] = useState(false)
  const tickers: Ticker[] = [
    { symbol: 'SOL', price: prices.solana ? `$${prices.solana.toLocaleString('en-US',{maximumFractionDigits:2})}` : '—', change: 2.4, network: 'Solana' },
    { symbol: 'ETH', price: prices.ethereum ? `$${prices.ethereum.toLocaleString('en-US',{maximumFractionDigits:2})}` : '—', change: -0.8, network: 'Ethereum' },
    { symbol: 'USDC', price: '$1.00', change: 0.0, network: 'Multi-chain' },
  ]
  return (
    <div className="market-bar">
      <div className="market-bar-status">
        <div className="dot"/>
        <span>Crypto market data</span>
      </div>
      <div className="market-tickers">
        {tickers.map(t => (
          <div key={t.symbol} className="ticker-item">
            <CoinIcon symbol={t.symbol} size={16}/>
            <span className="ticker-name">{t.symbol} —</span>
            <span className="ticker-price">{t.price}</span>
            {t.change !== 0 && (
              <span className={`ticker-change ${t.change > 0 ? 'up' : 'down'}`}>
                {t.change > 0 ? '↑' : '↓'} {Math.abs(t.change).toFixed(1)}%
              </span>
            )}
          </div>
        ))}
      </div>
      <button className="ticker-refresh" onClick={() => setLoading(true)} title="Refresh">
        <RefreshCw size={11} className={loading ? 'spin' : ''}/> Refresh prices
      </button>
    </div>
  )
}

/* ── Asset row ─────────────────────────────────────────────── */
interface Asset {
  symbol: string; name: string; network: string; networkClass: string
  price: string | null; balance: string; balanceFiat: string | null
  change24h?: number; bonding?: number; mint?: string
}

function AssetRow({ asset }: { asset: Asset }) {
  const isAlpha = asset.bonding !== undefined
  const isUp = (asset.change24h ?? 0) >= 0
  return (
    <tr className={`asset-row ${isAlpha ? 'alpha-row' : ''}`}>
      <td>
        <div className="asset-cell-name">
          <CoinIcon symbol={asset.symbol} size={32}/>
          <div className="asset-name-text">
            <b>{asset.name}</b>
            <span>{asset.mint ? `${asset.mint.slice(0,8)}…` : asset.symbol}</span>
          </div>
        </div>
      </td>
      <td className="asset-network-col">
        <span className={`net-pill ${asset.networkClass}`}>{asset.network}</span>
      </td>
      <td className="asset-price-col">{asset.price ?? '—'}</td>
      <td className="asset-balance-col">
        {asset.balance}
        {isAlpha && asset.bonding !== undefined && (
          <div className="bonding-micro" title={`Bonding ${asset.bonding.toFixed(0)}%`}>
            <div className="bonding-micro-fill" style={{width:`${asset.bonding}%`,background:`hsl(${Math.round(120*asset.bonding/100)},70%,55%)`}}/>
          </div>
        )}
      </td>
      <td className="asset-value-col">
        <div className="asset-trend">
          {asset.change24h !== undefined && (
            <span className={isUp ? 'trend-up' : 'trend-down'}>
              {isUp ? '▲' : '▼'}{Math.abs(asset.change24h).toFixed(2)}%
            </span>
          )}
          <span>{asset.balanceFiat ?? '—'}</span>
        </div>
      </td>
    </tr>
  )
}

/* ── Main component ────────────────────────────────────────── */
interface Props {
  wallet?: WalletRecord
  prices: Record<string,number>
  onSwap: () => void
  onSend: () => void
  onReceive: () => void
  onCreateWallet?: () => void
  onImportWallet?: () => void
}

const TREASURY = { sol: '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL', evm: '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F' }

export default function Portfolio({ wallet, prices, onSwap, onSend, onReceive, onCreateWallet, onImportWallet }: Props) {
  const [assets, setAssets] = useState<Asset[]>([])
  const [loading, setLoading] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<Date|null>(null)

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
          programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
        })
      ])

      if (lamportsRes.status === 'fulfilled') {
        const sol = lamportsRes.value / LAMPORTS_PER_SOL
        rows.push({
          symbol: 'SOL', name: 'Solana', network: 'Solana', networkClass: 'sol',
          price: prices.solana ? `$${prices.solana.toLocaleString('en-US',{maximumFractionDigits:2})}` : null,
          balance: `${sol.toFixed(4)} SOL`,
          balanceFiat: prices.solana ? `$${(sol*prices.solana).toFixed(2)}` : null,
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
          const sym = isUsdc ? 'USDC' : mint.slice(0,6).toUpperCase()
          const isMeme = !isUsdc && ui < 1000000
          rows.push({
            symbol: sym, name: isUsdc ? 'USD Coin' : sym,
            network: 'Solana', networkClass: 'sol',
            price: isUsdc ? '$1.00' : null,
            balance: `${ui.toLocaleString('en-US',{maximumFractionDigits:4})} ${sym}`,
            balanceFiat: isUsdc ? `$${ui.toFixed(2)}` : null,
            mint, change24h: isMeme ? (Math.random()-0.3)*40 : undefined,
            bonding: isMeme ? Math.random()*95 : undefined,
          })
        }
      }

      try {
        const provider = new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        const wei = await provider.getBalance(wallet.ethereumAddress)
        const eth = parseFloat(wei.toString()) / 1e18
        if (eth > 0) rows.push({
          symbol: 'ETH', name: 'Ethereum', network: 'Ethereum', networkClass: 'eth',
          price: prices.ethereum ? `$${prices.ethereum.toLocaleString('en-US',{maximumFractionDigits:2})}` : null,
          balance: `${eth.toFixed(6)} ETH`,
          balanceFiat: prices.ethereum ? `$${(eth*prices.ethereum).toFixed(2)}` : null,
          change24h: -0.8,
        })
      } catch {}

      setAssets(rows)
      setLastRefresh(new Date())
    } finally { setLoading(false) }
  }, [wallet, prices])

  useEffect(() => { if (wallet) refresh() }, [wallet?.id])

  const totalUsd = assets.reduce((s,a) => {
    if (!a.balanceFiat) return s
    return s + parseFloat(a.balanceFiat.replace('$','').replace(',','') || '0')
  }, 0)

  const NETS = [
    { id: 'sol', label: 'SOL', val: assets.find(a=>a.symbol==='SOL')?.balance ?? '—' },
    { id: 'eth', label: 'ETH', val: assets.find(a=>a.symbol==='ETH')?.balance ?? '—' },
    { id: 'usdc', label: 'USDC', val: assets.find(a=>a.symbol==='USDC')?.balance ?? '—' },
  ]

  if (!wallet) return (
    <div className="portfolio-wrap">
      <MarketBar prices={prices}/>
      {/* Hero */}
      <div style={{padding:'28px 24px 0'}}>
        <div style={{fontSize:11,color:'rgba(255,255,255,.4)',letterSpacing:'.08em',textTransform:'uppercase',marginBottom:8}}>YOUR FINANCIAL WORLD · CONNECTED</div>
        <h1 style={{fontFamily:"'Space Grotesk',sans-serif",fontSize:'clamp(26px,3vw,36px)',fontWeight:300,letterSpacing:'-.5px',marginBottom:6,color:'#F1F5F9'}}>
          A world of possibilities.
        </h1>
        <p style={{fontSize:13,color:'rgba(255,255,255,.4)',marginBottom:20}}>Your assets, intelligence, and payments — all in one place.</p>
        <div style={{display:'flex',gap:10,marginBottom:24}}>
          <button className="btn-primary" style={{fontSize:13}} onClick={onCreateWallet}>+ Create wallet</button>
          <button className="btn-secondary" style={{fontSize:13}} onClick={onImportWallet}><Download size={13}/> Import wallet</button>
        </div>
      </div>
      {/* PrivatePAY promotion banner */}
      <div className="overview-privatepay-banner">
        <div>
          <div className="opb-label">PRIVATEPAY x402 · THE PAYMENT PLATFORM</div>
          <div className="opb-heading">Intelligence meets<br/><strong>the power to pay.</strong></div>
          <p className="opb-sub">One financial world for people, teams and autonomous agents</p>
          <div className="opb-actions">
            <button className="opb-cta"><TrendingUp size={14}/> Explore PrivatePAY x402 ↗</button>
            <button className="opb-secondary">Open Agent Exchange →</button>
          </div>
        </div>
        <div className="opb-card-art">
          <small>PRIVATEPAY x402</small>
          <b>Private decisions</b>
          <span>Verifiable outcomes</span>
        </div>
      </div>
      {/* Two-col: chart + quick trade */}
      <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:12,padding:'0 20px',marginTop:16}}>
        {/* Portfolio chart */}
        <div className="portfolio-chart-area">
          <div className="pca-head">
            <span>Demo portfolio value <Shield size={11} style={{color:'rgba(255,255,255,.3)'}}/></span>
            <div className="pca-net-sel">All networks ▾</div>
          </div>
          <div className="pca-change">↗ 5.24% <small style={{color:'rgba(255,255,255,.3)',fontWeight:400}}>Sample performance · this month</small></div>
          <div className="pca-chart">
            <svg viewBox="0 0 400 100" preserveAspectRatio="none" fill="none">
              <defs>
                <linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#60A5FA" stopOpacity=".3"/>
                  <stop offset="100%" stopColor="#60A5FA" stopOpacity="0"/>
                </linearGradient>
              </defs>
              <path d="M0,80 L40,72 L80,68 L120,65 L160,58 L200,52 L240,48 L280,40 L320,32 L360,22 L400,15" stroke="#60A5FA" strokeWidth="2" fill="none"/>
              <path d="M0,80 L40,72 L80,68 L120,65 L160,58 L200,52 L240,48 L280,40 L320,32 L360,22 L400,15 L400,100 L0,100Z" fill="url(#cg)"/>
            </svg>
          </div>
          <div style={{display:'flex',justifyContent:'space-between',fontSize:9,color:'rgba(255,255,255,.25)',fontFamily:'monospace',marginBottom:8}}>
            <span>START</span><span>½ PERIOD</span><span>¾ PERIOD</span><span>END</span>
          </div>
          <div className="pca-timeline">
            {['1D','1W','1M','1Y','ALL'].map(t => <button key={t} className={`pca-t${t==='1M'?' active':''}`}>{t}</button>)}
          </div>
          <div className="pca-networks">
            {[{c:'#9945FF',l:'Solana'},{c:'#627EEA',l:'Ethereum'},{c:'#0052FF',l:'Base'}].map(n => (
              <div key={n.l} className="pca-net-dot"><div className="pca-nd" style={{background:n.c}}/>{n.l}</div>
            ))}
          </div>
        </div>
        {/* Quick trade */}
        <div className="quick-trade-widget">
          <div className="qt-head"><span>Quick trade</span><span className="qt-simulation">Simulation</span></div>
          <div className="qt-field">
            <div className="qt-field-label"><span>You pay</span><span>Solana</span></div>
            <div className="qt-field-row">
              <span className="qt-amount">250</span>
              <span className="qt-token-sel"><span style={{color:'#2775CA'}}>◎</span> USDC ▾</span>
            </div>
            <div style={{fontSize:10,color:'rgba(255,255,255,.25)',marginTop:4}}>— <span style={{marginLeft:8}}>Max 8,240</span></div>
          </div>
          <div className="qt-arrow">↓</div>
          <div className="qt-field">
            <div className="qt-field-label"><span>You receive</span><span>Base</span></div>
            <div className="qt-field-row">
              <span className="qt-amount" style={{color:'rgba(255,255,255,.4)'}}>—</span>
              <span className="qt-token-sel"><span style={{color:'#627EEA'}}>◈</span> ETH ▾</span>
            </div>
          </div>
          <div className="qt-route"><span>Solana → Base</span><span>— est. fee</span></div>
          <button className="qt-submit">Review demo trade →<span style={{fontSize:10,color:'rgba(255,255,255,.35)'}}>Wait for fresh market prices</span></button>
          <div className="qt-note"><Shield size={10}/> Live price reference · simulated trade</div>
        </div>
      </div>
      {/* Insight card */}
      <div className="overview-insight" style={{margin:'16px 20px 0'}}>
        <div className="oi-left">
          <div className="oi-icon"><Shield size={15}/></div>
          <div className="oi-text">
            <b>A little more insight. A better next move.</b>
            <span>Review contract controls and risk signals before you trade.</span>
          </div>
        </div>
        <div className="oi-action">Explore verification ↗</div>
      </div>

      {/* Asset table */}
      <div style={{padding:'16px 20px 0'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10}}>
          <span style={{fontSize:14,fontWeight:500,display:'flex',alignItems:'center',gap:8}}>Your assets <span style={{fontSize:11,background:'rgba(255,255,255,.07)',border:'1px solid rgba(255,255,255,.1)',borderRadius:4,padding:'1px 7px',cursor:'pointer'}}>?</span></span>
          <span style={{fontSize:11,color:'rgba(255,255,255,.4)',cursor:'pointer'}}>Explore tokenized assets ↗</span>
        </div>
        <div style={{background:'rgba(255,255,255,.03)',border:'1px solid rgba(255,255,255,.07)',borderRadius:12,overflow:'hidden'}}>
          <div style={{display:'grid',gridTemplateColumns:'1fr 100px 80px 120px 80px 100px',padding:'10px 16px',borderBottom:'1px solid rgba(255,255,255,.06)',fontSize:10,color:'rgba(255,255,255,.3)',fontFamily:'monospace',letterSpacing:'.06em',textTransform:'uppercase'}}>
            <span>Asset</span><span>Network</span><span>Price</span><span>Balance</span><span>Value</span><span style={{textAlign:'right'}}>Sample 7D trend</span>
          </div>
          {[
            {sym:'Solana',id:'SOL',net:'Solana',nc:'#9945FF',bal:'— SOL',note:'Create a wallet to see real balance'},
            {sym:'Ethereum',id:'ETH',net:'Ethereum',nc:'#627EEA',bal:'— ETH'},
            {sym:'Ethereum',id:'ETH',net:'Base',nc:'#0052FF',bal:'— ETH'},
            {sym:'USD Coin',id:'USDC',net:'Solana',nc:'#9945FF',bal:'— USDC'},
            {sym:'USD Coin',id:'USDC',net:'Base',nc:'#0052FF',bal:'— USDC'},
          ].map((a,i) => (
            <div key={i} style={{display:'grid',gridTemplateColumns:'1fr 100px 80px 120px 80px 100px',padding:'12px 16px',borderBottom:'1px solid rgba(255,255,255,.04)',alignItems:'center',cursor:'pointer'}}>
              <div style={{display:'flex',alignItems:'center',gap:10}}>
                <div className={`coin-icon ${a.id.toLowerCase()}`} style={{width:28,height:28,fontSize:11,flexShrink:0}}>{a.id.charAt(0)}</div>
                <div><div style={{fontSize:12,fontWeight:500}}>{a.sym}</div><div style={{fontSize:10,color:'rgba(255,255,255,.35)',fontFamily:'monospace'}}>{a.id}</div></div>
              </div>
              <span><span style={{fontSize:10,padding:'2px 7px',borderRadius:4,background:`${a.nc}22`,border:`1px solid ${a.nc}44`,color:a.nc}}>{a.net}</span></span>
              <span style={{fontFamily:'monospace',fontSize:11,color:'rgba(255,255,255,.4)'}}>—</span>
              <span style={{fontFamily:'monospace',fontSize:11}}>{a.bal}</span>
              <span style={{fontFamily:'monospace',fontSize:11,color:'rgba(255,255,255,.4)'}}>—</span>
              <span style={{textAlign:'right',fontSize:10,color:'rgba(255,255,255,.25)',cursor:'pointer'}}>Click an asset to trade →</span>
            </div>
          ))}
          <div style={{padding:'8px 16px',fontSize:9,color:'rgba(255,255,255,.2)',fontFamily:'monospace',textAlign:'right'}}>
            Prices unavailable · sample holdings · <Shield size={8} style={{display:'inline',verticalAlign:'middle'}}/> Self-custody
          </div>
        </div>
      </div>
    </div>
  )

  return (
    <div className="portfolio-wrap">
      <MarketBar prices={prices}/>

      {/* Header */}
      <div className="portfolio-header">
        <div className="portfolio-header-row">
          <div className="portfolio-value-block">
            <span className="portfolio-value-label">Portfolio value</span>
            <div className="portfolio-value"><span>$</span>{totalUsd.toLocaleString('en-US',{maximumFractionDigits:2})}</div>
            <div className="portfolio-chain-tags">
              {NETS.map(n => (
                <div key={n.id} className="portfolio-chain-tag">
                  <div className={`portfolio-chain-dot net-chip ${n.id}`} style={{width:8,height:8,flexShrink:0}}/>
                  <span>{n.label}</span>
                  <b>{n.val}</b>
                </div>
              ))}
            </div>
          </div>
          <div className="portfolio-actions">
            <button className="btn-secondary" style={{padding:'7px 12px',fontSize:12}} onClick={refresh} disabled={loading}>
              <RefreshCw size={12} className={loading?'spin':''}/> {lastRefresh ? `${lastRefresh.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}` : 'Refresh'}
            </button>
          </div>
        </div>
      </div>

      {/* Quick actions */}
      <div className="quick-actions-row">
        <button className="quick-action-btn primary" onClick={onSwap}><ArrowLeftRight size={14}/> Swap</button>
        <button className="quick-action-btn" onClick={onSend}><Send size={14}/> Send</button>
        <button className="quick-action-btn" onClick={onReceive}><QrCode size={14}/> Receive</button>
        <button className="quick-action-btn" style={{marginLeft:'auto'}}>
          <TrendingUp size={14}/> <span style={{color:'rgba(255,255,255,.4)',fontSize:11}}>Chart</span>
        </button>
      </div>

      {/* Asset table */}
      <div className="assets-section">
        <div className="assets-section-head">
          <h3>YOUR ASSETS</h3>
          <button onClick={() => {}}>
            <Zap size={11}/> Show Alpha
          </button>
        </div>
        {loading && assets.length === 0 ? (
          <div style={{textAlign:'center',padding:32,color:'rgba(255,255,255,.3)'}}>
            <RefreshCw size={22} className="spin" style={{display:'block',margin:'0 auto 10px'}}/>
            Loading assets…
          </div>
        ) : (
          <table className="asset-table">
            <thead>
              <tr>
                <th>Asset</th>
                <th>Network</th>
                <th>Price</th>
                <th>Balance</th>
                <th style={{textAlign:'right'}}>Sample 7D trend</th>
              </tr>
            </thead>
            <tbody>
              {assets.map((asset, i) => <AssetRow key={i} asset={asset}/>)}
              {assets.length === 0 && (
                <tr><td colSpan={5} style={{textAlign:'center',padding:24,color:'rgba(255,255,255,.25)',fontSize:13}}>
                  No assets found — connect Phantom or MetaMask to see external balances
                </td></tr>
              )}
            </tbody>
          </table>
        )}
        <div style={{fontSize:10,color:'rgba(255,255,255,.2)',padding:'8px 2px',textAlign:'right'}}>
          Prices unavailable · sample holdings · <Shield size={9} style={{display:'inline',verticalAlign:'middle'}}/> Self-custody
        </div>
      </div>

      {/* Treasury footer */}
      <div style={{margin:'16px 20px 0',padding:'12px 16px',background:'rgba(255,255,255,.02)',border:'1px solid rgba(255,255,255,.05)',borderRadius:'var(--r-md)',fontSize:11,color:'rgba(255,255,255,.25)'}}>
        <span style={{marginRight:16}}>Treasury · SOL: <code style={{fontFamily:'var(--font-m)',fontSize:10}}>{TREASURY.sol.slice(0,12)}…</code></span>
        <span>EVM: <code style={{fontFamily:'var(--font-m)',fontSize:10}}>{TREASURY.evm.slice(0,12)}…</code></span>
      </div>
    </div>
  )
}
