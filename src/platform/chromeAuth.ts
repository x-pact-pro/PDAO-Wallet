import { Auth0Client, type User } from '@auth0/auth0-spa-js'
import { assertTrustedAuth0 } from '../trustedEndpoints'

declare const chrome: {
  identity: {
    getRedirectURL(path?: string): string
    launchWebAuthFlow(options: { url: string; interactive: boolean }): Promise<string | undefined>
  }
}

let client: Auth0Client | undefined
let pending = false

export async function initAuth() {
  const config = window.PDAO_CONFIG
  assertTrustedAuth0(config.auth0Domain, config.auth0ClientId)
  client ??= new Auth0Client({
    domain: config.auth0Domain,
    clientId: config.auth0ClientId,
    cacheLocation: 'memory',
    useRefreshTokens: false,
    authorizationParams: {
      redirect_uri: chrome.identity.getRedirectURL('callback'),
      scope: 'openid profile email',
      audience: 'https://wallet.privatedao.org/api',
    },
  })
  return client
}

export async function login(connection?: string, screenHint?: 'login' | 'signup') {
  if (pending) return
  pending = true
  try {
    const auth = await initAuth()
    const redirectUri = chrome.identity.getRedirectURL('callback')
    await auth.loginWithRedirect({
      authorizationParams: { connection: connection || undefined, screen_hint: screenHint, redirect_uri: redirectUri },
      openUrl: async url => {
        const callback = await chrome.identity.launchWebAuthFlow({ url, interactive: true })
        if (!callback) throw new Error('Sign-in was cancelled. Please try again.')
        const returned = new URL(callback)
        const expected = new URL(redirectUri)
        if (returned.origin !== expected.origin || returned.pathname !== expected.pathname) throw new Error('Unexpected sign-in callback')
        await auth.handleRedirectCallback(callback)
      },
    })
    window.dispatchEvent(new Event('pdao:identity-changed'))
  } finally { pending = false }
}

export async function logout() {
  await client?.logout({ openUrl: false })
  window.dispatchEvent(new Event('pdao:identity-changed'))
}

export async function getIdentity(): Promise<{ authenticated: boolean; user?: User }> {
  const authenticated = client ? await client.isAuthenticated() : false
  return { authenticated, user: authenticated ? await client?.getUser() : undefined }
}

export async function getAccessToken(): Promise<string | undefined> {
  if (!client || !(await client.isAuthenticated())) return undefined
  return client.getTokenSilently({ cacheMode: 'cache-only', authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
}
