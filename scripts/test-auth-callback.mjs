import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { runInNewContext } from 'node:vm'
import { isNativeAuthCallback, webAuthRedirectUri } from '../src/lib/authCallback.ts'
import {
  chromeAuthRedirectUri, extensionAuthRedirectUri, isChromeExtensionRuntime, isExtensionRuntime, isFirefoxAndroidExtensionRuntime,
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
assert.deepEqual(firefoxManifest.content_scripts, [{
  matches: ['https://pdaowallet.com/auth/callback*', 'https://pdaowallet.com/coinbase-import*'],
  js: ['auth-callback.js'], run_at: 'document_start',
}])
assert.ok(firefoxManifest.host_permissions.includes('https://pdaowallet.com/*'))
assert.ok(!firefoxManifest.host_permissions.some(origin => /api\.(?:exchange\.coinbase|kraken)\.com/.test(origin)),
  'Firefox must not request unused direct Coinbase or Kraken API access')
assert.match(firefoxRegistration, /'https:\/\/pdaowallet\.com'/)
const retiredRegistration = firefoxRegistration.split('const retired = {')[1] ?? ''
const activeRegistration = firefoxRegistration.split('const retired = {')[0] ?? ''
assert.match(retiredRegistration, /https:\/\/main\.d1yr54h1b2l04l\.amplifyapp\.com/)
assert.match(retiredRegistration, /https:\/\/main\.d2iwf2bo6lci0r\.amplifyapp\.com/)
assert.doesNotMatch(activeRegistration, /amplifyapp\.com/)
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

let firefoxBackgroundListener
const forwardedFirefoxCallbacks = []
const firefoxBackground = fs.readFileSync(new URL('../platforms/firefox/open-wallet.js', import.meta.url), 'utf8')
runInNewContext(firefoxBackground, { URL, Set, Number, browser: {
  action: { onClicked: { addListener: () => {} } },
  tabs: { create: async () => ({ id: 1 }), onRemoved: { addListener: () => {} } },
  runtime: {
    id: 'firefox-extension-id',
    getURL: path => `moz-extension://firefox-extension-id/${path}`,
    onMessage: { addListener: listener => { firefoxBackgroundListener = listener } },
    sendMessage: async message => { forwardedFirefoxCallbacks.push(message) },
  },
} })
const androidCallbackUrl = 'https://pdaowallet.com/auth/callback?code=single-use&state=state-value'
const internalFirefoxSender = { id: 'firefox-extension-id', frameId: 0, url: 'moz-extension://firefox-extension-id/index.html' }
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({
  type: 'PDAO_FIREFOX_AUTH_EXPECT', tabId: 17, path: '/auth/callback', expected: 'state-value',
}, internalFirefoxSender))), { registered: true })
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({ type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl: androidCallbackUrl }, {
  frameId: 0, tab: { id: 17 }, url: androidCallbackUrl,
}))), { handled: true })
assert.deepEqual(JSON.parse(JSON.stringify(forwardedFirefoxCallbacks)), [{
  type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: androidCallbackUrl, tabId: 17,
}])
for (const [callbackUrl, sender] of [
  [androidCallbackUrl, { frameId: 1, tab: { id: 17 }, url: androidCallbackUrl }],
  [androidCallbackUrl, { frameId: 0, tab: { id: 17 }, url: 'https://evil.example/auth/callback' }],
  ['https://pdaowallet.com/auth/callback?code=a&code=b&state=s', { frameId: 0, tab: { id: 17 }, url: 'https://pdaowallet.com/auth/callback' }],
  ['https://pdaowallet.com/auth/callback?code=a&error=access_denied&state=s', { frameId: 0, tab: { id: 17 }, url: 'https://pdaowallet.com/auth/callback' }],
  ['https://pdaowallet.com/coinbase-import?pdao_cex_attempt=not-a-uuid&pdao_cex_proof=bad', { frameId: 0, tab: { id: 17 }, url: 'https://pdaowallet.com/coinbase-import' }],
]) {
  const result = await firefoxBackgroundListener({ type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl }, sender)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { handled: false })
}
assert.equal(forwardedFirefoxCallbacks.length, 1, 'Reject forged, duplicated, subframe, and malformed returns')
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({
  type: 'PDAO_FIREFOX_AUTH_EXPECT', tabId: 19, path: '/auth/callback', expected: 'right-state',
}, internalFirefoxSender))), { registered: true })
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({
  type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl: 'https://pdaowallet.com/auth/callback?code=code&state=wrong-state',
}, { frameId: 0, tab: { id: 19 }, url: 'https://pdaowallet.com/auth/callback' }))), { handled: false })
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({
  type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl: 'https://pdaowallet.com/auth/callback?code=code&state=right-state',
}, { frameId: 0, tab: { id: 19 }, url: 'https://pdaowallet.com/auth/callback' }))), { handled: true })
const androidCoinbaseUrl = 'https://pdaowallet.com/coinbase-import?pdao_cex_attempt=123e4567-e89b-42d3-a456-426614174000&pdao_cex_proof=' + 'A'.repeat(43)
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({
  type: 'PDAO_FIREFOX_AUTH_EXPECT', tabId: 18, path: '/coinbase-import', expected: '123e4567-e89b-42d3-a456-426614174000',
}, internalFirefoxSender))), { registered: true })
assert.deepEqual(JSON.parse(JSON.stringify(await firefoxBackgroundListener({ type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl: androidCoinbaseUrl }, {
  frameId: 0, tab: { id: 18 }, url: 'https://pdaowallet.com/coinbase-import',
}))), { handled: true })
assert.equal(forwardedFirefoxCallbacks[2].callbackUrl, androidCoinbaseUrl)

let contentScriptStopped = false
let sanitizedHistoryPath
let contentMessage
const contentChildren = []
const mockElement = () => ({ textContent: '', replaceChildren: (...children) => contentChildren.push(...children) })
const contentDocument = {
  body: { replaceChildren: (...children) => contentChildren.push(...children) },
  createElement: mockElement,
  documentElement: { appendChild: element => element },
}
runInNewContext(fs.readFileSync(new URL('../platforms/firefox/auth-callback.js', import.meta.url), 'utf8'), {
  window: { location: { href: androidCallbackUrl, pathname: '/auth/callback' }, stop: () => { contentScriptStopped = true } },
  history: { replaceState: (_state, _title, path) => { sanitizedHistoryPath = path } },
  browser: { runtime: { sendMessage: async message => { contentMessage = message; return { handled: true } } } },
  document: contentDocument,
})
await new Promise(resolve => setImmediate(resolve))
assert.equal(contentScriptStopped, true)
assert.equal(sanitizedHistoryPath, '/auth/callback')
assert.equal(contentMessage.callbackUrl, androidCallbackUrl, 'Forward the original callback after removing its query from tab history')
assert.equal(contentChildren[0].textContent, 'Return to PDAO Wallet')

let ordinaryPageStopped = false
runInNewContext(fs.readFileSync(new URL('../platforms/firefox/auth-callback.js', import.meta.url), 'utf8'), {
  window: { location: { href: androidCallbackUrl, pathname: '/auth/callback' }, stop: () => { ordinaryPageStopped = true } },
  history: { replaceState: () => { throw new Error('unregistered callback must not rewrite the page URL') } },
  browser: { runtime: { sendMessage: async () => ({ handled: false }) } },
  document: contentDocument,
})
await new Promise(resolve => setImmediate(resolve))
assert.equal(ordinaryPageStopped, false, 'A shared website callback without a registered extension transaction stays a normal website page')

const originAdditions = {
  callbacks: ['https://pdaowallet.com/auth/callback', 'https://firefox-extension.example/callback', 'https://chrome-extension.example/callback'],
  web_origins: ['https://pdaowallet.com', 'chrome-extension://published-id'],
  allowed_logout_urls: ['https://pdaowallet.com/', 'https://chrome-extension.example/'],
}
const retiredOrigins = {
  callbacks: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com/auth/callback',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com/auth/callback',
    'https://wallet.privatedao.org/auth/callback', 'https://x-pact-pro.github.io/PDAO-Wallet-Experience/auth/callback',
  ],
  web_origins: ['https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://main.d2iwf2bo6lci0r.amplifyapp.com', 'https://wallet.privatedao.org', 'https://x-pact-pro.github.io'],
  allowed_origins: ['https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://main.d2iwf2bo6lci0r.amplifyapp.com', 'https://wallet.privatedao.org', 'https://x-pact-pro.github.io'],
  allowed_logout_urls: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com/', 'https://main.d2iwf2bo6lci0r.amplifyapp.com/',
    'https://wallet.privatedao.org/', 'https://x-pact-pro.github.io/PDAO-Wallet-Experience/',
  ],
}
const existingOrigins = {
  callbacks: [
    'http://localhost:5173/auth/callback',
    'https://main.d1yr54h1b2l04l.amplifyapp.com/auth/callback',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com/auth/callback',
    'https://wallet.privatedao.org/auth/callback',
    'https://x-pact-pro.github.io/PDAO-Wallet-Experience/auth/callback',
  ],
  web_origins: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://main.d2iwf2bo6lci0r.amplifyapp.com',
    'https://x-pact-pro.github.io', 'https://wallet.privatedao.org',
  ],
  allowed_origins: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com', 'https://main.d2iwf2bo6lci0r.amplifyapp.com',
    'https://wallet.privatedao.org', 'https://agent.privatedao.org',
  ],
  allowed_logout_urls: [
    'http://localhost:5173/',
    'https://main.d1yr54h1b2l04l.amplifyapp.com/',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com/',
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

const androidMessageListeners = new Set()
const androidTabRemovalListeners = new Set()
const androidOpenedTabs = []
const androidRemovedTabs = []
const firefoxAndroidId = 'firefox-extension-id'
globalThis.browser = {
  runtime: {
    id: firefoxAndroidId,
    sendMessage: async message => message?.type === 'PDAO_FIREFOX_AUTH_EXPECT' ? { registered: true } : undefined,
    onMessage: {
      addListener: listener => androidMessageListeners.add(listener),
      removeListener: listener => androidMessageListeners.delete(listener),
    },
  },
  tabs: {
    create: async options => {
      const id = androidOpenedTabs.length + 1
      androidOpenedTabs.push({ id, ...options })
      return { id }
    },
    update: async (id, options) => {
      const tab = androidOpenedTabs.find(entry => entry.id === id)
      if (tab) tab.updatedUrl = options.url
    },
    remove: async id => {
      androidRemovedTabs.push(id)
      for (const listener of androidTabRemovalListeners) listener(id)
    },
    onRemoved: {
      addListener: listener => androidTabRemovalListeners.add(listener),
      removeListener: listener => androidTabRemovalListeners.delete(listener),
    },
  },
}
globalThis.window = { location: { protocol: 'moz-extension:' }, PDAO_CONFIG: { auth0: { callbackPath: '/auth/callback' } } }
assert.equal(isFirefoxAndroidExtensionRuntime(), true)
assert.equal(extensionAuthRedirectUri(), 'https://pdaowallet.com/auth/callback')
assert.equal(extensionAuthRedirectUri('coinbase-import'), 'https://pdaowallet.com/coinbase-import')
assert.equal(extensionAuthRedirectUri(''), 'https://pdaowallet.com/')
const androidSignIn = openExtensionAuthUrl('https://tenant.example/authorize?state=transaction')
await new Promise(resolve => setImmediate(resolve))
assert.equal(androidOpenedTabs[0].url, 'about:blank')
assert.equal(androidOpenedTabs[0].updatedUrl, 'https://tenant.example/authorize?state=transaction')
const androidAuthCallback = 'https://pdaowallet.com/auth/callback?code=android-code&state=transaction'
for (const [message, sender] of [
  [{ type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: androidAuthCallback, tabId: 1 }, { id: 'other-extension' }],
  [{ type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: androidAuthCallback, tabId: 2 }, { id: firefoxAndroidId }],
]) for (const listener of androidMessageListeners) listener(message, sender)
for (const listener of androidMessageListeners) listener(
  { type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: androidAuthCallback, tabId: 1 },
  { id: firefoxAndroidId },
)
assert.equal(await androidSignIn, androidAuthCallback)
assert.deepEqual(androidRemovedTabs, [1])

const invalidAndroidSignIn = openExtensionAuthUrl('https://tenant.example/authorize?state=transaction')
await new Promise(resolve => setImmediate(resolve))
for (const listener of androidMessageListeners) listener(
  { type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: 'https://attacker.example/auth/callback?code=bad&state=transaction', tabId: 2 },
  { id: firefoxAndroidId },
)
await assert.rejects(invalidAndroidSignIn, /Unexpected Auth0 extension callback/)

await assert.rejects(openExtensionAuthUrl('https://tenant.example/authorize'), /one-time return state/)

const coinbaseAttempt = '123e4567-e89b-42d3-a456-426614174000'
const androidCoinbase = openExtensionAuthUrl(`https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com/v1/exchange/coinbase/launch?id=${coinbaseAttempt}&ticket=${'A'.repeat(43)}`, 'coinbase-import')
await new Promise(resolve => setImmediate(resolve))
const coinbaseReturn = 'https://pdaowallet.com/coinbase-import?pdao_cex_attempt=123e4567-e89b-42d3-a456-426614174000&pdao_cex_proof=' + 'A'.repeat(43)
for (const listener of androidMessageListeners) listener(
  { type: 'PDAO_FIREFOX_AUTH_RESULT', callbackUrl: coinbaseReturn, tabId: 3 },
  { id: firefoxAndroidId },
)
assert.equal(await androidCoinbase, coinbaseReturn)

const androidLogout = await openExtensionAuthUrl('https://tenant.example/v2/logout?client_id=wallet', '')
assert.equal(androidLogout, 'https://pdaowallet.com/')
assert.equal(androidOpenedTabs[3].url, 'https://tenant.example/v2/logout?client_id=wallet')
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
