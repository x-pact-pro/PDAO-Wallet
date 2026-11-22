import type { SolanaMobileWalletAdapterWalletConfig } from '@solana-mobile/wallet-standard-mobile'
import { afterEach, expect, it, vi } from 'vitest'
import { hostedWalletConnectionsUrl, mobileWalletBrowserLinks, parseWatchedWalletAddress } from './walletConnectionModes'

const { LocalSolanaMobileWalletAdapterWallet, registerMwa, registered } = vi.hoisted(() => {
  class LocalSolanaMobileWalletAdapterWallet {}
  const registered: LocalSolanaMobileWalletAdapterWallet[] = []
  const registerMwa = vi.fn<(config: SolanaMobileWalletAdapterWalletConfig) => void>()
  return { LocalSolanaMobileWalletAdapterWallet, registerMwa, registered }
})
vi.mock('@solana-mobile/wallet-standard-mobile', () => ({ LocalSolanaMobileWalletAdapterWallet, registerMwa }))
vi.mock('@wallet-standard/app', () => ({ getWallets: () => ({ get: () => registered }) }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  registerMwa.mockReset()
  registered.length = 0
})

it.each([
  [true, 'Windows Chrome', 'not-applicable'],
  [true, 'iPhone Safari', 'not-applicable'],
  [false, 'Android Chrome', 'unavailable'],
] as const)('does not register local MWA with secure context %s and user agent %s', async (isSecureContext, userAgent, expected) => {
  const { initializeMobileWalletAdapter } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { isSecureContext })
  vi.stubGlobal('navigator', { userAgent })
  await expect(initializeMobileWalletAdapter()).resolves.toBe(expected)
  expect(registerMwa).not.toHaveBeenCalled()
})

it.each(['Android Chrome', 'Android Chrome Solana Mobile Web Shell'])('registers local mainnet MWA once in %s', async userAgent => {
  const { initializeMobileWalletAdapter } = await import('./walletConnectionModes')
  registerMwa.mockImplementation(() => { registered.push(new LocalSolanaMobileWalletAdapterWallet()) })
  vi.stubGlobal('window', { isSecureContext: true })
  vi.stubGlobal('navigator', { userAgent })
  await expect(Promise.all([initializeMobileWalletAdapter(), initializeMobileWalletAdapter()]))
    .resolves.toEqual(['registered', 'registered'])
  expect(registerMwa).toHaveBeenCalledOnce()
  const config = registerMwa.mock.calls[0][0]
  expect(config.chains).toEqual(['solana:mainnet'])
  expect(new URL(config.appIdentity.icon!, `${config.appIdentity.uri}/`).pathname).toBe('/icons/pdao-128.png')
  await expect(config.authorizationCache?.get()).resolves.toBeUndefined()
})

it('reports unavailable when the SDK does not register a wallet', async () => {
  const { initializeMobileWalletAdapter } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { isSecureContext: true })
  vi.stubGlobal('navigator', { userAgent: 'Android WebView' })
  await expect(initializeMobileWalletAdapter()).resolves.toBe('unavailable')
})

it('validates public watch addresses and checks EVM mixed-case checksums', () => {
  expect(parseWatchedWalletAddress('solana', ' 11111111111111111111111111111111 ')).toBe('11111111111111111111111111111111')
  expect(parseWatchedWalletAddress('evm', '0x5aeda56215b167893e80b4fe645ba6d5bab767de'))
    .toBe('0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE')
  expect(() => parseWatchedWalletAddress('solana', '111111111111111111111111111111111')).toThrow('public Solana address')
  expect(() => parseWatchedWalletAddress('evm', '0x5aEDA56215b167893e80B4fE645BA6d5Bab767DE')).toThrow('public Ethereum address')
})

it('targets only the pinned HTTPS wallet inside supported wallet browsers', () => {
  for (const link of [mobileWalletBrowserLinks.phantom, mobileWalletBrowserLinks.solflare]) {
    expect(decodeURIComponent(new URL(link).pathname.split('/').at(-1)!)).toBe(hostedWalletConnectionsUrl)
  }
  expect(new URL(mobileWalletBrowserLinks.metamask).pathname).toBe(`/dapp/${new URL(hostedWalletConnectionsUrl).hostname}`)
})
