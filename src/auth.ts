import { createAuth0Client, type Auth0Client, type User } from '@auth0/auth0-spa-js'
import { assertTrustedAuth0 } from './trustedEndpoints'

let client: Auth0Client | undefined

export async function initAuth() {
  const cfg = window.PDAO_CONFIG
  assertTrustedAuth0(cfg.auth0Domain, cfg.auth0ClientId)
  client = await createAuth0Client({
    domain: cfg.auth0Domain,
    clientId: cfg.auth0ClientId,
    authorizationParams: { redirect_uri: `${window.location.origin}/callback`, scope: 'openid profile email offline_access', audience: 'https://wallet.privatedao.org/api' },
    cacheLocation: 'memory',
    useRefreshTokens: true,
    useRefreshTokensFallback: true,
  })
  const query = new URLSearchParams(window.location.search)
  if ((query.has('code') || query.has('error')) && query.has('state')) {
    await client.handleRedirectCallback()
    history.replaceState({}, document.title, '/')
  }
  return client
}

export function login(connection?: string, screenHint?: 'login' | 'signup') {
  return client!.loginWithRedirect({
    authorizationParams: { connection: connection || undefined, screen_hint: screenHint, redirect_uri: `${window.location.origin}/callback` },
    appState: { returnTo: '/' },
  })
}
export function logout() { return client!.logout({ logoutParams: { returnTo: window.location.origin } }) }
export async function getIdentity(): Promise<{ authenticated: boolean; user?: User }> {
  if (!client) return { authenticated: false }
  const authenticated = await client.isAuthenticated()
  return { authenticated, user: authenticated ? await client.getUser() : undefined }
}

/** Access token for the dedicated PDAO Wallet API audience; never expose the Auth0 client secret. */
export async function getAccessToken(): Promise<string | undefined> {
  if (!window.PDAO_CONFIG.auth0Enabled || !client || !(await client.isAuthenticated())) return undefined
  return client.getTokenSilently({ authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
}
