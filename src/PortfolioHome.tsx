import { useEffect, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Wallet } from 'lucide-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { ImportedExchangeRecord } from './lib/exchangeAccountImport'
import type { WalletRecord } from './lib/walletVault'
import './PortfolioHome.css'

type PublicVault = Pick<WalletRecord, 'id' | 'solanaAddress' | 'evmAddress'>
type BalanceSnapshot = Exclude<ImportedExchangeRecord, { kind: 'watch-address' }>
type Account = {
  id: string; label: string; group: 'Wallets' | 'Read-only accounts'
  solana?: string; ethereum?: string; snapshot?: BalanceSnapshot
}
const short = (address: string) => `${address.slice(0, 5)}…${address.slice(-4)}`

export function usePortfolioAccounts(connected: ConnectedExternalWallet[]) {
  const { isAuthenticated, isLoading, user } = useAuth0()
  const scope = isLoading ? undefined : isAuthenticated ? user?.sub : 'guest'
  const [vaults, setVaults] = useState<PublicVault[]>([])
  const [imports, setImports] = useState<{ scope: string; rows: ImportedExchangeRecord[]; failed: boolean }>()
  const [selection, select] = useState<{ scope?: string; id: string }>()
  useEffect(() => {
    let active = true
    void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(rows => {
      if (active) setVaults(rows.map(({ id, solanaAddress, evmAddress }) => ({ id, solanaAddress, evmAddress })))
    }).catch(() => { if (active) setVaults([]) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!scope) return
    let active = true
    async function read() {
      if (!scope) return
      try {
        const { readExchangeImports } = await import('./lib/exchangeAccountImport')
        if (active) setImports({ scope, rows: readExchangeImports(localStorage, scope), failed: false })
      } catch { if (active) setImports({ scope, rows: [], failed: true }) }
    }
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ accountScope?: string }>).detail?.accountScope === scope) void read()
    }
    const stored = (event: StorageEvent) => {
      if (event.key === null || event.key === `pdao-exchange-imports-v1:${encodeURIComponent(scope)}`) void read()
    }
    void read()
    window.addEventListener('pdao:exchange-imports-changed', changed)
    window.addEventListener('storage', stored)
    return () => {
      active = false
      window.removeEventListener('pdao:exchange-imports-changed', changed)
      window.removeEventListener('storage', stored)
    }
  }, [scope])
  const wallets: Account[] = vaults.map((wallet, i) => ({ id: `local:${wallet.id}`, group: 'Wallets',
    label: `Local wallet ${i + 1} · ${short(wallet.solanaAddress || wallet.evmAddress)}`, solana: wallet.solanaAddress, ethereum: wallet.evmAddress }))
  for (const wallet of connected) {
    const solana = wallet.chain === 'solana' && (!wallet.solanaChain || wallet.solanaChain === 'solana:mainnet') ? wallet.address : undefined
    const ethereum = wallet.chain === 'evm' &&
      ['0x1', '0x2105', '0xa4b1', '0x1237', '0x13b2'].includes(wallet.chainId.toLowerCase()) ? wallet.address : undefined
    wallets.push({ id: `connected:${wallet.id}`, group: 'Wallets', label: `${wallet.name} · ${short(wallet.address)}`, solana, ethereum })
  }
  const accounts = [...wallets]
  if (imports && imports.scope === scope) {
    for (const row of imports.rows) {
      const base = { id: `import:${row.id}`, label: row.label, group: 'Read-only accounts' as const }
      if (row.kind === 'watch-address') accounts.push({ ...base, label: `${row.label} · ${short(row.address)}`,
        ...(row.network === 'solana-mainnet' ? { solana: row.address } : { ethereum: row.address }) })
      else accounts.push({ ...base, label: `${row.label} · snapshot`, snapshot: row })
    }
  }
  const selected = selection && selection.scope === scope ? accounts.find(account => account.id === selection.id) : undefined
  const active = selected ? [selected] : wallets
  const solana = [...new Set(active.flatMap(account => account.solana ? [account.solana] : []))]
  const ethereum = [...new Set(active.flatMap(account => account.ethereum ? [account.ethereum.toLowerCase()] : []))]
  const network = solana.length && !ethereum.length ? 'solana' : ethereum.length && !solana.length ? 'ethereum' : undefined
  const unsupportedWallet = active.some(account => account.group === 'Wallets' && !account.solana && !account.ethereum)
  return { accounts, selected, hasWallet: wallets.length > 0, unsupportedWallet, solana, ethereum, network,
    importsUnavailable: Boolean(imports && imports.scope === scope && imports.failed), choose: (id: string) => select({ id, scope }) } as const
}

export function PortfolioAccountPicker({ view }: { view: ReturnType<typeof usePortfolioAccounts> }) {
  if (!view.accounts.length) return <span className="home-account-empty"><Wallet size={16} aria-hidden="true" />No wallet connected</span>
  return <label className="home-account-picker"><Wallet size={16} aria-hidden="true" /><select aria-label="Portfolio account" value={view.selected?.id ?? ''} onChange={event => view.choose(event.target.value)}>
    <option value="">{view.hasWallet ? 'All wallets' : 'Choose an account'}</option>
    {(['Wallets', 'Read-only accounts'] as const).map(group => {
      const rows = view.accounts.filter(account => account.group === group)
      return rows.length > 0 && <optgroup key={group} label={group}>{rows.map(account => <option key={account.id} value={account.id}>{account.label}</option>)}</optgroup>
    })}
  </select></label>
}

export function PortfolioAccountScope({ view }: { view: ReturnType<typeof usePortfolioAccounts> }) {
  const addresses = [
    ...view.solana.map(address => ({ network: 'Solana Mainnet', address })),
    ...view.ethereum.map(address => ({ network: 'EVM Mainnets', address })),
  ]
  if (!addresses.length) return null
  const label = addresses.map(({ network, address }) => `${network} ${short(address)}`).join(' · ')
  return <details className="home-account-scope">
    <summary title={label}>Checking {addresses.length} {addresses.length === 1 ? 'address' : 'addresses'} · {label}</summary>
    <ul>{addresses.map(({ network, address }) => <li key={`${network}:${address}`}>
      <span>{network}</span><code dir="ltr">{address}</code>
    </li>)}</ul>
  </details>
}

export function PortfolioSnapshotRows({ snapshot }: { snapshot: BalanceSnapshot }) {
  return <>{snapshot.holdings.map(holding => <article className="portfolio-asset" key={JSON.stringify([holding.account, holding.asset])}>
    <div className="portfolio-token-identity"><span className="home-snapshot-icon" aria-hidden="true">{holding.asset.slice(0, 2)}</span><div><b dir="auto">{holding.asset}</b><small dir="auto">{holding.account}</small></div></div>
    <div className="portfolio-quantity"><b dir="ltr">{holding.amount} {holding.asset}</b><small>Snapshot balance</small></div>
  </article>)}</>
}
