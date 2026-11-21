export interface ChromeIdentityRuntime {
  identity: {
    getRedirectURL(path?: string): string
    launchWebAuthFlow(options: { url: string; interactive: boolean }): Promise<string | undefined>
  }
}

export function isChromeExtensionRuntime(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'chrome-extension:'
}

export function chromeAuthRedirectUri(path = 'callback'): string | undefined {
  if (!isChromeExtensionRuntime()) return undefined
  const runtime = (globalThis as typeof globalThis & { chrome?: ChromeIdentityRuntime }).chrome
  if (!runtime?.identity) throw new Error('Chrome Identity is unavailable in this extension context.')
  return runtime.identity.getRedirectURL(path)
}

export async function openChromeAuthUrl(url: string, path = 'callback'): Promise<string> {
  const runtime = (globalThis as typeof globalThis & { chrome?: ChromeIdentityRuntime }).chrome
  if (!runtime?.identity) throw new Error('Chrome Identity is unavailable in this extension context.')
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
