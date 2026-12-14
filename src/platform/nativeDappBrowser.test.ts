import { describe, expect, it } from 'vitest'
import { nativeDappEvmNetworks, nativeDappNetworkFromChainId, validDappBrowserUrl } from './nativeDappBrowser'

describe('nativeDappEvmNetworks', () => {
  it('matches every EVM network available through the wallet RPC', () => {
    expect(nativeDappEvmNetworks.map(network => [network.id, network.chainId])).toEqual([
      ['ethereum', '0x1'], ['base', '0x2105'], ['arbitrum', '0xa4b1'], ['robinhood', '0x1237'], ['arc', '0x13b2'],
    ])
  })

  it.each([
    ['ethereum', '0x1'], ['base', '0x2105'], ['arbitrum', '0xa4b1'], ['robinhood', '0x1237'], ['arc', '0x13b2'],
  ] as const)('maps chain %s from its EIP-155 chain ID', (id, chainId) => {
    expect(nativeDappNetworkFromChainId(chainId)?.id).toBe(id)
  })

  it('matches hexadecimal chain IDs case-insensitively and rejects unknown or malformed IDs', () => {
    expect(nativeDappNetworkFromChainId('0X13B2')?.id).toBe('arc')
    for (const value of ['0x5', '1', 'https://example.com', '', null, 1]) {
      expect(nativeDappNetworkFromChainId(value)).toBeUndefined()
    }
  })
})

describe('validDappBrowserUrl', () => {
  it('normalizes a hostname to HTTPS', () => {
    expect(validDappBrowserUrl('app.example')).toBe('https://app.example/')
    expect(validDappBrowserUrl(' https://app.example/trade ')).toBe('https://app.example/trade')
  })

  it.each([
    'http://app.example',
    'javascript:alert(1)',
    'https://user:password@app.example',
    'ftp://app.example',
    'https://',
    `https://${'a'.repeat(2048)}`,
  ])('rejects an unsafe or invalid address: %s', value => {
    expect(validDappBrowserUrl(value)).toBeUndefined()
  })
})
