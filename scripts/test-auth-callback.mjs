import assert from 'node:assert/strict'
import fs from 'node:fs'
import { isNativeAuthCallback } from '../src/lib/authCallback.ts'
import { chromeAuthRedirectUri, isChromeExtensionRuntime, openChromeAuthUrl } from '../src/lib/chromeAuth.ts'
import { finishManualSignIn, signInSection } from '../src/lib/signInDestination.ts'

const redirect = 'org.privatedao.wallet://tenant.us.auth0.com/capacitor/org.privatedao.wallet/callback'
assert.equal(isNativeAuthCallback(`${redirect}?code=example&state=transaction`, redirect), true)
assert.equal(isNativeAuthCallback(`${redirect}?error=access_denied&state=transaction`, redirect), true)
for (const url of [
  `${redirect}?code=example`, `${redirect}?state=transaction`,
  `${redirect}/extra?code=example&state=transaction`,
  `${redirect.replace('tenant.us.auth0.com', 'other.example')}?code=example&state=transaction`,
  `${redirect.replace('org.privatedao.wallet:', 'https:')}?code=example&state=transaction`,
  `${redirect}?code=example&state=transaction#fragment`, 'not a URL',
]) assert.equal(isNativeAuthCallback(url, redirect), false, url)

const mainSource = fs.readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8')
assert.match(mainSource, /skipRedirectCallback=\{nativeRuntime \|\| extensionRuntime\}/)
assert.match(mainSource, /Native callbacks are consumed exactly once/)

globalThis.window = { location: { protocol: 'chrome-extension:' } }
let nextCallback = 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback?code=example&state=transaction'
globalThis.chrome = { identity: {
  getRedirectURL: path => `https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/${path || ''}`,
  launchWebAuthFlow: async () => nextCallback,
} }
assert.equal(isChromeExtensionRuntime(), true)
assert.equal(chromeAuthRedirectUri(), 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback')
assert.equal(await openChromeAuthUrl('https://tenant.example/authorize'), nextCallback)
nextCallback = 'https://attacker.example/callback?code=example&state=transaction'
await assert.rejects(openChromeAuthUrl('https://tenant.example/authorize'), /Unexpected Auth0 extension callback/)
assert.equal(signInSection(undefined), 'overview')
assert.equal(signInSection({ returnTo: 'https://other.example/', walletSection: 'markets' }), 'overview')
for (const walletSection of ['cards', 'wallet', 'identity', 'ask', 'bots', 'trade']) {
  assert.equal(signInSection({ walletSection }), walletSection)
}
const destinations = []
const navigate = appState => destinations.push(signInSection(appState))
const verified = Promise.withResolvers()
const completion = finishManualSignIn(redirect, async url => {
  assert.equal(url, redirect)
  return verified.promise
}, navigate)
assert.deepEqual(destinations, [])
verified.resolve({})
await completion
await finishManualSignIn(redirect, async () => ({ appState: { walletSection: 'cards' } }), navigate)
for (const walletSection of ['ask', 'bots', 'trade']) {
  const pending = Promise.withResolvers()
  const before = destinations.length
  const callback = finishManualSignIn(redirect, () => pending.promise, navigate)
  assert.equal(destinations.length, before, 'Never navigate before SDK verification')
  pending.resolve({ appState: { walletSection } })
  await callback
}
await assert.rejects(finishManualSignIn(redirect, async () => { throw new Error('Invalid state') }, navigate))
assert.deepEqual(destinations, ['overview', 'cards', 'ask', 'bots', 'trade'])
console.log('Native and Chrome Auth0 callback boundary checks passed.')

// Run the native lifecycle/SDK regressions from the existing npm test entrypoint.
await import('./test-auth-native.mjs')
await import('./test-auth-plan-entry.mjs')
