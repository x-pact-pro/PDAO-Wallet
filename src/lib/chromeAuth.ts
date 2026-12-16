import { webAuthRedirectUri } from './authCallback.ts'

export interface ExtensionIdentityApi {
  getRedirectURL(path?: string): string
  launchWebAuthFlow(options: { url: string; interactive: boolean }): Promise<string | undefined>
}

type ExtensionMessageSender = { id?: string; url?: string; tab?: { id?: number }; frameId?: number }
type ExtensionMessageListener = (message: unknown, sender: ExtensionMessageSender) => void | Promise<unknown>

interface ExtensionRuntimeApi {
  identity?: ExtensionIdentityApi
  runtime?: {
    id?: string
    sendMessage?: (message: unknown) => Promise<unknown>
    onMessage?: { addListener(listener: ExtensionMessageListener): void; removeListener(listener: ExtensionMessageListener): void }
  }
  tabs?: {
    create(options: { url: string; active: boolean }): Promise<{ id?: number }>
    update(tabId: number, options: { url: string }): Promise<unknown>
    remove(tabId: number): Promise<void>
    onRemoved?: { addListener(listener: (tabId: number) => void): void; removeListener(listener: (tabId: number) => void): void }
  }
}

type ExtensionGlobals = typeof globalThis & {
  browser?: ExtensionRuntimeApi
  chrome?: ExtensionRuntimeApi
}

const FIREFOX_ANDROID_AUTH_RESULT = 'PDAO_FIREFOX_AUTH_RESULT'
const FIREFOX_ANDROID_AUTH_EXPECT = 'PDAO_FIREFOX_AUTH_EXPECT'
const FIREFOX_ANDROID_AUTH_CALLBACK = 'callback'
const FIREFOX_ANDROID_COINBASE_CALLBACK = 'coinbase-import'
const FIREFOX_ANDROID_RETURN_ORIGIN = 'https://pdaowallet.com'
const FIREFOX_ANDROID_AUTH_TIMEOUT_MS = 9 * 60 * 1000

function extensionApiRuntime(): ExtensionRuntimeApi | undefined {
  const globals = globalThis as ExtensionGlobals
  return globals.browser ?? globals.chrome
}

export function isExtensionRuntime(): boolean {
  return typeof window !== 'undefined' &&
    (window.location.protocol === 'chrome-extension:' || window.location.protocol === 'moz-extension:')
}

export function extensionIdentityRuntime(): { identity: ExtensionIdentityApi } | undefined {
  const identity = extensionApiRuntime()?.identity
  return identity ? { identity } : undefined
}

export function isFirefoxAndroidExtensionRuntime(): boolean {
  if (typeof window === 'undefined' || window.location.protocol !== 'moz-extension:') return false
  const runtime = extensionApiRuntime()
  return !runtime?.identity && Boolean(runtime?.runtime?.id && runtime.runtime.sendMessage &&
    runtime.runtime.onMessage && runtime.tabs?.remove && runtime.tabs.onRemoved)
}

function firefoxAndroidReturnUri(path: string): string {
  if (path === FIREFOX_ANDROID_AUTH_CALLBACK) {
    return webAuthRedirectUri(FIREFOX_ANDROID_RETURN_ORIGIN, '/', window.PDAO_CONFIG.auth0.callbackPath)
  }
  if (path === FIREFOX_ANDROID_COINBASE_CALLBACK) {
    return new URL('/coinbase-import', FIREFOX_ANDROID_RETURN_ORIGIN).href
  }
  if (path === '') return `${FIREFOX_ANDROID_RETURN_ORIGIN}/`
  throw new Error('Unsupported Firefox for Android sign-in return path.')
}

export function extensionAuthRedirectUri(path = FIREFOX_ANDROID_AUTH_CALLBACK): string | undefined {
  if (!isExtensionRuntime()) return undefined
  const runtime = extensionApiRuntime()
  if (runtime?.identity) return runtime.identity.getRedirectURL(path)
  if (isFirefoxAndroidExtensionRuntime()) return firefoxAndroidReturnUri(path)
  throw new Error('Browser extension sign-in is unavailable in this wallet context.')
}

function validateAuth0ExtensionCallback(callback: string, redirectUri: string): string {
  const returned = new URL(callback)
  const expected = new URL(redirectUri)
  if (returned.origin !== expected.origin || returned.pathname !== expected.pathname || returned.hash ||
      returned.username || returned.password || callback.length > 8192 ||
      [...returned.searchParams.keys()].some(key => returned.searchParams.getAll(key).length !== 1) ||
      !returned.searchParams.get('state') ||
      Boolean(returned.searchParams.get('code')) === Boolean(returned.searchParams.get('error')) ||
      (returned.searchParams.get('code')?.length ?? 0) > 4096) {
    throw new Error('Unexpected Auth0 extension callback.')
  }
  return callback
}

function validateExtensionReturn(callback: string, redirectUri: string, path: string): string {
  if (path !== FIREFOX_ANDROID_COINBASE_CALLBACK) return validateAuth0ExtensionCallback(callback, redirectUri)
  const returned = new URL(callback)
  const expected = new URL(redirectUri)
  if (returned.origin !== expected.origin || returned.pathname !== expected.pathname || returned.hash ||
      returned.username || returned.password || callback.length > 8192 ||
      [...returned.searchParams.keys()].sort().join(',') !== 'pdao_cex_attempt,pdao_cex_proof' ||
      [...returned.searchParams.keys()].some(key => returned.searchParams.getAll(key).length !== 1) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(returned.searchParams.get('pdao_cex_attempt') || '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(returned.searchParams.get('pdao_cex_proof') || '')) {
    throw new Error('Unexpected wallet account import callback.')
  }
  return callback
}

function openFirefoxAndroidAuthUrl(url: string, path: string, runtime: ExtensionRuntimeApi): Promise<string> {
  const messaging = runtime.runtime
  const tabs = runtime.tabs
  const runtimeMessages = messaging?.onMessage
  const tabRemovals = tabs?.onRemoved
  const redirectUri = firefoxAndroidReturnUri(path)
  if (!messaging?.id || !messaging.sendMessage || !runtimeMessages || !tabs?.create || !tabs.update || !tabs.remove || !tabRemovals) {
    return Promise.reject(new Error('Firefox for Android sign-in is unavailable in this wallet context.'))
  }
  if (path === '') {
    return tabs.create({ url, active: true }).then(() => redirectUri)
  }

  let expected: string | undefined
  try {
    const authorization = new URL(url)
    if (authorization.protocol !== 'https:') throw new Error('invalid authorization URL')
    if (path === FIREFOX_ANDROID_AUTH_CALLBACK) expected = authorization.searchParams.get('state') || undefined
    else if (path === FIREFOX_ANDROID_COINBASE_CALLBACK) expected = authorization.searchParams.get('id') || undefined
  } catch { /* Reject malformed or unbound transactions below. */ }
  if (!expected || expected.length > 1024) return Promise.reject(new Error('Firefox sign-in is missing its one-time return state.'))

  return new Promise<string>((resolve, reject) => {
    let callbackTabId: number | undefined
    let closingCallbackTabId: number | undefined
    let settled = false
    const earlyMessages: Array<{ message: unknown; sender: ExtensionMessageSender }> = []
    const cleanup = () => {
      clearTimeout(timeout)
      runtimeMessages.removeListener(onMessage)
      tabRemovals.removeListener(onRemoved)
    }
    const finish = (error?: Error, callback?: string) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(callback!)
    }
    const accept = (message: unknown, sender: ExtensionMessageSender) => {
      if (!message || typeof message !== 'object') return
      const result = message as { type?: unknown; callbackUrl?: unknown; tabId?: unknown }
      if (result.type !== FIREFOX_ANDROID_AUTH_RESULT || sender.id !== messaging.id ||
          !Number.isInteger(result.tabId) || result.tabId !== callbackTabId || typeof result.callbackUrl !== 'string') return
      try {
        const callback = validateExtensionReturn(result.callbackUrl, redirectUri, path)
        closingCallbackTabId = callbackTabId
        void tabs.remove(callbackTabId!).catch(() => {}).finally(() => finish(undefined, callback))
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Unexpected Auth0 extension callback.'))
      }
    }
    const onMessage: ExtensionMessageListener = (message, sender) => {
      if (!message || typeof message !== 'object' ||
          (message as { type?: unknown }).type !== FIREFOX_ANDROID_AUTH_RESULT || sender.id !== messaging.id) return
      if (callbackTabId === undefined) earlyMessages.push({ message, sender })
      else accept(message, sender)
    }
    const onRemoved = (tabId: number) => {
      if (tabId === callbackTabId && tabId !== closingCallbackTabId)
        finish(new Error('Sign-in was cancelled. Please try again.'))
    }
    const timeout = setTimeout(() => {
      if (callbackTabId !== undefined) void tabs.remove(callbackTabId).catch(() => {})
      finish(new Error('Sign-in timed out. Please try again.'))
    }, FIREFOX_ANDROID_AUTH_TIMEOUT_MS)

    runtimeMessages.addListener(onMessage)
    tabRemovals.addListener(onRemoved)
    void tabs.create({ url: 'about:blank', active: true }).then(tab => {
      if (!Number.isInteger(tab.id)) {
        finish(new Error('Firefox did not open the sign-in tab. Please try again.'))
        return
      }
      callbackTabId = tab.id
      void messaging.sendMessage!({
        type: FIREFOX_ANDROID_AUTH_EXPECT,
        tabId: callbackTabId,
        path: new URL(redirectUri).pathname,
        expected,
      }).then(result => {
        if (!result || typeof result !== 'object' || (result as { registered?: unknown }).registered !== true) {
          void tabs.remove!(callbackTabId!).catch(() => {})
          finish(new Error('Firefox could not safely register this sign-in tab. Please retry.'))
          return
        }
        void tabs.update!(callbackTabId!, { url }).then(() => {
          for (const entry of earlyMessages.splice(0)) accept(entry.message, entry.sender)
        }).catch(() => {
          void tabs.remove!(callbackTabId!).catch(() => {})
          finish(new Error('Firefox could not open the sign-in page. Please try again.'))
        })
      }).catch(() => {
        void tabs.remove!(callbackTabId!).catch(() => {})
        finish(new Error('Firefox could not safely register this sign-in tab. Please retry.'))
      })
    }).catch(() => finish(new Error('Firefox could not open the sign-in tab. Please try again.')))
  })
}

export async function openExtensionAuthUrl(url: string, path = FIREFOX_ANDROID_AUTH_CALLBACK): Promise<string> {
  const runtime = extensionApiRuntime()
  if (runtime?.identity) {
    const redirectUri = runtime.identity.getRedirectURL(path)
    const callback = await runtime.identity.launchWebAuthFlow({ url, interactive: true })
    if (!callback) throw new Error('Sign-in was cancelled. Please try again.')
    return validateExtensionReturn(callback, redirectUri, path)
  }
  if (isFirefoxAndroidExtensionRuntime()) return openFirefoxAndroidAuthUrl(url, path, runtime!)
  throw new Error('Browser extension sign-in is unavailable in this wallet context.')
}

// Keep the Chrome names as aliases while existing callers and test fixtures migrate.
export const isChromeExtensionRuntime = isExtensionRuntime
export const chromeAuthRedirectUri = extensionAuthRedirectUri
export const openChromeAuthUrl = openExtensionAuthUrl
