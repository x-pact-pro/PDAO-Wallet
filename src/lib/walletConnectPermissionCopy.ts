import { PDAO_WALLETKIT_CHAINS } from './walletConnectWalletKit'

const networkNames: Record<string, string> = {
  'eip155:1': 'Ethereum',
  'eip155:8453': 'Base',
  'eip155:42161': 'Arbitrum',
  'eip155:4663': 'Robinhood',
  'eip155:5042': 'Arc',
  [PDAO_WALLETKIT_CHAINS.solana]: 'Solana',
  eip155: 'EVM networks',
  solana: 'Solana',
}

const actionNames: Record<string, string> = {
  eth_accounts: 'View the selected wallet address',
  eth_requestAccounts: 'View the selected wallet address',
  eth_chainId: 'Check the selected network',
  personal_sign: 'Ask you to sign a message',
  eth_signTypedData_v4: 'Ask you to approve a typed message',
  eth_sendTransaction: 'Ask you to review and approve a transaction',
  solana_getAccounts: 'View the selected Solana wallet address',
  solana_requestAccounts: 'View the selected Solana wallet address',
  solana_signMessage: 'Ask you to review and sign a Solana message',
  solana_signTransaction: 'Ask you to review and sign a Solana transaction',
  solana_signAndSendTransaction: 'Ask you to review and submit a Solana transaction',
}

export function displayWalletKitNetwork(value: string): string {
  return networkNames[value] ?? 'Unsupported network'
}

export function displayWalletKitNetworks(values: readonly string[]): string {
  const names = [...new Set(values.map(displayWalletKitNetwork))]
  return names.length ? names.join(', ') : 'Network not specified'
}

export function displayWalletKitActions(values: readonly string[]): string {
  const names = [...new Set(values.map(value => actionNames[value] ?? 'Unsupported action'))]
  return names.length ? names.join('; ') : 'No additional actions requested'
}
