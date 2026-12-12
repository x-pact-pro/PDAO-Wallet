import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { isNativeAuthCallback, webAuthRedirectUri } from '../src/lib/authCallback.ts'
import {
  chromeAuthRedirectUri, extensionAuthRedirectUri, isChromeExtensionRuntime, isExtensionRuntime,
  openChromeAuthUrl, openExtensionAuthUrl,
} from '../src/lib/chromeAuth.ts'
import { finishManualSignIn, signInSection } from '../src/lib/signInDestination.ts'
import { reconcileWalletConnectionClients, reconcileWalletOrigins } from './auth0-wallet-origin-reconcile.mjs'

const redirect = 'com.pdaowallet://tenant.us.auth0.com/capacitor/com.pdaowallet/callback'
assert.equal(isNativeAuthCallback(`${redirect}?code=example&state=transaction`, redirect), true)
assert.equal(isNativeAuthCallback(`${redirect}?error=access_denied&state=transaction`, redirect), true)
for (const url of [
  `${redirect}?code=example`, `${redirect}?state=transaction`,
  `${redirect}/extra?code=example&state=transaction`,
  `${redirect.replace('tenant.us.auth0.com', 'other.example')}?code=example&state=transaction`,
  `${redirect.replace('com.pdaowallet:', 'https:')}?code=example&state=transaction`,
  `${redirect}?code=example&state=transaction#fragment`, 'not a URL',
]) assert.equal(isNativeAuthCallback(url, redirect), false, url)

const mainSource = fs.readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8')
const publicRuntimeConfig = fs.readFileSync(new URL('../public/pdao-config.js', import.meta.url), 'utf8')
const androidManifest = fs.readFileSync(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
assert.match(mainSource, /skipRedirectCallback=\{nativeRuntime \|\| extensionRuntime\}/)
assert.match(mainSource, /useRefreshTokens=\{nativeRuntime \|\| extensionRuntime\}/)
assert.match(mainSource, /webAuthRedirectUri\(window\.location\.origin, import\.meta\.env\.BASE_URL, auth0\.callbackPath\)/)
assert.match(mainSource, /Native callbacks are consumed exactly once/)
assert.match(publicRuntimeConfig, /domain:\s*'auth\.pdaowallet\.com'/)
assert.doesNotMatch(publicRuntimeConfig, /dev-xojmajo443e15z7n\.us\.auth0\.com/)
const nativeRedirectUri = publicRuntimeConfig.match(/nativeRedirectUri:\s*'([^']+)'/)?.[1]
const callbackPath = publicRuntimeConfig.match(/callbackPath:\s*'([^']+)'/)?.[1]
assert.ok(nativeRedirectUri, 'Runtime Auth0 config must define the native redirect URI')
assert.ok(callbackPath, 'Runtime Auth0 config must define the web callback path')
assert.equal(webAuthRedirectUri('https://pdaowallet.com', '/', callbackPath), 'https://pdaowallet.com/auth/callback')
assert.equal(webAuthRedirectUri('https://pdaowallet.com', '/wallet/', callbackPath), 'https://pdaowallet.com/wallet/auth/callback')
assert.throws(() => webAuthRedirectUri('https://pdaowallet.com', 'https://attacker.example/', callbackPath), /application origin/)
assert.throws(() => webAuthRedirectUri('https://pdaowallet.com', '/', '/../callback'), /relative path/)
const androidCallbackFilter = androidManifest.match(/<data\s+android:scheme="([^"]+)"\s+android:host="([^"]+)"\s+android:pathPrefix="([^"]+)"\s*\/>/)
assert.ok(androidCallbackFilter, 'Android must register an Auth0 deep-link intent filter')
const nativeRedirect = new URL(nativeRedirectUri)
assert.equal(nativeRedirect.protocol.slice(0, -1), androidCallbackFilter[1])
assert.equal(nativeRedirect.host, androidCallbackFilter[2])
assert.ok(nativeRedirect.pathname.startsWith(androidCallbackFilter[3]), 'Android callback path prefix must receive the configured Auth0 redirect')
const firefoxManifest = JSON.parse(fs.readFileSync(new URL('../platforms/firefox/manifest.json', import.meta.url), 'utf8'))
const chromeManifest = JSON.parse(fs.readFileSync(new URL('../platforms/chrome/manifest.json', import.meta.url), 'utf8'))
const firefoxRegistration = fs.readFileSync(new URL('./register-wallet-web-origins.mjs', import.meta.url), 'utf8')
assert.equal(firefoxManifest.browser_specific_settings.gecko.id, 'pdaowallet-firefox-v2@pdaowallet.com')
assert.equal(firefoxManifest.browser_specific_settings.gecko_android.strict_min_version, '154.0')
assert.equal(createHash('sha1').update(firefoxManifest.browser_specific_settings.gecko.id).digest('hex'),
  '704ca187eca8e2f38b2f77f9e55aaa295e52d542')
assert.equal(firefoxManifest.background.scripts.includes('open-wallet.js'), true)
assert.equal('service_worker' in firefoxManifest.background, false)
assert.ok(!firefoxManifest.host_permissions.some(origin => /api\.(?:exchange\.coinbase|kraken)\.com/.test(origin)),
  'Firefox must not request unused direct Coinbase or Kraken API access')
assert.match(firefoxRegistration, /https:\/\/main\.d1yr54h1b2l04l\.amplifyapp\.com/)
assert.match(firefoxRegistration, /https:\/\/main\.d2iwf2bo6lci0r\.amplifyapp\.com/)
assert.match(firefoxRegistration, /createHash\('sha1'\)\.update\(firefoxId\)\.digest\('hex'\)/)
assert.match(firefoxRegistration, /firefoxRedirect\}\/callback/)
assert.match(firefoxRegistration, /allowed_logout_urls:[\s\S]*firefoxRedirect/)
assert.match(firefoxRegistration, /'ckjgdmmkajjebofnmjmpfjlibkhpfdgh'/)
assert.match(firefoxRegistration, /chromeExtensionIds\.map\(id => `https:\/\/\$\{id\}\.chromiumapp\.org\/callback`\)/)
assert.match(firefoxRegistration, /chromeExtensionIds\.map\(id => `chrome-extension:\/\/\$\{id\}`\)/)
assert.match(firefoxRegistration, /name: 'Google', enabled: true/)
assert.match(firefoxRegistration, /name: 'Twitter', enabled: false/)
assert.match(firefoxRegistration, /name: 'username\/password', enabled: false/)
assert.ok(chromeManifest.permissions.includes('activeTab'))
assert.deepEqual(chromeManifest.optional_permissions, ['scripting'])
assert.ok(chromeManifest.side_panel.default_path === 'index.html')
assert.ok(!chromeManifest.optional_host_permissions.some(origin => origin.includes('pdaowallet.com')))

const originAdditions = {
  callbacks: ['https://pdaowallet.com/auth/callback', 'https://firefox-extension.example/callback', 'https://chrome-extension.example/callback'],
  web_origins: ['https://pdaowallet.com', 'chrome-extension://published-id'],
  allowed_logout_urls: ['https://pdaowallet.com/', 'https://chrome-extension.example/'],
}
const retiredOrigins = {
  callbacks: ['https://wallet.privatedao.org/auth/callback', 'https://x-pact-pro.github.io/PDAO-Wallet-Experience/auth/callback'],
  web_origins: ['https://wallet.privatedao.org', 'https://x-pact-pro.github.io'],
  allowed_origins: ['https://wallet.privatedao.org', 'https://x-pact-pro.github.io'],
  allowed_logout_urls: ['https://wallet.privatedao.org/', 'https://x-pact-pro.github.io/PDAO-Wallet-Experience/'],
}
const existingOrigins = {
  callbacks: [
    'http://localhost:5173/auth/callback',
    'https://wallet.privatedao.org/auth/callback',
    'https://x-pact-pro.github.io/PDAO-Wallet-Experience/auth/callback',
  ],
  web_origins: ['https://x-pact-pro.github.io', 'https://wallet.privatedao.org'],
  allowed_origins: ['https://wallet.privatedao.org', 'https://agent.privatedao.org'],
  allowed_logout_urls: [
    'http://localhost:5173/',
    'https://wallet.privatedao.org/',
    'https://x-pact-pro.github.io/PDAO-Wallet-Experience/',
  ],
}
const reconciledOrigins = reconcileWalletOrigins(existingOrigins, originAdditions, retiredOrigins)
assert.deepEqual(reconciledOrigins.patch.callbacks, [
  'http://localhost:5173/auth/callback',
  'https://pdaowallet.com/auth/callback',
  'https://firefox-extension.example/callback',
  'https://chrome-extension.example/callback',
])
assert.deepEqual(reconciledOrigins.patch.web_origins, ['https://pdaowallet.com', 'chrome-extension://published-id'])
assert.deepEqual(reconciledOrigins.patch.allowed_origins, ['https://agent.privatedao.org'])
assert.deepEqual(reconciledOrigins.patch.allowed_logout_urls, [
  'http://localhost:5173/',
  'https://pdaowallet.com/',
  'https://chrome-extension.example/',
])
assert.deepEqual(
  reconcileWalletOrigins(reconciledOrigins.expected, originAdditions, retiredOrigins).patch,
  {},
  'Origin reconciliation must be idempotent',
)
assert.throws(() => reconcileWalletOrigins({ callbacks: 'not-an-array' }, originAdditions, retiredOrigins), /array of strings/)
const walletWebId = 'wallet-web'
const walletAndroidId = 'wallet-android'
const otherClientId = 'unrelated-application'
const existingClients = [
  { client_id: walletWebId },
  { client_id: otherClientId },
  { client_id: walletAndroidId },
]
assert.deepEqual(
  reconcileWalletConnectionClients(existingClients, [walletWebId, walletAndroidId], true).patch,
  [],
  'The approved Google connection remains enabled for both Wallet clients',
)
assert.deepEqual(
  reconcileWalletConnectionClients(existingClients, [walletWebId, walletAndroidId], false).patch,
  [{ client_id: walletWebId, status: false }, { client_id: walletAndroidId, status: false }],
  'Non-Google connections are disabled only for the Wallet clients',
)
assert.deepEqual(
  reconcileWalletConnectionClients(existingClients, [walletWebId, walletAndroidId], false).expected,
  { [walletWebId]: false, [walletAndroidId]: false },
)
assert.deepEqual(
  reconcileWalletConnectionClients([{ client_id: walletWebId, status: false }], [walletWebId], true).patch,
  [{ client_id: walletWebId, status: true }],
)
assert.throws(() => reconcileWalletConnectionClients([{ client_id: walletWebId, status: 'true' }], [walletWebId], false), /optional boolean status/)

globalThis.window = { location: { protocol: 'chrome-extension:' } }
let nextCallback = 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback?code=example&state=transaction'
globalThis.chrome = { identity: {
  getRedirectURL: path => `https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/${path || ''}`,
  launchWebAuthFlow: async () => nextCallback,
} }
assert.equal(isChromeExtensionRuntime(), true)
assert.equal(isExtensionRuntime(), true)
assert.equal(chromeAuthRedirectUri(), 'https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback')
assert.equal(await openChromeAuthUrl('https://tenant.example/authorize'), nextCallback)
nextCallback = 'https://attacker.example/callback?code=example&state=transaction'
await assert.rejects(openChromeAuthUrl('https://tenant.example/authorize'), /Unexpected Auth0 extension callback/)
globalThis.chrome = undefined
globalThis.window = { location: { protocol: 'moz-extension:' } }
nextCallback = 'https://704ca187eca8e2f38b2f77f9e55aaa295e52d542.extensions.allizom.org/callback?code=example&state=transaction'
globalThis.browser = { identity: {
  getRedirectURL: path => `https://704ca187eca8e2f38b2f77f9e55aaa295e52d542.extensions.allizom.org/${path || ''}`,
  launchWebAuthFlow: async () => nextCallback,
} }
assert.equal(isExtensionRuntime(), true)
assert.equal(extensionAuthRedirectUri(), 'https://704ca187eca8e2f38b2f77f9e55aaa295e52d542.extensions.allizom.org/callback')
assert.equal(await openExtensionAuthUrl('https://tenant.example/authorize'), nextCallback)
nextCallback = 'https://attacker.example/callback?code=example&state=transaction'
await assert.rejects(openExtensionAuthUrl('https://tenant.example/authorize'), /Unexpected Auth0 extension callback/)
globalThis.browser = undefined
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
console.log('Native, Chrome and Firefox Auth0 callback boundary checks passed.')

// Run the native lifecycle/SDK regressions from the existing npm test entrypoint.
await import('./test-auth-native.mjs')
await import('./test-auth-plan-entry.mjs')
