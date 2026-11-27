import { Capacitor } from '@capacitor/core'
import type { Authorization } from '@solana-mobile/wallet-standard-mobile'
import { getWallets } from '@wallet-standard/app'
import type { Wallet } from '@wallet-standard/base'
import bs58 from 'bs58'
import { getAddress } from 'ethers/address'
import { getNativeMobileWalletProviders, makeNativeMobileWallet, type NativeMobileWalletPackage } from './nativeMobileWallet'

// PrivateDAO origin used for wallet protocol identity and the Chrome address import.
const hostedWalletOrigin = 'https://main.d1yr54h1b2l04l.amplifyapp.com'
export const hostedWalletConnectionsUrl = `${hostedWalletOrigin}/#wallet`

export function walletConnectMetadataOrigin() {
  if (typeof window === 'undefined') return
  const { protocol, hostname, origin } = window.location
  const loopback = (protocol === 'http:' || protocol === 'https:') && ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
  if (Capacitor.isNativePlatform() || protocol === 'chrome-extension:' ||
      protocol === 'moz-extension:' || loopback) {
    return 'https://main.d2iwf2bo6lci0r.amplifyapp.com'
  }
  if (protocol === 'https:') return origin
}

export type MobileWalletAdapterSetup = 'registered' | 'unavailable' | 'not-applicable'
let mobileRegistration: Promise<MobileWalletAdapterSetup> | undefined
const nativeWallets = new Map<NativeMobileWalletPackage, { wallet: Wallet; unregister: () => void }>()

export function isRegisteredNativeMobileWallet(wallet: Wallet): boolean {
  return [...nativeWallets.values()].some(entry => entry.wallet === wallet)
}

async function refreshNativeMobileWallets(): Promise<MobileWalletAdapterSetup> {
  const providers = await getNativeMobileWalletProviders()
  for (const [packageName, { unregister }] of nativeWallets) {
    if (providers.some(provider => provider.packageName === packageName)) continue
    nativeWallets.delete(packageName)
    unregister()
  }
  for (const { packageName } of providers) {
    if (nativeWallets.has(packageName)) continue
    const wallet = await makeNativeMobileWallet(packageName)
    if (!wallet) continue
    // Wallet Standard publishes registration synchronously to App's subscriber.
    const entry = { wallet, unregister: () => {} }
    nativeWallets.set(packageName, entry)
    entry.unregister = getWallets().register(wallet)
  }
  return nativeWallets.size ? 'registered' : 'unavailable'
}

export function initializeMobileWalletAdapter(): Promise<MobileWalletAdapterSetup> {
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  if (typeof window === 'undefined' || (!nativeAndroid && !/android/i.test(navigator.userAgent))) {
    return Promise.resolve('not-applicable')
  }
  if (!window.isSecureContext) return Promise.resolve('unavailable')

  if (nativeAndroid) {
    mobileRegistration ??= refreshNativeMobileWallets().finally(() => { mobileRegistration = undefined })
    return mobileRegistration
  }
  mobileRegistration ??= (async () => {
    const wallets = getWallets()
    const { LocalSolanaMobileWalletAdapterWallet, registerMwa } = await import('@solana-mobile/wallet-standard-mobile')
    if (wallets.get().some(wallet => wallet instanceof LocalSolanaMobileWalletAdapterWallet)) return 'registered' as const
    // The SDK treats stored authorization as connected without contacting the wallet.
    // Keep the token for this page's session and require fresh approval after reload.
    let authorization: Authorization | undefined
    registerMwa({
      appIdentity: {
        name: 'PrivateDAO Wallet',
        uri: hostedWalletOrigin,
        icon: 'icons/pdao-128.png',
      },
      authorizationCache: {
        async get() { return authorization },
        async set(value) { authorization = value },
        async clear() { authorization = undefined },
      },
      chains: ['solana:mainnet'],
      // The caller reports the connection failure alongside the provider.
      onWalletNotFound: async () => {},
    })
    return wallets.get().some(wallet => wallet instanceof LocalSolanaMobileWalletAdapterWallet) ? 'registered' as const : 'unavailable' as const
  })().catch((error: unknown) => {
    mobileRegistration = undefined
    throw error
  })
  return mobileRegistration
}

export function parseWatchedWalletAddress(chain: 'solana' | 'evm', input: string): string {
  const address = input.trim()
  if (chain === 'solana') {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) && bs58.decode(address).length === 32) return address
    throw new Error('Enter a valid public Solana address.')
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
    try { return getAddress(address) } catch { /* Invalid mixed-case checksum. */ }
  }
  throw new Error('Enter a valid public Ethereum address.')
}
