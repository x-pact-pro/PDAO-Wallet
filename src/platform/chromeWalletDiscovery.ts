import type { Wallet } from '@wallet-standard/base'
import type { StandardConnectFeature } from '@wallet-standard/features'
import type { Eip1193Provider } from '../lib/externalWallets'

export type BrowserWalletOption = { id: string; name: string; network: 'solana-mainnet' | 'ethereum-mainnet' }
export type BrowserWalletResult = { providers?: BrowserWalletOption[]; addresses?: string[]; error?: string }

// Chrome serializes this function into the top-level hosted document. Use no closed-over values.
export async function readBrowserWallets(expectedUrl: string, selected: BrowserWalletOption | null): Promise<BrowserWalletResult> {
  if (window !== window.top || location.href !== expectedUrl) return { error: 'The connection page changed. Start again.' }
  const evm = new Map<string, { name: string; provider: Eip1193Provider }>()
  const solana = new Set<Wallet>()
  const api = { register: (...wallets: Wallet[]) => {
    for (const wallet of wallets) {
      if (wallet?.chains?.includes('solana:mainnet') && wallet.features?.['standard:connect']) solana.add(wallet)
    }
    return () => wallets.forEach(wallet => solana.delete(wallet))
  } }
  const addEvm = (event: Event) => {
    const { info, provider } = (event as CustomEvent).detail ?? {}
    if (typeof info?.uuid === 'string' && info.uuid.length <= 80 && typeof info.name === 'string' &&
        typeof provider?.request === 'function') evm.set(info.uuid, { name: info.name, provider })
  }
  const addSolana = (event: Event) => { (event as CustomEvent).detail?.(api) }
  addEventListener('eip6963:announceProvider', addEvm)
  addEventListener('wallet-standard:register-wallet', addSolana)
  try {
    dispatchEvent(new Event('eip6963:requestProvider'))
    dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }))
    await new Promise(resolve => setTimeout(resolve, 350))
    const injected = (window as Window & { ethereum?: Eip1193Provider }).ethereum
    if (!evm.size && typeof injected?.request === 'function') evm.set('injected', { name: 'Browser Ethereum wallet', provider: injected })
    const options: BrowserWalletOption[] = [
      ...Array.from(evm, ([id, { name }]) => ({ id, name, network: 'ethereum-mainnet' as const })),
      ...Array.from(solana, wallet => ({ id: wallet.name, name: wallet.name, network: 'solana-mainnet' as const })),
    ].filter(option => typeof option.name === 'string' && option.name.length > 0 && option.name.length <= 80)
    if (!selected) return { providers: options.filter((item, i) => options.findIndex(o => o.network === item.network && o.id === item.id) === i).slice(0, 25) }
    if (options.filter(o => o.id === selected.id && o.name === selected.name && o.network === selected.network).length !== 1)
      return { error: 'This provider changed. Search for wallets again.' }
    if (selected.network === 'ethereum-mainnet') {
      const provider = evm.get(selected.id)!.provider
      const accounts = await provider.request({ method: 'eth_requestAccounts' })
      if (await provider.request({ method: 'eth_chainId' }) !== '0x1')
        return { error: 'Switch to Ethereum mainnet in your wallet and retry.' }
      if (!Array.isArray(accounts)) return { error: 'The wallet returned an invalid account list.' }
      return { addresses: accounts.filter((value): value is string => typeof value === 'string').slice(0, 32) }
    }
    const wallet = Array.from(solana).find(w => w.name === selected.id)!
    const feature = wallet.features['standard:connect'] as StandardConnectFeature['standard:connect']
    const { accounts } = await feature.connect()
    return { addresses: accounts.filter(a => a.chains.includes('solana:mainnet')).map(a => a.address).slice(0, 32) }
  } catch (error) {
    return { error: (error as { code?: number } | null)?.code === 4001 ? 'Wallet connection was declined. You can retry.'
      : 'The wallet could not share an account. Unlock it or choose another provider.' }
  } finally {
    removeEventListener('eip6963:announceProvider', addEvm)
    removeEventListener('wallet-standard:register-wallet', addSolana)
  }
}
