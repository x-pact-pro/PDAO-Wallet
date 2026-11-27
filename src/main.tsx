import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Auth0Provider, useAuth0 } from '@auth0/auth0-react'
import { App as CapacitorApp } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Capacitor } from '@capacitor/core'
import '@fontsource/dm-sans/400.css'
import '@fontsource/dm-sans/500.css'
import '@fontsource/dm-sans/600.css'
import '@fontsource/dm-sans/700.css'
import '@fontsource/dm-mono/400.css'
import '@fontsource/dm-mono/500.css'
import '@fontsource/playfair-display/400.css'
import '@fontsource/playfair-display/400-italic.css'
import './index.css'
import App from './App.tsx'
import { listenForNativeAuth } from './authNative'
import { nativeAuth, reportNativeAuthError } from './authNativeRuntime'
import { extensionAuthRedirectUri, isExtensionRuntime } from './lib/chromeAuth'
import { finishManualSignIn, finishWalletSignIn } from './lib/signInDestination'

const auth0 = window.PDAO_CONFIG.auth0
const nativeRuntime = Capacitor.isNativePlatform()
const extensionRuntime = isExtensionRuntime()
const callbackUri = nativeRuntime ? auth0.nativeRedirectUri
  : extensionRuntime ? extensionAuthRedirectUri()!
    : `${window.location.origin}${import.meta.env.BASE_URL}auth/callback`

function NativeAuthRedirectHandler() {
  const { handleRedirectCallback } = useAuth0()
  useEffect(() => {
    if (!nativeRuntime) return
    return listenForNativeAuth(nativeAuth, url => finishManualSignIn(url, handleRedirectCallback), {
      onUrl: listener => CapacitorApp.addListener('appUrlOpen', ({ url }) => listener(url)),
      onFinished: listener => Browser.addListener('browserFinished', listener),
      getLaunchUrl: () => CapacitorApp.getLaunchUrl(),
    }, () => reportNativeAuthError({
      code: 'native_listener_failed',
      description: 'Sign-in callback could not be received. Please reopen the app and try again.',
    }))
  }, [handleRedirectCallback])
  return null
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Auth0Provider
      domain={auth0.domain}
      clientId={nativeRuntime ? auth0.nativeClientId : auth0.clientId}
      cacheLocation="memory"
      useRefreshTokens={nativeRuntime || extensionRuntime}
      // Native callbacks are consumed exactly once by NativeAuthRedirectHandler.
      // Prevent the provider from attempting a second callback transaction when
      // the Capacitor app is resumed after Google/email authentication.
      skipRedirectCallback={nativeRuntime || extensionRuntime}
      authorizationParams={{ redirect_uri: callbackUri, scope: 'openid profile email' }}
      onRedirectCallback={finishWalletSignIn}
    >
      <NativeAuthRedirectHandler />
      <App />
    </Auth0Provider>
  </StrictMode>,
)
