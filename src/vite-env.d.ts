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
    xConnection?: string
    telegramConnection?: string
  }
}
