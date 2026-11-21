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
import { chromeAuthRedirectUri, isChromeExtensionRuntime } from './lib/chromeAuth'

const auth0 = window.PDAO_CONFIG.auth0
const nativeRuntime = Capacitor.isNativePlatform()
const extensionRuntime = isChromeExtensionRuntime()
const callbackUri = nativeRuntime ? auth0.nativeRedirectUri
  : extensionRuntime ? chromeAuthRedirectUri()!
    : `${window.location.origin}${import.meta.env.BASE_URL}auth/callback`

function NativeAuthRedirectHandler() {
  const { handleRedirectCallback } = useAuth0()
  useEffect(() => {
    if (!nativeRuntime) return
    return listenForNativeAuth(nativeAuth, handleRedirectCallback, {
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
      useRefreshTokens={nativeRuntime}
      // Native callbacks are consumed exactly once by NativeAuthRedirectHandler.
      // Prevent the provider from attempting a second callback transaction when
      // the Capacitor app is resumed after Google/email authentication.
      skipRedirectCallback={nativeRuntime || extensionRuntime}
      authorizationParams={{ redirect_uri: callbackUri, scope: 'openid profile email' }}
      onRedirectCallback={appState => {
        const defaultPath = import.meta.env.BASE_URL === './' ? '/index.html' : import.meta.env.BASE_URL
        const returnTo = appState?.returnTo
        let path = defaultPath
        if (typeof returnTo === 'string' && returnTo.startsWith('/')) {
          try {
            const destination = new URL(returnTo, window.location.href)
            if (destination.protocol === window.location.protocol && destination.host === window.location.host) {
              path = destination.pathname + destination.hash
            }
          } catch {
            // A malformed saved destination returns to the app's entry point.
          }
        }
        window.history.replaceState({}, document.title, path)
        window.dispatchEvent(new Event('hashchange'))
      }}
    >
      <NativeAuthRedirectHandler />
      <App />
    </Auth0Provider>
  </StrictMode>,
)
