import { describe, expect, it } from 'vitest'
import { buildPdaoWalletKitNamespaces, listPdaoWalletKitOptionalScopes, walletKitRequestDetails, PDAO_WALLETKIT_CHAINS } from './walletConnectWalletKit'

const evm = '0x0000000000000000000000000000000000000001'
const solana = '11111111111111111111111111111111'

describe('inbound WalletConnect permissions', () => {
  it('approves only requested supported EVM chains and methods for the selected address', () => {
    const namespaces = buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: {
        chains: ['eip155:1', 'eip155:8453'],
        methods: ['eth_accounts', 'personal_sign'],
        events: ['accountsChanged', 'chainChanged'],
      } },
      optionalNamespaces: {},
    }, { evmAddress: evm })

    expect(namespaces.eip155).toEqual({
      chains: ['eip155:1', 'eip155:8453'],
      accounts: [`eip155:1:${evm}`, `eip155:8453:${evm}`],
      methods: ['eth_accounts', 'personal_sign'],
      events: ['accountsChanged', 'chainChanged'],
    })
  })

  it('rejects a required unknown signing method instead of silently granting a partial session', () => {
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_sign'], events: [] } },
      optionalNamespaces: {},
    }, { evmAddress: evm })).toThrow('action that this wallet cannot support')
  })

  it('grants EVM transaction requests only when they are explicitly requested by the app', () => {
    const proposal = {
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_sendTransaction'], events: [] } },
    }
    expect(buildPdaoWalletKitNamespaces(proposal, { evmAddress: evm }).eip155?.methods).toEqual(['eth_accounts'])
    expect(buildPdaoWalletKitNamespaces(proposal, { evmAddress: evm }, ['eip155']).eip155?.methods)
      .toEqual(['eth_accounts', 'eth_sendTransaction'])
  })

  it('rejects required networks outside the configured Mainnet set', () => {
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: {},
    }, { evmAddress: evm })).toThrow('network that this wallet cannot use')
  })

  it('requires an explicit chain instead of silently sharing Ethereum mainnet', () => {
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: {},
    }, { evmAddress: evm })).toThrow('must name the network')
  })

  it('approves only the implemented Solana Mainnet account and signing methods', () => {
    const namespaces = buildPdaoWalletKitNamespaces({
      requiredNamespaces: { solana: {
        chains: [PDAO_WALLETKIT_CHAINS.solana],
        methods: ['solana_getAccounts', 'solana_requestAccounts', 'solana_signMessage', 'solana_signTransaction', 'solana_signAndSendTransaction'], events: [],
      } },
      optionalNamespaces: {},
    }, { solanaAddress: solana })

    expect(namespaces.solana).toEqual({
      chains: [PDAO_WALLETKIT_CHAINS.solana],
      accounts: [`${PDAO_WALLETKIT_CHAINS.solana}:${solana}`],
      methods: ['solana_getAccounts', 'solana_requestAccounts', 'solana_signMessage', 'solana_signTransaction', 'solana_signAndSendTransaction'],
      events: [],
    })
  })

  it('rejects Solana methods and events without local handlers', () => {
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { solana: {
        chains: [PDAO_WALLETKIT_CHAINS.solana], methods: ['solana_signAllTransactions'], events: [],
      } },
      optionalNamespaces: {},
    }, { solanaAddress: solana })).toThrow('Solana action that this wallet cannot support')
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { solana: {
        chains: [PDAO_WALLETKIT_CHAINS.solana], methods: ['solana_signMessage'], events: ['accountsChanged'],
      } },
      optionalNamespaces: {},
    }, { solanaAddress: solana })).toThrow('Solana connection update that this wallet cannot support')
  })

  it('refuses signing scopes when the selected local wallet is missing', () => {
    expect(() => buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: {},
    }, {})).toThrow('Choose a local EVM wallet')
  })

  it('does not grant optional permissions until the user explicitly selects them', () => {
    const proposal = {
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: { eip155: { chains: ['eip155:1'], methods: ['personal_sign'], events: [] } },
    }
    expect(buildPdaoWalletKitNamespaces(proposal, { evmAddress: evm }).eip155?.methods).toEqual(['eth_accounts'])
    expect(buildPdaoWalletKitNamespaces(proposal, { evmAddress: evm }, ['eip155']).eip155?.methods).toEqual(['eth_accounts', 'personal_sign'])
    expect(listPdaoWalletKitOptionalScopes(proposal)).toEqual([{ key: 'eip155', chains: ['eip155:1'], methods: ['personal_sign'], supported: true }])
    expect(listPdaoWalletKitOptionalScopes({ params: proposal })).toEqual([{ key: 'eip155', chains: ['eip155:1'], methods: ['personal_sign'], supported: true }])
  })

  it('drops unsupported optional methods even if the user tries to select them', () => {
    const namespaces = buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_sign'], events: [] } },
    }, { evmAddress: evm }, ['eip155'])

    expect(namespaces.eip155?.methods).toEqual(['eth_accounts'])
  })

  it('does not widen an optional signing permission onto another read-only chain', () => {
    const proposal = {
      requiredNamespaces: { eip155: { chains: ['eip155:1', 'eip155:8453'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: { 'eip155:1': { methods: ['personal_sign'], events: [] } },
    }
    expect(() => buildPdaoWalletKitNamespaces(proposal, { evmAddress: evm }, ['eip155:1']))
      .toThrow('extend an action to a network that did not request it')
  })

  it('drops optional Solana scopes with no requested method', () => {
    const namespaces = buildPdaoWalletKitNamespaces({
      requiredNamespaces: { eip155: { chains: ['eip155:1'], methods: ['eth_accounts'], events: [] } },
      optionalNamespaces: { solana: { chains: [PDAO_WALLETKIT_CHAINS.solana], methods: [], events: [] } },
    }, { evmAddress: evm, solanaAddress: solana })

    expect(namespaces).not.toHaveProperty('solana')
  })

  it('allows only bounded, explicitly supported EVM and Solana request shapes', () => {
    expect(walletKitRequestDetails({ method: 'personal_sign', params: ['hello', evm] })).toEqual({
      method: 'personal_sign', params: ['hello', evm],
    })
    expect(() => walletKitRequestDetails({ method: 'wallet_addEthereumChain', params: [{}] })).toThrow('does not support one of the actions')
    expect(() => walletKitRequestDetails({ method: 'personal_sign', params: Array(11).fill('x') })).toThrow('invalid wallet request')
    expect(walletKitRequestDetails({ method: 'solana_getAccounts', params: {} })).toEqual({ method: 'solana_getAccounts', params: {} })
    expect(walletKitRequestDetails({ method: 'solana_requestAccounts' })).toEqual({ method: 'solana_requestAccounts', params: {} })
    expect(walletKitRequestDetails({ method: 'solana_signMessage', params: { message: 'abc', pubkey: solana } })).toEqual({
      method: 'solana_signMessage', params: { message: 'abc', pubkey: solana },
    })
    expect(() => walletKitRequestDetails({ method: 'solana_signTransaction', params: [] })).toThrow('invalid Solana signing parameters')
    expect(walletKitRequestDetails({ method: 'solana_signAndSendTransaction', params: { transaction: 'AA==', pubkey: solana, sendOptions: { skipPreflight: false } } }))
      .toEqual({ method: 'solana_signAndSendTransaction', params: { transaction: 'AA==', pubkey: solana, sendOptions: { skipPreflight: false } } })
    expect(() => walletKitRequestDetails({ method: 'solana_signAndSendTransaction', params: { transaction: 'AA==', sendOptions: [] } }))
      .toThrow('invalid Solana send options')
    expect(() => walletKitRequestDetails({ method: 'solana_signMessage', params: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, 'x'])) }))
      .toThrow('invalid Solana signing parameters')
  })
})
