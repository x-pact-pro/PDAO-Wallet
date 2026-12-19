/// <reference types="vite/client" />

interface Window {
  PDAO_CONFIG: {
    auth0: { enabled: boolean; environment: 'development' | 'staging' | 'production'; productionHostname: string; domain: string; clientId: string; nativeClientId: string; nativeRedirectUri: string; callbackPath: string; dockConnection: string }
    descope: { enabled: boolean; projectId: string; agentApiOrigin: string }
    web3auth: { enabled: boolean; clientId: string; network: 'sapphire_mainnet' | 'sapphire_devnet' }
    walletConnect?: { projectId: string }
    walletConnectPay?: { appId: string }
    voice?: { origin: string }
    persona: { templateId: string; environmentId: string }
    marketData: { origin: string }
    walletApi: { origin: string; alchemyEvmTradeRpc?: boolean; jupiterTradeRpc?: boolean; jupiterTradeRpcPublic?: boolean; jupiterApi?: boolean; jupiterApiPublic?: boolean }
    publicRpc: { ethereumRpc: string; robinhoodRpc: string; arcRpc: string }
    directPayment: {
      evm: Partial<Record<'ethereum' | 'base' | 'arbitrum' | 'robinhood' | 'arc', null | {
        schema: 'pdao-direct-payment-router-deployment/v1'
        verification: 'verified'
        network: 'ethereum' | 'base' | 'arbitrum' | 'robinhood' | 'arc'
        chainId: number
        router: string
        feeRecipient: string
        feeBps: 1000
        runtimeBytecodeSha256: string
        allowedTokens: readonly { symbol: string; address: string }[]
      }>>
    }
  }
}
