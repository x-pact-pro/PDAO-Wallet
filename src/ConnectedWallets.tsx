import { useCallback, useEffect, useState } from 'react'
import { BrowserProvider, formatEther } from 'ethers'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { Copy, Link2, RefreshCw, Unlink, WalletCards } from 'lucide-react'

type ConnectedWallet = { id: string; family: 'evm' | 'solana'; label: string; address: string; chainId?: number; balance?: string }
const STORAGE_KEY = 'pdao-connected-wallets-v1'
const chainNames: Record<number, string> = { 1: 'Ethereum', 8453: 'Base', 4663: 'Robinhood Chain' }

function readSaved(): ConnectedWallet[] {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as ConnectedWallet[] } catch { return [] }
}

export default function ConnectedWallets({ notify }: { notify: (message: string) => void }) {
  const [items, setItems] = useState<ConnectedWallet[]>(readSaved)
  const [working, setWorking] = useState(false)
  const save = (next: ConnectedWallet[]) => { setItems(next); localStorage.setItem(STORAGE_KEY, JSON.stringify(next.map(({ balance: _balance, ...item }) => item))) }

  const refresh = useCallback(async () => {
    const next = await Promise.all(items.map(async (item) => {
      try {
        if (item.family === 'solana') {
          const lamports = await new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed').getBalance(new PublicKey(item.address))
          return { ...item, balance: `${(lamports / LAMPORTS_PER_SOL).toFixed(6)} SOL` }
        }
        const provider = item.chainId === 8453 && window.PDAO_CONFIG.baseRpc
          ? new BrowserProvider({ request: ({ method, params }: { method: string; params?: unknown[] }) => fetch(window.PDAO_CONFIG.baseRpc!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || [] }) }).then((r) => r.json()).then((r) => r.result) } as never)
          : new BrowserProvider(window.ethereum as never)
        return { ...item, balance: `${Number(formatEther(await provider.getBalance(item.address))).toFixed(6)} ETH` }
      } catch { return { ...item, balance: 'Balance unavailable' } }
    }))
    setItems(next)
  }, [items.length])

  useEffect(() => { if (items.length) refresh() }, [])

  async function connectEvm() {
    if (!window.ethereum) { notify('Install an EVM wallet such as MetaMask or Rabby first.'); return }
    setWorking(true)
    try {
      const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' }) as string[]
      const chainHex = await window.ethereum.request({ method: 'eth_chainId' }) as string
      const chainId = Number.parseInt(chainHex, 16); const address = accounts[0]
      if (!address) throw new Error('The wallet returned no account')
      const item: ConnectedWallet = { id: `evm:${chainId}:${address.toLowerCase()}`, family: 'evm', label: chainNames[chainId] || `EVM ${chainId}`, address, chainId }
      save([...items.filter((value) => value.id !== item.id), item]); notify(`${item.label} wallet connected`)
    } catch (error) { notify(error instanceof Error ? error.message : 'EVM connection failed') } finally { setWorking(false) }
  }

  async function connectSolana() {
    const provider = window.solana || window.phantom?.solana || window.solflare
    if (!provider) { notify('Install Phantom or Solflare first.'); return }
    setWorking(true)
    try {
      const result = await provider.connect(); const address = result.publicKey.toString()
      const item: ConnectedWallet = { id: `solana:${address}`, family: 'solana', label: provider.isPhantom ? 'Phantom' : provider.isSolflare ? 'Solflare' : 'Solana wallet', address }
      save([...items.filter((value) => value.id !== item.id), item]); notify(`${item.label} connected`)
    } catch (error) { notify(error instanceof Error ? error.message : 'Solana connection failed') } finally { setWorking(false) }
  }

  return <section className="connected-panel">
    <div className="connected-head"><div><span>CONNECTED ACCOUNTS</span><h3>External wallets</h3><p>Addresses and balances are read directly from Mainnet. Private keys never leave the connected wallet.</p></div><button onClick={refresh} disabled={!items.length}><RefreshCw/></button></div>
    <div className="connect-actions"><button onClick={connectSolana} disabled={working}><Link2/> Phantom / Solflare</button><button onClick={connectEvm} disabled={working}><Link2/> MetaMask / Rabby</button></div>
    {items.length === 0 ? <div className="connected-empty"><WalletCards/> No external account connected</div> : <div className="connected-list">{items.map((item) => <article key={item.id}><span className={`coin ${item.family === 'solana' ? 'sol' : 'eth'}`}>{item.family === 'solana' ? 'S' : 'Ξ'}</span><div><b>{item.label}</b><small>{item.address.slice(0, 8)}…{item.address.slice(-6)}</small></div><strong>{item.balance || 'Refresh balance'}</strong><button onClick={() => navigator.clipboard.writeText(item.address)}><Copy/></button><button onClick={() => save(items.filter((value) => value.id !== item.id))}><Unlink/></button></article>)}</div>}
  </section>
}
