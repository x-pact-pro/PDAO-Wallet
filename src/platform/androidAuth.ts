import { Auth0Client, type User } from '@auth0/auth0-spa-js'
import { assertTrustedAuth0 } from '../trustedEndpoints'

const redirectUri = 'org.privatedao.wallet.mobile://auth/callback'
let client: Auth0Client | undefined
let pending = false
let queuedCallback: string | undefined

window.addEventListener('pdao:auth-callback', event => {
  const callback = (event as CustomEvent<unknown>).detail
  if (typeof callback !== 'string' || !callback.startsWith(redirectUri + '?')) return
  queuedCallback = callback
  if (client && !pending) {
    queuedCallback = undefined
    client.handleRedirectCallback(callback)
      .then(() => window.dispatchEvent(new Event('pdao:identity-changed')))
      .catch(() => window.dispatchEvent(new CustomEvent('pdao:auth-error', { detail: 'Sign-in could not be completed. Please try again.' })))
  }
})

export async function initAuth() {
  const config = window.PDAO_CONFIG
  assertTrustedAuth0(config.auth0Domain, config.auth0ClientId)
  client ??= new Auth0Client({ domain: config.auth0Domain, clientId: config.auth0ClientId, cacheLocation: 'memory', useRefreshTokens: false,
    authorizationParams: { redirect_uri: redirectUri, scope: 'openid profile email', audience: 'https://wallet.privatedao.org/api' } })
  if (queuedCallback) {
    const callback = queuedCallback
    queuedCallback = undefined
    await client.handleRedirectCallback(callback)
  }
  return client
}

export async function login(connection?: string, screenHint?: 'login' | 'signup') {
  if (pending) return
  pending = true
  try {
    const auth = await initAuth()
    await auth.loginWithRedirect({
      authorizationParams: { connection: connection || undefined, screen_hint: screenHint, redirect_uri: redirectUri },
      openUrl: url => new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timeout); window.removeEventListener('pdao:auth-callback', receive) }
        const receive = (event: Event) => {
          const callback = (event as CustomEvent<unknown>).detail
          if (typeof callback !== 'string' || !callback.startsWith(redirectUri + '?')) return
          cleanup()
          queuedCallback = undefined
          auth.handleRedirectCallback(callback).then(() => resolve(), reject)
        }
        const timeout = window.setTimeout(() => { cleanup(); reject(new Error('Sign-in timed out. Please try again.')) }, 180000)
        window.addEventListener('pdao:auth-callback', receive)
        window.location.assign(url)
      }),
    })
    window.dispatchEvent(new Event('pdao:identity-changed'))
  } finally { pending = false }
}

export async function logout() { await client?.logout({ openUrl: false }); window.dispatchEvent(new Event('pdao:identity-changed')) }
export async function getIdentity(): Promise<{ authenticated: boolean; user?: User }> {
  const authenticated = client ? await client.isAuthenticated() : false
  return { authenticated, user: authenticated ? await client?.getUser() : undefined }
}
export async function getAccessToken(): Promise<string | undefined> {
  if (!client || !(await client.isAuthenticated())) return undefined
  return client.getTokenSilently({ cacheMode: 'cache-only', authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
}
