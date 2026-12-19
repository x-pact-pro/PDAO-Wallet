window.PDAO_CONFIG = Object.freeze({
  auth0: Object.freeze({
    enabled: true,
    environment: 'production',
    productionHostname: 'pdaowallet.com',
    domain: 'auth.pdaowallet.com',
    clientId: 'wUmHt00awnKbC9Z3DXED0Ws6TYTVBNoh',
    nativeClientId: 'njohdXm9hwDoX6xh6HYtKS6eisF5plR5',
    nativeRedirectUri: 'com.pdaowallet://auth.pdaowallet.com/capacitor/com.pdaowallet/callback',
    callbackPath: '/auth/callback',
    dockConnection: '',
  }),
  descope: Object.freeze({
    enabled: false,
    projectId: 'P3LeEm9CWaHUiGrt0hNS1Xglk2Mt',
    resourceId: 'RS3MMqZWGRlX86xgpf8MzQ30nqSJp',
    agentApiOrigin: 'https://nnnx1tvyqb.execute-api.us-east-1.amazonaws.com',
  }),
  web3auth: Object.freeze({
    enabled: true,
    clientId: 'BL_AEOxkGYVBTRb8CC1VBLGsBBMUWur402THpI3FgTRViP5Z4-L-Jq_hUBdXa07JfQQq-HicKujugvLPGYfGBzo',
    network: 'sapphire_mainnet',
  }),
  walletConnect: Object.freeze({ projectId: 'd720170cf7b79ae3bfbaf37608ea7afd' }),
  walletConnectPay: Object.freeze({ appId: '1d790dc1df4478338517f0510e3cc296' }),
  voice: Object.freeze({ origin: '' }),
  persona: Object.freeze({ templateId: '', environmentId: '' }),
  marketData: Object.freeze({
    origin: 'https://api.coingecko.com',
  }),
  walletApi: Object.freeze({
    alchemyEvmTradeRpc: true,
    jupiterTradeRpc: true,
    jupiterTradeRpcPublic: true,
    jupiterApi: true,
    jupiterApiPublic: true,
    origin: 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com',
  }),
  publicRpc: Object.freeze({
    ethereumRpc: 'https://ethereum-rpc.publicnode.com',
    robinhoodRpc: 'https://rpc.mainnet.chain.robinhood.com',
    arcRpc: 'https://rpc.mainnet.arc.io',
  }),
  // Checkout stays unavailable until each chain has a verified, secret-free deployment receipt.
  directPayment: Object.freeze({
    evm: Object.freeze({ ethereum: null, base: null, arbitrum: null, robinhood: null, arc: null }),
  }),
})
