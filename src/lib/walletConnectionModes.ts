import { Capacitor } from '@capacitor/core'
import type { Authorization } from '@solana-mobile/wallet-standard-mobile'
import { getWallets } from '@wallet-standard/app'
import bs58 from 'bs58'
import { getAddress } from 'ethers/address'
import { makeNativeMobileWallet } from './nativeMobileWallet'

// Canonical hosted wallet for browser extensions that inject only into web pages.
const hostedWalletOrigin = 'https://main.d1yr54h1b2l04l.amplifyapp.com'
export const hostedWalletConnectionsUrl = `${hostedWalletOrigin}/#wallet`
const walletBrowserTarget = encodeURIComponent(hostedWalletConnectionsUrl)
const walletBrowserRef = encodeURIComponent(hostedWalletOrigin)
export const mobileWalletBrowserLinks = {
  phantom: `https://phantom.com/ul/browse/${walletBrowserTarget}?ref=${walletBrowserRef}`,
  solflare: `https://solflare.com/ul/v1/browse/${walletBrowserTarget}?ref=${walletBrowserRef}`,
  metamask: `https://link.metamask.io/dapp/${new URL(hostedWalletOrigin).hostname}`,
} as const

export type MobileWalletAdapterSetup = 'registered' | 'unavailable' | 'not-applicable'
let mobileRegistration: Promise<MobileWalletAdapterSetup> | undefined
let nativeRegistered = false

export function initializeMobileWalletAdapter(): Promise<MobileWalletAdapterSetup> {
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  if (typeof window === 'undefined' || (!nativeAndroid && !/android/i.test(navigator.userAgent))) {
    return Promise.resolve('not-applicable')
  }
  if (!window.isSecureContext) return Promise.resolve('unavailable')

  mobileRegistration ??= (async () => {
    const wallets = getWallets()
    if (nativeAndroid) {
      if (!nativeRegistered) {
        const wallet = await makeNativeMobileWallet()
        if (!wallet) return 'unavailable'
        wallets.register(wallet)
        nativeRegistered = true
      }
      return 'registered'
    }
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
  })().then(status => {
    // Android status can change after installing a compatible wallet outside PDAO.
    if (nativeAndroid && status === 'unavailable') mobileRegistration = undefined
    return status
  }, (error: unknown) => {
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
