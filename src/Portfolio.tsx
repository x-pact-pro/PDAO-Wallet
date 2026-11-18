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
}

const TREASURY = { sol: '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL', evm: '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F' }

export default function Portfolio({ wallet, prices, onSwap, onSend, onReceive }: Props) {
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
      <div className="portfolio-no-wallet">
        <div className="no-wallet-networks">
          {[{s:'SOL',c:'sol'},{s:'ETH',c:'eth'},{s:'USDC',c:'usdc'},{s:'BNB',c:'bnb'},{s:'▶',c:'meme'}].map((n,i) => (
            <div key={i} className={`coin-icon ${n.c}`} style={{width:48,height:48,fontSize:16,marginLeft:i?'-12px':'0',border:'2px solid var(--surface)',zIndex:5-i,animationDelay:`${i*.3}s`}}>{n.s.charAt(0)}</div>
          ))}
        </div>
        <div className="gradient-text" style={{fontFamily:'var(--font-d)',fontSize:30,fontWeight:700,letterSpacing:'-.5px'}}>A world of possibilities.</div>
        <p>Your assets, intelligence, and payments — all in one place.</p>
        <div className="portfolio-no-wallet-actions">
          <button className="btn-primary" style={{fontSize:13,padding:'9px 18px'}}>
            + Create wallet
          </button>
          <button className="btn-secondary" style={{fontSize:13,padding:'9px 18px'}}>
            <Download size={13}/> Import wallet
          </button>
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
