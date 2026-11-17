import { useCallback, useEffect, useState } from 'react'
import { Contract, JsonRpcProvider, formatEther, formatUnits } from 'ethers'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { pinnedSolanaRpc } from './trustedEndpoints'
import { Copy, Link2, RefreshCw, Unlink, WalletCards } from 'lucide-react'

type ConnectedWallet = {
  id: string
  family: 'evm' | 'solana'
  label: string
  address: string
  chainId?: number
  balance?: string
  tokens?: { mint: string; amount: string; symbol: string }[]
  updatedAt?: number
  error?: string
}
const STORAGE_KEY = 'pdao-connected-wallets-v1'
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const TOKEN_2022_PROGRAM = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPF6P74j4y4Z5g5q9')
const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const EVM_USDC: Record<number, string> = {
  1: '0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
}
const ERC20_BALANCE_ABI = ['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)']

async function solanaAssets(address: string) {
  const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
  const owner = new PublicKey(address)
  const [native, classic, token2022] = await Promise.all([
    connection.getBalance(owner),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM }),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM }),
  ])
  const tokens = [...classic.value, ...token2022.value].map(({ account }) => {
    const info = account.data.parsed?.info
    const balance = info?.tokenAmount
    return {
      mint: String(info?.mint || ''),
      amount: String(balance?.uiAmountString || '0'),
      symbol: String(info?.mint) === SOLANA_USDC ? 'USDC' : String(info?.mint || '').slice(0, 6) + '…',
    }
  }).filter((t) => t.mint && t.amount !== '0')
  return { balance: `${(native / LAMPORTS_PER_SOL).toFixed(6)} SOL`, tokens }
}

async function evmAssets(address: string, chainId: number) {
  const url = rpcUrl(chainId)
  if (!url) throw new Error('Network RPC unavailable')
  const provider = new JsonRpcProvider(url, chainId, { staticNetwork: true })
  const native = await provider.getBalance(address)
  const symbol = chainId === 4663 ? 'Native' : 'ETH'
  const tokens: { mint: string; amount: string; symbol: string }[] = []
  const usdc = EVM_USDC[chainId]
  if (usdc) {
    try {
      const token = new Contract(usdc, ERC20_BALANCE_ABI, provider)
      const [raw, decimals] = await Promise.all([token.balanceOf(address), token.decimals()])
      if (raw > 0n) tokens.push({ mint: usdc, amount: formatUnits(raw, Number(decimals)), symbol: 'USDC' })
    } catch { /* Preserve native balance if token contract RPC fails. */ }
  }
  return { balance: `${Number(formatEther(native)).toFixed(6)} ${symbol}`, tokens }
}

const supportedEvm = [
  { chainId: 1, label: 'Ethereum Mainnet' },
  { chainId: 8453, label: 'Base Mainnet' },
  { chainId: 4663, label: 'Robinhood Chain Mainnet' },
] as const

function rpcUrl(chainId: number): string | undefined {
  if (chainId === 1) return window.PDAO_CONFIG.ethereumRpc
  if (chainId === 8453) return window.PDAO_CONFIG.baseRpc
  if (chainId === 4663) return window.PDAO_CONFIG.robinhoodRpc
  return undefined
}
function describeError(e: unknown): string {
  if (e instanceof Error && e.message) return e.message.slice(0, 160)
  return 'The network request failed'
}

function readSaved(): ConnectedWallet[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is ConnectedWallet =>
      !!x && typeof x === 'object' && typeof x.address === 'string' &&
      (x.family === 'solana' || x.family === 'evm') && typeof x.id === 'string') : []
  } catch { return [] }
}

export default function ConnectedWallets({ notify, onTradeSolana }: {
  notify: (message: string) => void
  onTradeSolana?: (address: string) => void
}) {
  const [items, setItems] = useState<ConnectedWallet[]>(readSaved)
  const [working, setWorking] = useState(false)
  const [tokenSearch, setTokenSearch] = useState('')
  const [showAllTokens, setShowAllTokens] = useState(false)
  const persist = useCallback((next: ConnectedWallet[]) => {
    setItems(next)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next.map(({ balance: _balance, tokens: _tokens, updatedAt: _updatedAt, error: _error, ...item }) => item)))
  }, [])

  const refresh = useCallback(async () => {
    setWorking(true)
    try {
      const next = await Promise.all(items.map(async (item) => {
        try {
          const assets = item.family === 'solana'
            ? await solanaAssets(item.address)
            : await evmAssets(item.address, item.chainId || 1)
          return { ...item, ...assets, updatedAt: Date.now(), error: undefined }
        } catch (e) { return { ...item, balance: 'Balance unavailable', tokens: [], error: describeError(e) } }
      }))
      setItems(next)
    } finally { setWorking(false) }
  }, [items])

  useEffect(() => {
    if (!items.length) return
    let cancelled = false
    Promise.all(items.map(async (item) => {
      try {
        const assets = item.family === 'solana'
          ? await solanaAssets(item.address)
          : await evmAssets(item.address, item.chainId || 1)
        return { ...item, ...assets, updatedAt: Date.now(), error: undefined }
      } catch (e) { return { ...item, balance: 'Balance unavailable', tokens: [], error: describeError(e) } }
    })).then((next) => { if (!cancelled) setItems(next) })
    return () => { cancelled = true }
    // Mount-only refresh; later refreshes are initiated by the user.
  }, [])

  async function connectEvm() {
    if (!window.ethereum) { notify('Install an EVM wallet such as MetaMask or Rabby first.'); return }
    setWorking(true)
    try {
      const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' }) as string[]
      const address = accounts?.[0]
      if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) throw new Error('Wallet returned an invalid address')
      // EVM addresses are the same across supported EVM chains; balances are chain specific.
      const entries: ConnectedWallet[] = supportedEvm.map(({ chainId, label }) => ({
        id: `evm:${chainId}:${address.toLowerCase()}`, family: 'evm', label, address, chainId,
      }))
      persist([...items.filter((existing) => !entries.some((next) => next.id === existing.id)), ...entries])
      notify('Ethereum, Base, and Robinhood Chain linked. Mainnet balance refresh is available below.')
    } catch (error) { notify(error instanceof Error ? error.message : 'EVM connection failed') }
    finally { setWorking(false) }
  }

  async function connectSolana() {
    const provider = window.phantom?.solana || window.solflare || window.solana
    if (!provider) { notify('Install Phantom or Solflare first.'); return }
    setWorking(true)
    try {
      const result = await provider.connect()
      const address = result.publicKey.toString()
      const item: ConnectedWallet = {
        id: `solana:${address}`, family: 'solana',
        label: provider.isPhantom ? 'Phantom' : provider.isSolflare ? 'Solflare' : 'Solana wallet', address,
      }
      persist([...items.filter((value) => value.id !== item.id), item])
      notify(`${item.label} connected. Live Mainnet assets are loading.`)
    } catch (error) { notify(error instanceof Error ? error.message : 'Solana connection failed') }
    finally { setWorking(false) }
  }

  return <section className="connected-panel">
    <div className="connected-head"><div><span>CONNECTED ACCOUNTS · MAINNET</span><h3>Your linked accounts</h3>
      <p>Connect Phantom, Solflare, MetaMask or Rabby. See real network balances and detected Solana tokens without sharing your recovery phrase.</p>
    </div><button onClick={refresh} disabled={!items.length || working} title="Refresh all Mainnet balances"><RefreshCw className={working ? 'spin' : ''}/></button></div>
    <div className="linked-toolbar"><label className="linked-search"><span>Find linked token</span><input type="search" value={tokenSearch} onChange={(event) => setTokenSearch(event.target.value)} placeholder="Search symbol or mint address" aria-label="Search linked tokens"/></label><label className="linked-toggle"><input type="checkbox" checked={showAllTokens} onChange={(event) => setShowAllTokens(event.target.checked)}/> Show all detected tokens</label></div>
    <div className="connect-actions">
      <button onClick={connectSolana} disabled={working}><Link2/> Phantom / Solflare</button>
      <button onClick={connectEvm} disabled={working}><Link2/> MetaMask / Rabby · ETH / Base / Robinhood</button>
    </div>
    {items.length === 0
      ? <div className="connected-empty"><WalletCards/> No external account connected</div>
      : <div className="connected-list">{items.map((item) => <article key={item.id}>
          <span className={`coin ${item.family === 'solana' ? 'sol' : 'eth'}`}>{item.family === 'solana' ? 'S' : 'Ξ'}</span>
          <div><b>{item.label}</b><small>{item.address.slice(0, 8)}…{item.address.slice(-6)}</small></div>
          <div className="connected-assets">
            <strong>{item.balance || 'Loading Mainnet balance…'}</strong>
            {item.updatedAt && <small className="asset-updated">Updated {new Date(item.updatedAt).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}</small>}
            {item.error && <small className="asset-error">RPC unavailable · refresh to retry</small>}
            {item.tokens?.length ? <div className="token-list">{item.tokens.filter((token) => !tokenSearch.trim() || (token.symbol + ' ' + token.mint).toLowerCase().includes(tokenSearch.trim().toLowerCase())).slice(0, showAllTokens ? undefined : 6).map((token) =>
              <span key={token.mint} title={token.mint}>{token.amount} {token.symbol}</span>
            )}{!showAllTokens && item.tokens.length > 6 && <button type="button" className="linked-more" onClick={() => setShowAllTokens(true)}>+{item.tokens.length - 6} more</button>}</div> : null}
            {item.family === 'solana' && onTradeSolana &&
              <button className="connected-trade" onClick={() => onTradeSolana(item.address)}>Swap from {item.label}</button>}
          </div>
          <button onClick={() => navigator.clipboard.writeText(item.address)} title="Copy address"><Copy/></button>
          <button onClick={() => persist(items.filter((value) => value.id !== item.id))} title="Unlink from this browser"><Unlink/></button>
        </article>)}</div>}
  </section>
}
