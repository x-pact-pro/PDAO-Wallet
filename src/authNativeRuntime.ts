import { Browser } from '@capacitor/browser'
import { createNativeAuthController } from './authNative'
import type { NativeAuthError } from './authNative'

export const reportNativeAuthError = (detail: NativeAuthError) => {
  window.dispatchEvent(new CustomEvent('pdao-auth-error', { detail }))
}

// Shared with App's openUrl adapter; survives StrictMode listener re-registration.
export const nativeAuth = createNativeAuthController({
  redirectUri: window.PDAO_CONFIG.auth0.nativeRedirectUri,
  openBrowser: url => Browser.open({ url, windowName: '_self' }),
  closeBrowser: () => Browser.close(),
  reportError: reportNativeAuthError,
})

/** Pass directly as loginWithRedirect({ openUrl }) on native platforms only. */
export const openNativeAuthUrl = nativeAuth.openUrl
