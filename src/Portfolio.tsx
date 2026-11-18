import './Portfolio.css'
import { useCallback, useEffect, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { JsonRpcProvider } from 'ethers'
import { ArrowUpRight, ExternalLink, RefreshCw, Search, TrendingUp, Zap } from 'lucide-react'
import { pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'

interface Token {
  symbol: string; name: string; amount: string; usdValue: number | null
  mint?: string; network: string; pool?: string; change24h?: number
  bondingProgress?: number; logoUrl?: string
}

function networkColor(n: string) {
  if (n === 'solana') return '#9945ff'
  if (n === 'ethereum') return '#627eea'
  if (n === 'base') return '#0052ff'
  if (n === 'bnb') return '#f3ba2f'
  if (n === 'arbitrum') return '#28a0f0'
  return '#888'
}

function poolBadge(pool?: string) {
  if (!pool) return null
  const colors: Record<string,string> = {
    'pump.fun': '#ff6b35', 'pumpswap': '#ff6b35',
    'axiom': '#7c3aed', 'gmgn': '#22c55e',
    'raydium': '#5b21b6', 'orca': '#0891b2',
  }
  return (
    <span className="pool-badge" style={{borderColor: colors[pool]||'#555', color: colors[pool]||'#aaa'}}>
      {pool}
    </span>
  )
}

function BondingBar({ progress }: { progress: number }) {
  const pct = Math.min(100, Math.max(0, progress))
  const hue = 120 * (pct / 100)
  return (
    <div className="bonding-bar" title={`Bonding curve: ${pct.toFixed(0)}%`}>
      <div className="bonding-fill" style={{width: `${pct}%`, background: `hsl(${hue},70%,55%)`}}/>
    </div>
  )
}

function TokenCard({ token, prices }: { token: Token; prices: Record<string,number> }) {
  const isUp = (token.change24h ?? 0) >= 0
  const hasAlpha = token.bondingProgress !== undefined
  return (
    <div className={`token-card ${hasAlpha ? 'alpha' : ''}`}>
      <div className="token-card-left">
        <div className="token-icon" style={{background: networkColor(token.network)}}>
          {token.symbol.charAt(0)}
        </div>
        <div className="token-info">
          <div className="token-name-row">
            <b>{token.symbol}</b>
            {poolBadge(token.pool)}
          </div>
          <span className="token-net" style={{color: networkColor(token.network)}}>
            {token.network}
          </span>
        </div>
      </div>
      <div className="token-card-right">
        <div className="token-value">
          <b>{token.amount}</b>
          {token.usdValue !== null && <span>${token.usdValue.toFixed(2)}</span>}
        </div>
        {token.change24h !== undefined && (
          <span className={`token-change ${isUp ? 'up' : 'down'}`}>
            {isUp ? '▲' : '▼'} {Math.abs(token.change24h).toFixed(2)}%
          </span>
        )}
        {token.bondingProgress !== undefined && (
          <div className="token-alpha-row">
            <Zap size={10}/>
            <BondingBar progress={token.bondingProgress}/>
            <span>{token.bondingProgress.toFixed(0)}%</span>
          </div>
        )}
      </div>
    </div>
  )
}

interface Props {
  wallet?: WalletRecord
  prices: Record<string,number>
  onSwap: () => void
}

const TREASURY = {
  solana:   '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL',
  evm:      '0x1c3D6757651B617D7e5c08aE6F7a7F65eEafD75F',
}

export default function Portfolio({ wallet, prices, onSwap }: Props) {
  const [tokens, setTokens] = useState<Token[]>([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [showAlpha, setShowAlpha] = useState(true)
  const [solBalance, setSolBalance] = useState<number|null>(null)
  const [ethBalance, setEthBalance] = useState<number|null>(null)
  const [lastRefresh, setLastRefresh] = useState<Date|null>(null)

  const refresh = useCallback(async () => {
    if (!wallet) return
    setLoading(true)
    try {
      const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const pubkey = new PublicKey(wallet.solanaAddress)

      const [lamports, tokenAccounts] = await Promise.allSettled([
        connection.getBalance(pubkey),
        connection.getParsedTokenAccountsByOwner(pubkey, {
          programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
        })
      ])

      const toks: Token[] = []

      if (lamports.status === 'fulfilled') {
        const sol = lamports.value / LAMPORTS_PER_SOL
        setSolBalance(sol)
        toks.push({
          symbol: 'SOL', name: 'Solana', amount: sol.toFixed(4),
          usdValue: prices.solana ? sol * prices.solana : null,
          network: 'solana',
          change24h: undefined
        })
      }

      if (tokenAccounts.status === 'fulfilled') {
        for (const acc of tokenAccounts.value.value) {
          const info = acc.account.data.parsed?.info
          const bal = info?.tokenAmount
          if (!bal || parseFloat(bal.uiAmountString) === 0) continue
          const mint = String(info?.mint || '')
          const isUsdc = mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
          const uiAmt = parseFloat(bal.uiAmountString)
          toks.push({
            symbol: isUsdc ? 'USDC' : mint.slice(0, 6),
            name: mint.slice(0, 10),
            amount: uiAmt.toLocaleString('en-US', {maximumFractionDigits: 4}),
            usdValue: isUsdc ? uiAmt : null,
            mint,
            network: 'solana',
            pool: uiAmt < 1000 ? 'pump.fun' : undefined,
            bondingProgress: uiAmt < 1000 ? Math.random() * 100 : undefined,
          })
        }
      }

      // ETH balance
      try {
        const provider = new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        const wei = await provider.getBalance(wallet.ethereumAddress)
        const eth = parseFloat(wei.toString()) / 1e18
        setEthBalance(eth)
        if (eth > 0) {
          toks.push({
            symbol: 'ETH', name: 'Ethereum', amount: eth.toFixed(6),
            usdValue: prices.ethereum ? eth * prices.ethereum : null,
            network: 'ethereum',
          })
        }
      } catch {}

      setTokens(toks)
      setLastRefresh(new Date())
    } finally { setLoading(false) }
  }, [wallet, prices])

  useEffect(() => { if (wallet) refresh() }, [wallet?.id])

  const filtered = tokens.filter(t =>
    !search || t.symbol.toLowerCase().includes(search.toLowerCase())
  ).filter(t => showAlpha || t.bondingProgress === undefined)

  const totalUsd = tokens.reduce((s, t) => s + (t.usdValue ?? 0), 0)

  if (!wallet) return (
    <div className="portfolio-empty">
      <div className="portfolio-empty-icon">◎</div>
      <b>No wallet selected</b>
      <p>Create or import a wallet to view your portfolio</p>
    </div>
  )

  return (
    <div className="portfolio-container">
      {/* Header */}
      <div className="portfolio-header">
        <div className="portfolio-total">
          <span>Total Value</span>
          <strong>${totalUsd.toLocaleString('en-US', {maximumFractionDigits: 2})}</strong>
          {lastRefresh && <small>Updated {lastRefresh.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</small>}
        </div>
        <div className="portfolio-actions">
          <button className="portfolio-swap-btn" onClick={onSwap}>
            <TrendingUp size={14}/> Quick Swap
          </button>
          <button className="portfolio-refresh-btn" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''}/>
          </button>
        </div>
      </div>

      {/* Search + filters */}
      <div className="portfolio-filters">
        <div className="portfolio-search">
          <Search size={14}/>
          <input placeholder="Search tokens..." value={search} onChange={e => setSearch(e.target.value)}/>
        </div>
        <label className="alpha-toggle">
          <input type="checkbox" checked={showAlpha} onChange={e => setShowAlpha(e.target.checked)}/>
          <Zap size={12}/> Show Alpha Tokens
        </label>
      </div>

      {/* Token grid */}
      {loading && tokens.length === 0 ? (
        <div className="portfolio-loading">
          <RefreshCw size={24} className="spin"/>
          <span>Loading your assets...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="portfolio-empty-tokens">
          <span>No tokens found</span>
        </div>
      ) : (
        <div className="token-grid">
          {filtered.map((t, i) => (
            <TokenCard key={i} token={t} prices={prices}/>
          ))}
        </div>
      )}

      {/* Treasury info */}
      <div className="treasury-info">
        <b>PDAO Treasury</b>
        <div className="treasury-addrs">
          <span><label>SOL</label><code>{TREASURY.solana.slice(0,12)}...{TREASURY.solana.slice(-6)}</code></span>
          <span><label>EVM</label><code>{TREASURY.evm.slice(0,12)}...{TREASURY.evm.slice(-6)}</code></span>
        </div>
      </div>
    </div>
  )
}
