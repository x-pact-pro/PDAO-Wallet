export interface ExtensionIdentityApi {
  getRedirectURL(path?: string): string
  launchWebAuthFlow(options: { url: string; interactive: boolean }): Promise<string | undefined>
}

export interface ExtensionIdentityRuntime {
  identity: ExtensionIdentityApi
}

type ExtensionGlobals = typeof globalThis & {
  browser?: ExtensionIdentityRuntime
  chrome?: ExtensionIdentityRuntime
}

export function isExtensionRuntime(): boolean {
  return typeof window !== 'undefined' &&
    (window.location.protocol === 'chrome-extension:' || window.location.protocol === 'moz-extension:')
}

export function extensionIdentityRuntime(): ExtensionIdentityRuntime | undefined {
  const globals = globalThis as ExtensionGlobals
  const identity = globals.browser?.identity ?? globals.chrome?.identity
  return identity ? { identity } : undefined
}

export function extensionAuthRedirectUri(path = 'callback'): string | undefined {
  if (!isExtensionRuntime()) return undefined
  const runtime = extensionIdentityRuntime()
  if (!runtime) throw new Error('Browser extension identity is unavailable in this wallet context.')
  return runtime.identity.getRedirectURL(path)
}

export async function openExtensionAuthUrl(url: string, path = 'callback'): Promise<string> {
  const runtime = extensionIdentityRuntime()
  if (!runtime) throw new Error('Browser extension identity is unavailable in this wallet context.')
  const redirectUri = runtime.identity.getRedirectURL(path)
  const callback = await runtime.identity.launchWebAuthFlow({ url, interactive: true })
  if (!callback) throw new Error('Sign-in was cancelled. Please try again.')
  const returned = new URL(callback)
  const expected = new URL(redirectUri)
  if (returned.origin !== expected.origin || returned.pathname !== expected.pathname || returned.hash) {
    throw new Error('Unexpected Auth0 extension callback.')
  }
  return callback
}

// Keep the Chrome names as aliases while existing callers and test fixtures migrate.
export const isChromeExtensionRuntime = isExtensionRuntime
export const chromeAuthRedirectUri = extensionAuthRedirectUri
export const openChromeAuthUrl = openExtensionAuthUrl
