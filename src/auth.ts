import { createAuth0Client, type Auth0Client, type User } from '@auth0/auth0-spa-js'

let client: Auth0Client | undefined

export async function initAuth() {
  const cfg = window.PDAO_CONFIG
  client = await createAuth0Client({
    domain: cfg.auth0Domain,
    clientId: cfg.auth0ClientId,
    authorizationParams: {
      redirect_uri: `${window.location.origin}/callback`,
      scope: 'openid profile email',
    },
    cacheLocation: 'memory',
    useRefreshTokens: false,
  })
  if (window.location.search.includes('code=') && window.location.search.includes('state=')) {
    await client.handleRedirectCallback()
    history.replaceState({}, document.title, '/')
  }
  return client
}

export function login() {
  return client!.loginWithRedirect({ appState: { returnTo: '/' } })
}

export function logout() {
  return client!.logout({ logoutParams: { returnTo: window.location.origin } })
}

export async function getIdentity(): Promise<{ authenticated: boolean; user?: User }> {
  if (!client) return { authenticated: false }
  const authenticated = await client.isAuthenticated()
  return { authenticated, user: authenticated ? await client.getUser() : undefined }
}
