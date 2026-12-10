/** Match only the configured native OAuth response; the SDK verifies transaction state and PKCE. */
export function isNativeAuthCallback(url: string, redirectUri: string): boolean {
  try {
    const incoming = new URL(url)
    const expected = new URL(redirectUri)
    return incoming.protocol === expected.protocol && incoming.host === expected.host
      && incoming.pathname === expected.pathname && !incoming.username && !incoming.password
      && !incoming.hash && Boolean(incoming.searchParams.get('state'))
      && Boolean(incoming.searchParams.get('code') || incoming.searchParams.get('error'))
  } catch {
    return false
  }
}

/** Build a web redirect URI from the deployment base path and configured Auth0 callback path. */
export function webAuthRedirectUri(origin: string, baseUrl: string, callbackPath: string): string {
  const originUrl = new URL(origin)
  const base = new URL(baseUrl, originUrl)
  if (base.origin !== originUrl.origin) throw new Error('Auth0 web callback base must use the application origin.')

  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
  const callbackRelativePath = callbackPath.replace(/^\/+/, '')
  if (!callbackRelativePath || callbackRelativePath.split('/').includes('..') || callbackRelativePath.includes('?') || callbackRelativePath.includes('#')) {
    throw new Error('Auth0 web callback path must be a relative path.')
  }

  return new URL(`${basePath}${callbackRelativePath}`, originUrl).toString()
}
