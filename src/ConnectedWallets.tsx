import { useCallback, useEffect, useState } from 'react'
import { JsonRpcProvider, formatEther } from 'ethers'
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js'
import { Copy, Link2, RefreshCw, Unlink, WalletCards } from 'lucide-react'

type ConnectedWallet = {
  id: string
  family: 'evm' | 'solana'
  label: string
  address: string
  chainId?: number
  balance?: string
}
const STORAGE_KEY = 'pdao-connected-wallets-v1'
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
function readSaved(): ConnectedWallet[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is ConnectedWallet =>
      !!x && typeof x === 'object' && typeof x.address === 'string' &&
      (x.family === 'solana' || x.family === 'evm') && typeof x.id === 'string') : []
  } catch { return [] }
}

export default function ConnectedWallets({ notify }: { notify: (message: string) => void }) {
  const [items, setItems] = useState<ConnectedWallet[]>(readSaved)
  const [working, setWorking] = useState(false)
  const persist = useCallback((next: ConnectedWallet[]) => {
    setItems(next)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next.map(({ balance: _balance, ...item }) => item)))
  }, [])

  const refresh = useCallback(async () => {
    setWorking(true)
    try {
      const next = await Promise.all(items.map(async (item) => {
        try {
          if (item.family === 'solana') {
            const lamports = await new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed').getBalance(new PublicKey(item.address))
            return { ...item, balance: `${(lamports / LAMPORTS_PER_SOL).toFixed(6)} SOL` }
          }
          const url = rpcUrl(item.chainId || 1)
          if (!url) throw new Error('Network RPC unavailable')
          const provider = new JsonRpcProvider(url, item.chainId || 1, { staticNetwork: true })
          const wei = await provider.getBalance(item.address)
          return { ...item, balance: `${Number(formatEther(wei)).toFixed(6)} ETH` }
        } catch { return { ...item, balance: 'Balance unavailable' } }
      }))
      setItems(next)
    } finally { setWorking(false) }
  }, [items])

  useEffect(() => {
    if (!items.length) return
    // Refresh on initial mount only; further refreshes are user initiated.
    const initial = items
    let cancelled = false
    Promise.all(initial.map(async (item) => {
      try {
        if (item.family === 'solana') {
          const lamports = await new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed').getBalance(new PublicKey(item.address))
          return { ...item, balance: `${(lamports / LAMPORTS_PER_SOL).toFixed(6)} SOL` }
        }
        const url = rpcUrl(item.chainId || 1)
        if (!url) throw new Error('Network RPC unavailable')
        const provider = new JsonRpcProvider(url, item.chainId || 1, { staticNetwork: true })
        return { ...item, balance: `${Number(formatEther(await provider.getBalance(item.address))).toFixed(6)} ETH` }
      } catch { return { ...item, balance: 'Balance unavailable' } }
    })).then((next) => { if (!cancelled) setItems(next) })
    return () => { cancelled = true }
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
      notify('Ethereum, Base, and Robinhood Chain addresses linked. Refresh to read Mainnet balances.')
    } catch (error) { notify(error instanceof Error ? error.message : 'EVM connection failed') }
    finally { setWorking(false) }
  }

  async function connectSolana() {
    const provider = window.solana || window.phantom?.solana || window.solflare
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
      notify(`${item.label} connected. Refresh to read Mainnet balance.`)
    } catch (error) { notify(error instanceof Error ? error.message : 'Solana connection failed') }
    finally { setWorking(false) }
  }

  return <section className="connected-panel">
    <div className="connected-head"><div><span>CONNECTED ACCOUNTS · MAINNET</span><h3>External wallets</h3>
      <p>One wallet address can have separate balances on Ethereum, Base and Robinhood Chain. Balances are read independently from each Mainnet RPC.</p>
    </div><button onClick={refresh} disabled={!items.length || working} title="Refresh all Mainnet balances"><RefreshCw className={working ? 'spin' : ''}/></button></div>
    <div className="connect-actions">
      <button onClick={connectSolana} disabled={working}><Link2/> Phantom / Solflare</button>
      <button onClick={connectEvm} disabled={working}><Link2/> MetaMask / Rabby · ETH / Base / Robinhood</button>
    </div>
    {items.length === 0
      ? <div className="connected-empty"><WalletCards/> No external account connected</div>
      : <div className="connected-list">{items.map((item) => <article key={item.id}>
          <span className={`coin ${item.family === 'solana' ? 'sol' : 'eth'}`}>{item.family === 'solana' ? 'S' : 'Ξ'}</span>
          <div><b>{item.label}</b><small>{item.address.slice(0, 8)}…{item.address.slice(-6)}</small></div>
          <strong>{item.balance || 'Refresh balance'}</strong>
          <button onClick={() => navigator.clipboard.writeText(item.address)} title="Copy address"><Copy/></button>
          <button onClick={() => persist(items.filter((value) => value.id !== item.id))} title="Unlink from this browser"><Unlink/></button>
        </article>)}</div>}
  </section>
}
