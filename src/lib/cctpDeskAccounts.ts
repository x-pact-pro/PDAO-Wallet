import { canSignMainnetSwap, type ConnectedExternalWallet } from './externalWallets'
import { supportsNativeSend } from './nativeSend'
import { isWalletConnectSigner } from './walletConnectSigner'
import type { WalletRecord } from './walletVault'
import type { ImportedExchangeRecord } from './exchangeAccountImport'

export type DeskChain = 'ethereum' | 'solana'
export type DeskAddress = { id: string; chain: DeskChain; name: string; address: string }
export type DeskPayer = DeskAddress & { local?: WalletRecord; external?: ConnectedExternalWallet }

export function bridgeAccounts(records: WalletRecord[], wallets: ConnectedExternalWallet[], imports: ImportedExchangeRecord[]) {
  const payers: DeskPayer[] = records.flatMap((local, index) => (['ethereum', 'solana'] as const).map(chain => ({
    id: `local:${local.id}:${chain}`, chain, local, name: `On-device wallet ${index + 1}`,
    address: chain === 'solana' ? local.solanaAddress : local.evmAddress,
  })))
  const receivers: DeskAddress[] = [...payers]
  for (const wallet of wallets) {
    const chain = wallet.chain === 'evm' ? 'ethereum' : 'solana'
    if (wallet.chain === 'evm' ? !/^0x0*1$/i.test(wallet.chainId) : (wallet.solanaChain ?? 'solana:mainnet') !== 'solana:mainnet') continue
    const account = { id: `connected:${wallet.id}:${chain}`, chain, name: wallet.name, address: wallet.address, external: wallet } as const
    receivers.push(account)
    if (wallet.chain === 'evm' && isWalletConnectSigner(wallet.provider)) continue
    if (supportsNativeSend(wallet) || canSignMainnetSwap(wallet)) payers.push(account)
  }
  for (const item of imports) {
    if (item.kind === 'watch-address') receivers.push({ id: `watched:${item.id}`, name: item.label,
      chain: item.network === 'solana-mainnet' ? 'solana' : 'ethereum', address: item.address })
  }
  return { payers, receivers: [...new Map(receivers.map(r => [
    `${r.chain}:${r.chain === 'ethereum' ? r.address.toLowerCase() : r.address}`, r,
  ])).values()] }
}

export function canSignBridgeStep(account: DeskPayer, receive: boolean) {
  if (!account.external || account.chain === 'ethereum') return true
  return receive ? canSignMainnetSwap(account.external) : supportsNativeSend(account.external)
}

export function usdcUnits(value: string): bigint {
  if (!/^(?:0|[1-9]\d{0,19})(?:\.\d{1,6})?$/.test(value.trim())) throw new Error('Enter a USDC amount with up to six decimal places.')
  const [whole, fraction = ''] = value.trim().split('.')
  const raw = BigInt(whole + fraction.padEnd(6, '0'))
  if (raw === 0n || raw >= (1n << 64n)) throw new Error('Enter a USDC amount within the route limits.')
  return raw
}

export function usdcDisplay(raw: string | bigint) {
  const value = String(raw).padStart(7, '0')
  const fraction = value.slice(-6).replace(/0+$/, '')
  return `${value.slice(0, -6)}${fraction ? `.${fraction}` : ''} USDC`
}
