import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'

// Exercise the actual small App seam without mounting a browser or contacting
// Auth0. A renamed/restructured seam deliberately requires updating this test.
const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const start = source.indexOf('  const startHumanSignIn =')
const end = source.indexOf('  const startEmbeddedWallet =', start)
assert(start > 0 && end > start, 'Expected existing App sign-in seam')
const seam = stripTypeScriptTypes(source.slice(start, end))
const audience = 'https://wallet.privatedao.org/api'
function fixture(overrides = {}) {
  const calls = [], toasts = []
  const context = {
    authRequestInFlight: { current: false }, authLoading: false,
    isAuthenticated: false, authEnvironmentMismatch: false, authEnabled: true,
    CARD_API_AUDIENCE: audience, nativeAuth: false, extensionRuntime: false, selectedTradeVenue: 'jupiter',
    setToast: message => toasts.push(message),
    loginWithRedirect: async options => { calls.push(options) },
    openNativeAuthUrl: () => { throw new Error('Native external UI forbidden in this fixture') },
    ...overrides,
  }
  const invoke = runInNewContext(`${seam}\nstartHumanSignIn`, context)
  return { calls, toasts, context, invoke }
}

const google = fixture()
google.invoke('google-oauth2')
assert.equal(google.calls.length, 1)
assert.equal(google.calls[0].appState.walletSection, 'overview')
assert.equal(google.calls[0].authorizationParams.connection, 'google-oauth2')
assert.equal(google.calls[0].authorizationParams.audience, audience)
const defaultLogin = fixture()
defaultLogin.invoke()
assert.equal(defaultLogin.calls[0].authorizationParams.connection, 'google-oauth2')
assert.equal(defaultLogin.calls[0].authorizationParams.audience, audience)
for (const destination of ['overview', 'markets', 'cards', 'ask', 'bots', 'trade', 'wallet']) {
  const f = fixture({ isAuthenticated: true })
  assert.equal(f.calls.length, 0, 'Rendering does not authorize')
  f.invoke(undefined, destination)
  f.invoke(undefined, destination)
  assert.equal(f.calls.length, 1, 'Only one active SDK transaction')
  assert.equal(f.calls[0].appState.walletSection, destination)
  assert.equal(f.calls[0].authorizationParams.audience, audience)
  assert.equal(f.calls[0].authorizationParams.connection, 'google-oauth2')
}
for (const destination of ['identity']) {
  const f = fixture({ isAuthenticated: true })
  f.invoke(undefined, destination)
  assert.equal(f.calls.length, 0, 'No unrelated account reauthorization')
}
const dock = fixture()
dock.invoke('dock-connection', 'identity')
assert.equal(dock.calls[0].authorizationParams.connection, 'dock-connection')
assert.equal('audience' in dock.calls[0].authorizationParams, false)
for (const guard of [
  { authLoading: true }, { authRequestInFlight: { current: true } },
  { authEnvironmentMismatch: true }, { authEnabled: false },
]) {
  const f = fixture(guard)
  f.invoke(undefined, 'ask')
  assert.equal(f.calls.length, 0)
}
const failure = fixture({ loginWithRedirect: async () => { throw new Error('Synthetic cancellation') } })
failure.invoke(undefined, 'bots')
await Promise.resolve()
assert.equal(failure.context.authRequestInFlight.current, false)
assert.equal(failure.toasts.length, 1)
console.log('Explicit Ask/Bots account authorization and ordinary sign-in seam checks passed.')
