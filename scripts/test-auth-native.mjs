import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createNativeAuthController, listenForNativeAuth } from '../src/authNative.ts'

const redirectUri = 'org.privatedao.wallet://tenant.example/capacitor/org.privatedao.wallet/callback'
const callback = (state, response = 'code=fixture') => `${redirectUri}?${response}&state=${encodeURIComponent(state)}`
const authorization = state => `https://tenant.example/authorize?state=${encodeURIComponent(state)}&code_challenge=fixture`
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture(overrides = {}) {
  const errors = []
  const opened = []
  let closes = 0
  let dismiss
  const controller = createNativeAuthController({
    redirectUri,
    openBrowser: async url => { opened.push(url) },
    closeBrowser: async () => { closes++ },
    reportError: error => { errors.push(error) },
    scheduleDismissal: finish => {
      dismiss = finish
      return () => { dismiss = undefined }
    },
    ...overrides,
  })
  return {
    controller, errors, opened,
    get closes() { return closes },
    finishDismissal() { const finish = dismiss; dismiss = undefined; finish?.() },
  }
}

test('warm success consumes one transaction across concurrent and completed duplicate responses', async () => {
  const f = fixture()
  const exchange = deferred()
  const urls = []
  const sdk = async url => { urls.push(url); await exchange.promise }
  await f.controller.openUrl(authorization('one'))
  const first = f.controller.handleUrl(callback('one'), sdk)
  assert.equal(f.controller.handleUrl(callback('one', 'error=access_denied'), sdk), first)
  await f.controller.handleUrl(callback('foreign'), sdk)
  await nextTurn()
  assert.deepEqual(urls, [callback('one')])
  f.controller.browserFinished()
  f.finishDismissal()
  assert.equal(f.errors.length, 0)
  exchange.resolve()
  await first
  await f.controller.handleUrl(callback('one', 'code=different'), sdk)
  assert.equal(urls.length, 1)
  assert.equal(f.closes, 1)

  // Code/error values do not identify a transaction: a new state is independent.
  await f.controller.openUrl(authorization('two'))
  await f.controller.handleUrl(callback('two'), sdk)
  assert.deepEqual(urls, [callback('one'), callback('two')])
  assert.equal(f.closes, 2)
})

test('access_denied reaches SDK unchanged, closes before reset, and a new attempt can fail or succeed', async () => {
  const closing = deferred()
  let uiInFlight = true
  const errors = []
  const urls = []
  const f = fixture({
    closeBrowser: () => closing.promise,
    // This models the proposed App reset, not the currently unedited App.
    reportError: error => { uiInFlight = false; errors.push(error) },
  })
  const sdk = async url => {
    urls.push(url)
    throw { error: 'access_denied', error_description: 'Consent was declined' }
  }
  await f.controller.openUrl(authorization('denied'))
  const work = f.controller.handleUrl(callback('denied', 'error=access_denied'), sdk)
  await nextTurn()
  assert.equal(uiInFlight, true)
  f.controller.browserFinished()
  f.finishDismissal()
  closing.resolve()
  await work
  assert.equal(uiInFlight, false)
  assert.deepEqual(errors, [{ code: 'access_denied', description: 'Consent was declined' }])
  await f.controller.handleUrl(callback('denied', 'error=access_denied'), sdk)
  await f.controller.openUrl(authorization('retry-denied'))
  await f.controller.handleUrl(callback('denied'), sdk)
  await f.controller.handleUrl(callback('retry-denied', 'error=access_denied'), sdk)
  assert.equal(urls.length, 2)
  assert.equal(errors.length, 2)
  await f.controller.openUrl(authorization('retry-success'))
  await f.controller.handleUrl(callback('retry-success'), async url => { urls.push(url) })
  assert.equal(urls.length, 3)
  assert.equal(errors.length, 2)
})

test('unrelated URLs and bare logout returns leave the browser and SDK untouched', async () => {
  const f = fixture()
  await f.controller.openUrl(authorization('active'))
  for (const url of [
    'not a URL', redirectUri,
    callback('active').replace('tenant.example', 'other.example'),
    callback('active').replace('org.privatedao.wallet:', 'https:'),
    callback('active').replace('/callback?', '/callback/extra?'),
    callback('active').replace('tenant.example', 'user:pass@tenant.example'),
    callback('foreign', 'error=access_denied'),
  ]) await f.controller.handleUrl(url, async () => assert.fail('Unexpected SDK call'))
  assert.equal(f.closes, 0)
  assert.deepEqual(f.errors, [])
  await f.controller.handleUrl(callback('active'), async () => {})
  assert.equal(f.closes, 1)
})

test('malformed matching responses fail closed and permit a fresh transaction', async () => {
  for (const response of [
    '?code=fixture',
    '?state=active',
    '?code=fixture&state=',
    '?code=fixture&error=access_denied&state=active',
    '?code=fixture&state=active&state=other',
    '?code=fixture&code=second&state=active',
    '?error=access_denied&error=other&state=active',
    '?code=fixture&state=active#fragment',
  ]) {
    const f = fixture()
    await f.controller.openUrl(authorization('active'))
    await f.controller.handleUrl(redirectUri + response, async () => assert.fail('Malformed input reached SDK'))
    assert.equal(f.errors[0]?.code, 'invalid_callback', response)
    assert.equal(f.closes, 1, response)
    await f.controller.openUrl(authorization('retry'))
    let retried = false
    await f.controller.handleUrl(callback('retry'), async () => { retried = true })
    assert.equal(retried, true)
  }
})

test('dismissal cancels only an opened auth attempt; delayed callbacks cannot consume its retry', async () => {
  const f = fixture()
  f.controller.browserFinished()
  f.finishDismissal()
  assert.deepEqual(f.errors, [])
  await f.controller.openUrl(authorization('cancelled'))
  f.controller.browserFinished()
  f.controller.browserFinished()
  f.finishDismissal()
  assert.equal(f.errors.length, 1)
  assert.equal(f.errors[0].code, 'user_cancelled')
  assert.equal(f.closes, 0)
  await f.controller.openUrl(authorization('retry'))
  await f.controller.handleUrl(callback('cancelled'), async () => assert.fail('Cancelled callback reached SDK'))
  await f.controller.handleUrl(callback('retry'), async () => {})
  assert.equal(f.closes, 1)
  assert.equal(f.errors.length, 1)
})

test('callback wins a dismissal race; SDK and browser-close failures still recover', async () => {
  const f = fixture({ closeBrowser: async () => { throw new Error('Already closed') } })
  await f.controller.openUrl(authorization('racing'))
  f.controller.browserFinished()
  const work = f.controller.handleUrl(callback('racing'), async () => { throw new Error('SDK failure') })
  f.finishDismissal()
  await work
  assert.deepEqual(f.errors, [{ code: 'callback_failed', description: '' }])
  await f.controller.openUrl(authorization('retry'))
  await f.controller.handleUrl(callback('retry'), async () => {})
  assert.equal(f.errors.length, 1)
})

test('browser-open failure rejects to App and does not leave a cancellable attempt', async () => {
  const f = fixture({ openBrowser: async () => { throw new Error('Open failed') } })
  await assert.rejects(f.controller.openUrl(authorization('failed')), /Open failed/)
  f.controller.browserFinished()
  f.finishDismissal()
  await f.controller.handleUrl(callback('failed'), async () => assert.fail('Failed-open response reached SDK'))
  assert.deepEqual(f.errors, [])
  await assert.rejects(f.controller.openUrl('https://tenant.example/authorize'), /Missing Auth0 authorization state/)
})

function eventFixture(launchUrl, delayedRegistration) {
  const urlListeners = new Set()
  const finishListeners = new Set()
  let removed = 0
  let launchReads = 0
  const register = async (listeners, listener) => {
    listeners.add(listener)
    if (delayedRegistration) await delayedRegistration
    return { remove: async () => { removed++; listeners.delete(listener) } }
  }
  return {
    events: {
      onUrl: listener => register(urlListeners, listener),
      onFinished: listener => register(finishListeners, listener),
      getLaunchUrl: async () => { launchReads++; return launchUrl ? { url: launchUrl } : undefined },
    },
    emitUrl: url => { for (const listener of urlListeners) listener(url) },
    emitFinished: () => { for (const listener of finishListeners) listener() },
    get removed() { return removed },
    get launchReads() { return launchReads },
  }
}

test('cold launch plus warm event and StrictMode re-registration share one callback', async () => {
  const f = fixture()
  const native = eventFixture(callback('cold', 'error=access_denied'))
  const exchange = deferred()
  let calls = 0
  const sdk = async () => { calls++; await exchange.promise; throw { error: 'access_denied' } }
  const fail = () => assert.fail('Listener failed')
  const cleanup = listenForNativeAuth(f.controller, sdk, native.events, fail)
  await nextTurn()
  native.emitUrl(callback('cold', 'error=access_denied'))
  cleanup()
  const cleanupAgain = listenForNativeAuth(f.controller, sdk, native.events, fail)
  await nextTurn()
  assert.equal(calls, 1)
  exchange.resolve()
  await nextTurn()
  assert.equal(f.errors.length, 1)
  assert.equal(f.closes, 1)
  cleanupAgain()
  await nextTurn()
  assert.equal(native.removed, 4)
  native.emitUrl(callback('after-cleanup'))
  assert.equal(calls, 1)
})

test('cleanup removes listeners registered late and suppresses cold-launch work', async () => {
  const f = fixture()
  const registration = deferred()
  const native = eventFixture(callback('cold'), registration.promise)
  const cleanup = listenForNativeAuth(f.controller, async () => assert.fail('Unmounted callback ran'), native.events,
    () => assert.fail('Listener failed'))
  await nextTurn()
  cleanup()
  native.emitUrl(callback('cold'))
  registration.resolve()
  await nextTurn()
  assert.equal(native.removed, 2)
  assert.equal(native.launchReads, 0)
  assert.equal(f.closes, 0)
})

test('listener and launch lookup failures are handled without unhandled rejections', async () => {
  for (const failing of ['onUrl', 'onFinished', 'getLaunchUrl']) {
    const f = fixture()
    const native = eventFixture()
    let errors = 0
    const cleanup = listenForNativeAuth(f.controller, async () => {}, {
      ...native.events,
      [failing]: async () => { throw new Error('Native bridge unavailable') },
    }, () => { errors++ })
    await nextTurn()
    assert.equal(errors, 1)
    cleanup()
    await nextTurn()
    assert.equal(native.removed, failing === 'getLaunchUrl' ? 2 : 1)
  }
})

test('installed Auth0 SDK keeps its real state/PKCE checks and transaction lifecycle', async t => {
  const oldWindow = globalThis.window
  const oldSessionStorage = globalThis.sessionStorage
  const oldFetch = globalThis.fetch
  const storage = new Map()
  globalThis.window = { crypto: webcrypto, btoa, atob, location: { href: 'https://localhost/', origin: 'https://localhost' } }
  globalThis.sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  }
  globalThis.fetch = async () => assert.fail('Auth tests must not access the network')
  globalThis.window.fetch = globalThis.fetch
  t.after(() => {
    globalThis.window = oldWindow
    globalThis.sessionStorage = oldSessionStorage
    globalThis.fetch = oldFetch
  })
  const { Auth0Client } = await import('@auth0/auth0-spa-js')
  const makeClient = () => new Auth0Client({
    domain: 'tenant.example', clientId: 'native-test', cacheLocation: 'memory',
    authorizationParams: { redirect_uri: redirectUri },
  })
  const transactionKey = 'a0.spajs.txs.native-test'
  const client = makeClient()
  const f = fixture()
  let tokenRequests = []
  // Only replace transport. Authorization URL construction and callback validation are real SDK code.
  client._requestToken = async (body, validation) => { tokenRequests.push({ body, validation }) }
  const begin = async () => {
    await client.loginWithRedirect({ openUrl: f.controller.openUrl })
    return JSON.parse(storage.get(transactionKey))
  }
  const consume = url => f.controller.handleUrl(url, value => client.handleRedirectCallback(value))

  const first = await begin()
  const authorizeUrl = new URL(f.opened[0])
  assert.equal(authorizeUrl.searchParams.get('state'), first.state)
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256')
  const challenge = Buffer.from(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(first.code_verifier))).toString('base64url')
  assert.equal(authorizeUrl.searchParams.get('code_challenge'), challenge)
  await consume(callback(first.state))
  assert.equal(tokenRequests.length, 1)
  assert.equal(tokenRequests[0].body.code_verifier, first.code_verifier)
  assert.equal(tokenRequests[0].validation.nonceIn, first.nonce)
  assert.equal(storage.has(transactionKey), false)

  const second = await begin()
  const preserved = storage.get(transactionKey)
  // Old success/error and foreign states must not delete the new SDK transaction.
  await consume(callback(first.state))
  await consume(callback('foreign', 'error=access_denied'))
  assert.equal(storage.get(transactionKey), preserved)
  await consume(callback(second.state, 'error=access_denied&error_description=Declined'))
  assert.equal(f.errors.at(-1).code, 'access_denied')
  assert.equal(storage.has(transactionKey), false)
  assert.equal(tokenRequests.length, 1)

  const cancelled = await begin()
  f.controller.browserFinished()
  f.finishDismissal()
  assert.equal(f.errors.at(-1).code, 'user_cancelled')
  const retry = await begin()
  await consume(callback(cancelled.state))
  assert.equal(JSON.parse(storage.get(transactionKey)).state, retry.state)
  await consume(callback(retry.state))
  assert.equal(tokenRequests.length, 2)

  // A cold process has no in-memory correlation record; the SDK must reject wrong state.
  await begin()
  const cold = fixture()
  await cold.controller.handleUrl(callback('wrong-state'), url => makeClient().handleRedirectCallback(url))
  assert.equal(cold.errors[0].code, 'state_mismatch')
  assert.equal(storage.has(transactionKey), false)

  await begin()
  const transaction = JSON.parse(storage.get(transactionKey))
  delete transaction.code_verifier
  storage.set(transactionKey, JSON.stringify(transaction))
  await consume(callback(transaction.state))
  assert.equal(f.errors.at(-1).code, 'state_mismatch')
  assert.equal(tokenRequests.length, 2)

  const missing = fixture()
  await missing.controller.handleUrl(callback('missing'), url => makeClient().handleRedirectCallback(url))
  assert.equal(missing.errors[0].code, 'missing_transaction')
  assert.equal(storage.has(transactionKey), false)

  // A restored SDK sessionStorage transaction can be consumed after a cold launch.
  const restored = await begin()
  const resumed = makeClient()
  tokenRequests = []
  resumed._requestToken = async body => { tokenRequests.push(body) }
  const coldSuccess = fixture()
  await coldSuccess.controller.handleUrl(callback(restored.state), url => resumed.handleRedirectCallback(url))
  assert.equal(tokenRequests.length, 1)
  assert.equal(tokenRequests[0].code_verifier, restored.code_verifier)
  assert.deepEqual(coldSuccess.errors, [])
})
