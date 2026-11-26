import { isNativeAuthCallback } from './lib/authCallback.ts'

export type NativeAuthError = { code: string; description: string }
type RedirectHandler = (url: string) => Promise<unknown>
type ListenerHandle = { remove: () => Promise<void> }
type Attempt = { state: string; processing: boolean }

type NativeAuthOptions = {
  redirectUri: string
  openBrowser: (url: string) => Promise<void>
  closeBrowser: () => Promise<void>
  reportError: (error: NativeAuthError) => void
  scheduleDismissal?: (finish: () => void) => () => void
}

/**
 * Correlation only: the SDK still owns the transaction, state/PKCE validation,
 * code exchange and tokens. Never read or modify its transaction storage here.
 */
export function createNativeAuthController(options: NativeAuthOptions) {
  const completed = new Set<string>()
  let attempt: Attempt | undefined
  let pending: Promise<void> | undefined
  let cancelDismissal: (() => void) | undefined
  const scheduleDismissal = options.scheduleDismissal ?? (finish => {
    // Native dismissal and appUrlOpen can arrive in either order.
    const timer = setTimeout(finish, 250)
    return () => clearTimeout(timer)
  })

  const remember = (state: string) => {
    completed.add(state)
    // Keep recent replay protection bounded; these are states, never codes/tokens.
    if (completed.size > 64) completed.delete(completed.values().next().value!)
  }
  const clearDismissal = () => {
    cancelDismissal?.()
    cancelDismissal = undefined
  }
  const closeBrowser = async () => {
    try { await options.closeBrowser() } catch { /* A dismissed browser may already be closed. */ }
  }

  const openUrl = async (url: string) => {
    const states = new URL(url).searchParams.getAll('state')
    if (states.length !== 1 || !states[0]) throw new Error('Missing Auth0 authorization state')
    if (pending) throw new Error('Auth0 callback is still being completed')
    clearDismissal()
    if (attempt) remember(attempt.state)
    const current = { state: states[0], processing: false }
    attempt = current
    try {
      // This is the unmodified URL supplied by loginWithRedirect's openUrl.
      await options.openBrowser(url)
    } catch (error) {
      if (attempt === current) {
        clearDismissal()
        remember(current.state)
        attempt = undefined
      }
      // App's loginWithRedirect catch owns browser-open errors.
      throw error
    }
  }

  const handleUrl = (url: string, handleRedirectCallback: RedirectHandler): Promise<void> => {
    let incoming: URL
    try {
      incoming = new URL(url)
      const expected = new URL(options.redirectUri)
      if (incoming.protocol !== expected.protocol || incoming.host !== expected.host
        || incoming.pathname !== expected.pathname || incoming.username || incoming.password) return Promise.resolve()
    } catch { return Promise.resolve() }

    const params = incoming.searchParams
    // A bare return URI can be a logout redirect, not an authentication response.
    if (!['state', 'code', 'error'].some(key => params.has(key))) return Promise.resolve()
    const states = params.getAll('state')
    const state = states.length === 1 ? states[0] : ''
    if (state && completed.has(state)) return Promise.resolve()
    if (attempt?.processing) {
      // Duplicate delivery shares the work. Another state cannot own this exchange.
      return state === attempt.state ? pending! : Promise.resolve()
    }
    // A stale/foreign response must not consume the SDK's newer transaction.
    if (attempt && state && state !== attempt.state) return Promise.resolve()

    const valid = isNativeAuthCallback(url, options.redirectUri)
      && states.length === 1
      && params.getAll('code').length + params.getAll('error').length === 1
    const current = attempt ?? { state, processing: false }
    attempt = current
    current.processing = true
    clearDismissal()

    // Defer invocation so simultaneous warm/cold deliveries see the reservation.
    pending = Promise.resolve().then(async () => {
      let failure: NativeAuthError | undefined
      try {
        if (!valid) {
          failure = { code: 'invalid_callback', description: 'Invalid sign-in callback. Please try again.' }
        } else {
          await handleRedirectCallback(url)
        }
      } catch (error) {
        const detail = error && typeof error === 'object'
          ? error as { error?: unknown; error_description?: unknown } : undefined
        failure = {
          code: typeof detail?.error === 'string' ? detail.error : 'callback_failed',
          description: typeof detail?.error_description === 'string' ? detail.error_description : '',
        }
      } finally {
        if (current.state) remember(current.state)
        // Finish closing before notifying App that a retry is possible.
        await closeBrowser()
        attempt = undefined
        pending = undefined
      }
      if (failure) options.reportError(failure)
    })
    return pending
  }

  const browserFinished = () => {
    const current = attempt
    if (!current || current.processing || cancelDismissal) return
    cancelDismissal = scheduleDismissal(() => {
      cancelDismissal = undefined
      if (attempt !== current || current.processing) return
      remember(current.state)
      attempt = undefined
      options.reportError({ code: 'user_cancelled', description: 'Sign-in was cancelled. Please try again.' })
    })
  }

  return { openUrl, handleUrl, browserFinished }
}

type NativeAuthController = ReturnType<typeof createNativeAuthController>
type NativeAuthEvents = {
  onUrl: (listener: (url: string) => void) => Promise<ListenerHandle>
  onFinished: (listener: () => void) => Promise<ListenerHandle>
  getLaunchUrl: () => Promise<{ url: string } | undefined>
}

/** Own only these listeners, including registrations that resolve after cleanup. */
export function listenForNativeAuth(
  controller: NativeAuthController,
  handleRedirectCallback: RedirectHandler,
  events: NativeAuthEvents,
  reportListenerError: () => void,
) {
  let active = true
  const registrations: Promise<ListenerHandle | undefined>[] = []
  const register = (subscribe: () => Promise<ListenerHandle>) => {
    const registration = Promise.resolve().then(subscribe).then(async listener => {
      if (!active) { await listener.remove(); return undefined }
      return listener
    }).catch(() => {
      if (active) reportListenerError()
      return undefined
    })
    registrations.push(registration)
    return registration
  }
  const onUrl = register(() => events.onUrl(url => {
    if (active) void controller.handleUrl(url, handleRedirectCallback)
  }))
  const onFinished = register(() => events.onFinished(() => {
    if (active) controller.browserFinished()
  }))
  void Promise.all([onUrl, onFinished]).then(async listeners => {
    if (!active || listeners.some(listener => !listener)) return
    const result = await events.getLaunchUrl()
    if (active && result?.url) await controller.handleUrl(result.url, handleRedirectCallback)
  }).catch(() => { if (active) reportListenerError() })
  return () => {
    active = false
    for (const registration of registrations) {
      void registration.then(listener => listener?.remove()).catch(() => undefined)
    }
  }
}
