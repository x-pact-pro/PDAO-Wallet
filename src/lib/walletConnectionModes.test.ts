import type { SolanaMobileWalletAdapterWalletConfig } from '@solana-mobile/wallet-standard-mobile'
import type { Wallet } from '@wallet-standard/base'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { hostedWalletConnectionsUrl, isBrowserWalletImportIntent, parseWatchedWalletAddress, supportsWebMobileWalletAdapter } from './walletConnectionModes'

const {
  LocalSolanaMobileWalletAdapterWallet, registerMwa, registered, getPlatform,
  isNativePlatform, nativeProviders, makeNativeWallet,
} = vi.hoisted(() => {
  class LocalSolanaMobileWalletAdapterWallet {}
  const registered: (LocalSolanaMobileWalletAdapterWallet | Wallet)[] = []
  const registerMwa = vi.fn<(config: SolanaMobileWalletAdapterWalletConfig) => void>()
  const getPlatform = vi.fn(() => 'web')
  const isNativePlatform = vi.fn(() => false)
  const nativeProviders = vi.fn<() => Promise<{ packageName: string }[]>>()
  const makeNativeWallet = vi.fn<(packageName: string) => Promise<Wallet | undefined>>()
  return {
    LocalSolanaMobileWalletAdapterWallet, registerMwa, registered, getPlatform,
    isNativePlatform, nativeProviders, makeNativeWallet,
  }
})
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform, isNativePlatform } }))
vi.mock('./nativeMobileWallet', () => ({ getNativeMobileWalletProviders: nativeProviders, makeNativeMobileWallet: makeNativeWallet }))
vi.mock('@solana-mobile/wallet-standard-mobile', () => ({ LocalSolanaMobileWalletAdapterWallet, registerMwa }))
vi.mock('@wallet-standard/app', () => ({ getWallets: () => ({
  get: () => registered,
  register(wallet: Wallet) {
    registered.push(wallet)
    return () => { registered.splice(registered.indexOf(wallet), 1) }
  },
}) }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  registerMwa.mockReset()
  getPlatform.mockReturnValue('web')
  isNativePlatform.mockReturnValue(false)
  nativeProviders.mockReset()
  makeNativeWallet.mockReset()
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

it.each([
  'Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; Solana Mobile Web Shell) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
])('registers local mainnet MWA once in %s', async userAgent => {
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
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36' })
  await expect(initializeMobileWalletAdapter()).resolves.toBe('unavailable')
})

it.each([
  ['Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', true],
  ['Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36', true],
  ['Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 (KHTML, like Gecko; wv) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36', false],
  ['Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 EdgA/131.0.0.0 Mobile Safari/537.36', false],
  ['Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 OPR/90.0.0.0 Mobile Safari/537.36', false],
  ['Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 SamsungBrowser/27.0 Mobile Safari/537.36', false],
  ['Mozilla/5.0 (Linux; Android 14) Gecko/131.0 Firefox/131.0', false],
] as const)('detects whether this browser supports web MWA: %s', (userAgent, expected) => {
  expect(supportsWebMobileWalletAdapter(userAgent)).toBe(expected)
})

it('does not register a web MWA provider in unsupported Android browsers', async () => {
  const { initializeMobileWalletAdapter } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { isSecureContext: true })
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 EdgA/131.0 Mobile Safari/537.36' })
  await expect(initializeMobileWalletAdapter()).resolves.toBe('unsupported-browser')
  expect(registerMwa).not.toHaveBeenCalled()
})

it('rejects Brave Android even when it shares Chrome’s user agent', async () => {
  const { initializeMobileWalletAdapter } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { isSecureContext: true })
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
    brave: { isBrave: async () => true },
  })
  await expect(initializeMobileWalletAdapter()).resolves.toBe('unsupported-browser')
  expect(registerMwa).not.toHaveBeenCalled()
})

it('keeps each installed native wallet stable and removes a wallet no longer visible in this profile', async () => {
  const { initializeMobileWalletAdapter, isRegisteredNativeMobileWallet } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { isSecureContext: true })
  getPlatform.mockReturnValue('android')
  const jupiter = { packageName: 'ag.jup.jupiter.android' }
  const phantom = { packageName: 'app.phantom' }
  const jupiterWallet = { name: 'Jupiter' } as Wallet
  const phantomWallet = { name: 'Phantom' } as Wallet
  nativeProviders.mockResolvedValue([jupiter, phantom])
  makeNativeWallet.mockResolvedValueOnce(jupiterWallet).mockResolvedValueOnce(phantomWallet)

  await expect(Promise.all([initializeMobileWalletAdapter(), initializeMobileWalletAdapter()]))
    .resolves.toEqual(['registered', 'registered'])
  expect(makeNativeWallet.mock.calls).toEqual([[jupiter.packageName], [phantom.packageName]])
  expect(registered).toEqual([jupiterWallet, phantomWallet])
  expect(isRegisteredNativeMobileWallet({ ...jupiterWallet })).toBe(false)

  nativeProviders.mockResolvedValue([phantom])
  await expect(initializeMobileWalletAdapter()).resolves.toBe('registered')
  expect(registered).toEqual([phantomWallet])
  expect(isRegisteredNativeMobileWallet(phantomWallet)).toBe(true)
  expect(isRegisteredNativeMobileWallet(jupiterWallet)).toBe(false)
  expect(makeNativeWallet).toHaveBeenCalledTimes(2)

  nativeProviders.mockResolvedValue([])
  await expect(initializeMobileWalletAdapter()).resolves.toBe('unavailable')
  expect(registered).toHaveLength(0)
  expect(registerMwa).not.toHaveBeenCalled()
})

it('validates public watch addresses and checks EVM mixed-case checksums', () => {
  expect(parseWatchedWalletAddress('solana', ' 11111111111111111111111111111111 ')).toBe('11111111111111111111111111111111')
  expect(parseWatchedWalletAddress('evm', '0x5aeda56215b167893e80b4fe645ba6d5bab767de'))
    .toBe('0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE')
  expect(() => parseWatchedWalletAddress('solana', '111111111111111111111111111111111')).toThrow('public Solana address')
  expect(() => parseWatchedWalletAddress('evm', '0x5aEDA56215b167893e80B4fE645BA6d5Bab767DE')).toThrow('public Ethereum address')
})

it('pins the extension address import to the official PDAO Wallet origin and route', () => {
  const url = new URL(hostedWalletConnectionsUrl)
  expect(url.origin).toBe('https://pdaowallet.com')
  expect(url.pathname + url.search + url.hash).toBe('/#wallet')
})

it('accepts only one extension-generated browser-wallet import marker', () => {
  expect(isBrowserWalletImportIntent('?pdao_import=123e4567-e89b-42d3-a456-426614174000')).toBe(true)
  expect(isBrowserWalletImportIntent('')).toBe(false)
  expect(isBrowserWalletImportIntent('?pdao_import=not-a-uuid')).toBe(false)
  expect(isBrowserWalletImportIntent('?pdao_import=123e4567-e89b-42d3-a456-426614174000&pdao_import=123e4567-e89b-42d3-a456-426614174000')).toBe(false)
})

it('does not request persistent website access for Chrome browser-wallet discovery', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../platforms/chrome/manifest.json', import.meta.url), 'utf8'))
  expect(manifest.host_permissions ?? []).toEqual([])
  expect(manifest.optional_host_permissions).not.toContain('https://pdaowallet.com/*')
  expect(manifest.optional_host_permissions.some((origin: string) => origin.includes('amplifyapp.com'))).toBe(false)
  expect(manifest.optional_host_permissions).toContain('https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com/*')
})

it.each(['chrome-extension:', 'moz-extension:'])('uses the public wallet metadata origin in %s', async protocol => {
  const { walletConnectMetadataOrigin } = await import('./walletConnectionModes')
  vi.stubGlobal('window', { location: { protocol, hostname: '', origin: `${protocol}//wallet-id` } })
  expect(walletConnectMetadataOrigin()).toBe('https://pdaowallet.com')
})
