/// <reference types="vite/client" />

interface Window {
  PDAO_CONFIG: {
    auth0Domain: string
    auth0ClientId: string
    auth0Enabled: boolean
    solanaRpc: string
    ethereumRpc: string
    agentExchangeUrl: string
    walletUrl: string
    apiUrl: string
    baseRpc?: string
    robinhoodRpc?: string
    xConnection?: string
    telegramConnection?: string
  }
  ethereum?: { request(args: { method: string; params?: unknown[] | object }): Promise<unknown> }
  solana?: SolanaWalletProvider
  phantom?: { solana?: SolanaWalletProvider }
  solflare?: SolanaWalletProvider
}

interface SolanaWalletProvider {
  isPhantom?: boolean
  isSolflare?: boolean
  connect(): Promise<{ publicKey: { toString(): string } }>
  signAndSendTransaction?(transaction: unknown): Promise<{ signature: string }>
}
