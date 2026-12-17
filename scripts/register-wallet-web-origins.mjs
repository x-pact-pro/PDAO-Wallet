import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { reconcileWalletConnectionClients, reconcileWalletOrigins } from './auth0-wallet-origin-reconcile.mjs'

const tenant = 'dev-xojmajo443e15z7n.us.auth0.com'
const walletClientId = 'wUmHt00awnKbC9Z3DXED0Ws6TYTVBNoh'
const nativeClientId = 'njohdXm9hwDoX6xh6HYtKS6eisF5plR5'
const nativeCallback = 'com.pdaowallet://auth.pdaowallet.com/capacitor/com.pdaowallet/callback'
const obsoleteNativeCallback = `org.privatedao.wallet://${tenant}/capacitor/org.privatedao.wallet/callback`
const chromeExtensionIds = [
  'abaojepdpaahppmjjiaclbpldkccpide',
  'ckjgdmmkajjebofnmjmpfjlibkhpfdgh',
]
const chromeExtensionOrigins = chromeExtensionIds.map(id => `chrome-extension://${id}`)
const chromeIdentityCallbacks = chromeExtensionIds.map(id => `https://${id}.chromiumapp.org/callback`)
const chromeLogoutUrls = chromeExtensionIds.map(id => `https://${id}.chromiumapp.org/`)
const origins = [
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
]
const firefoxManifest = JSON.parse(await readFile(new URL('../platforms/firefox/manifest.json', import.meta.url), 'utf8'))
const firefoxId = firefoxManifest.browser_specific_settings.gecko.id
const firefoxRedirectId = createHash('sha1').update(firefoxId).digest('hex')
const firefoxRedirect = `https://${firefoxRedirectId}.extensions.allizom.org`
const walletLoginConnections = [
  { id: 'con_kJPHKMKfFIMl8vH2', name: 'Google', enabled: true },
  { id: 'con_CVlZCC4ScZmpAmwB', name: 'Twitter', enabled: false },
  { id: 'con_b7JlmesZe6qSXoKL', name: 'username/password', enabled: false },
]
const walletClientIds = [walletClientId, nativeClientId]
const additions = {
  callbacks: [...origins.map(origin => `${origin}/auth/callback`), `${firefoxRedirect}/callback`, ...chromeIdentityCallbacks],
  web_origins: [...origins, ...chromeExtensionOrigins],
  allowed_logout_urls: [...origins.map(origin => `${origin}/`), `${firefoxRedirect}/`, ...chromeLogoutUrls],
}
const retired = {
  callbacks: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com/auth/callback',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com/auth/callback',
    'https://wallet.privatedao.org/auth/callback',
    'https://x-pact-pro.github.io/PDAO-Wallet-Experience/auth/callback',
    'https://b5e8c2353dc9056fa1e75970e29862c4ae66729a.extensions.allizom.org/callback',
  ],
  web_origins: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com',
    'https://wallet.privatedao.org',
    'https://x-pact-pro.github.io',
  ],
  allowed_origins: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com',
    'https://wallet.privatedao.org',
    'https://x-pact-pro.github.io',
  ],
  allowed_logout_urls: [
    'https://main.d1yr54h1b2l04l.amplifyapp.com/',
    'https://main.d2iwf2bo6lci0r.amplifyapp.com/',
    'https://wallet.privatedao.org/',
    'https://x-pact-pro.github.io/PDAO-Wallet-Experience/',
    'https://b5e8c2353dc9056fa1e75970e29862c4ae66729a.extensions.allizom.org/',
  ],
}
const publicRuntimeConfig = await readFile(new URL('../public/pdao-config.js', import.meta.url), 'utf8')
const androidManifest = await readFile(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
assert.match(publicRuntimeConfig, /domain:\s*'auth\.pdaowallet\.com'/,
  'The Wallet browser runtime must authenticate through the branded Auth0 custom domain.')
assert.doesNotMatch(publicRuntimeConfig, /dev-xojmajo443e15z7n\.us\.auth0\.com/,
  'The Auth0 tenant hostname must not be published in browser runtime configuration.')
assert.match(androidManifest, /android:host="auth\.pdaowallet\.com"/,
  'The Android Auth0 callback must use the branded Auth0 custom domain.')
assert.doesNotMatch(androidManifest, /android:host="dev-xojmajo443e15z7n\.us\.auth0\.com"/,
  'The Auth0 tenant hostname must not be registered as an Android login callback.')
const fields = ['client_id', 'app_type', ...new Set([...Object.keys(additions), ...Object.keys(retired)])].join(',')
const management = `https://${tenant}/api/v2`
const target = `${management}/clients/${walletClientId}`
const config = JSON.parse(await readFile(new URL('../auth0/config.json', import.meta.url), 'utf8'))
assert.equal(config.AUTH0_DOMAIN, tenant)
assert.ok(process.env.AUTH0_CLIENT_SECRET, 'The deployment credential is required')

async function request(url, options, operation) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`${operation} returned HTTP ${response.status}`)
  const body = await response.text()
  return body ? JSON.parse(body) : {}
}

const auth = await request(`https://${tenant}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    grant_type: 'client_credentials',
    client_id: config.AUTH0_CLIENT_ID,
    client_secret: process.env.AUTH0_CLIENT_SECRET,
    audience: `${management}/`,
  }),
}, 'Management authorization')
assert.ok(typeof auth.access_token === 'string' && auth.access_token.length > 0)
const headers = { authorization: `Bearer ${auth.access_token}` }
const read = () => request(`${target}?fields=${fields}&include_fields=true`, { headers }, 'Read Wallet application')
const current = await read()
assert.equal(current.client_id, walletClientId)
assert.equal(current.app_type, 'spa')
const { patch, expected } = reconcileWalletOrigins(current, additions, retired)
if (Object.keys(patch).length) {
  assert.deepEqual(await read(), current, 'Wallet application changed during review')
  await request(target, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }, 'Update Wallet origins')
}
const final = await read()
for (const [field, wanted] of Object.entries(expected)) {
  assert.deepEqual(new Set(final[field]), new Set(wanted), `Unexpected Auth0 Wallet ${field}`)
  for (const obsolete of retired[field] ?? []) {
    assert.ok(!final[field].includes(obsolete), `Retired Auth0 Wallet origin remained in ${field}`)
  }
}

const nativeTarget = `${management}/clients/${nativeClientId}`
const nativeFields = 'client_id,app_type,callbacks,allowed_logout_urls'
const readNative = () => request(
  `${nativeTarget}?fields=${nativeFields}&include_fields=true`,
  { headers },
  'Read Wallet Android application',
)
const nativeCurrent = await readNative()
assert.equal(nativeCurrent.client_id, nativeClientId)
assert.equal(nativeCurrent.app_type, 'native')
const nativeAdditions = {
  callbacks: [nativeCallback],
  allowed_logout_urls: [nativeCallback],
}
const nativeObsoleteValues = {
  callbacks: [obsoleteNativeCallback],
  allowed_logout_urls: [obsoleteNativeCallback],
}
const nativePatch = {}
for (const [field, wanted] of Object.entries(nativeAdditions)) {
  const existing = nativeCurrent[field] ?? []
  assert.ok(Array.isArray(existing) && existing.every(value => typeof value === 'string'))
  const obsolete = new Set(nativeObsoleteValues[field])
  const retained = existing.filter(value => !obsolete.has(value))
  const missing = wanted.filter(value => !retained.includes(value))
  if (missing.length || retained.length !== existing.length) {
    nativePatch[field] = [...retained, ...missing]
  }
}
if (Object.keys(nativePatch).length) {
  assert.deepEqual(await readNative(), nativeCurrent, 'Wallet Android application changed during review')
  await request(nativeTarget, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(nativePatch),
  }, 'Add the Auth0 custom-domain Android callback')
}
const nativeFinal = await readNative()
for (const [field, wanted] of Object.entries(nativeAdditions)) {
  const obsolete = new Set(nativeObsoleteValues[field])
  const expected = [...(nativeCurrent[field] ?? []).filter(value => !obsolete.has(value)), ...wanted]
  assert.deepEqual(new Set(nativeFinal[field]), new Set(expected))
}

for (const connection of walletLoginConnections) {
  const connectionPath = `${management}/connections/${connection.id}/clients`
  const readClients = () => request(connectionPath, { headers }, `Read ${connection.name} connection clients`)
  const before = await readClients()
  assert.ok(Array.isArray(before.clients), `${connection.name} connection returned no client list`)
  const { patch } = reconcileWalletConnectionClients(before.clients, walletClientIds, connection.enabled)

  if (patch.length) {
    const reviewed = await readClients()
    assert.deepEqual(
      reviewed.clients,
      before.clients,
      `${connection.name} connection clients changed during review`,
    )
    await request(connectionPath, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }, `Set ${connection.name} for Wallet web and Android`)
  }

  const after = await readClients()
  const { expected } = reconcileWalletConnectionClients(after.clients, walletClientIds, connection.enabled)
  assert.deepEqual(expected, Object.fromEntries(walletClientIds.map(clientId => [clientId, connection.enabled])))
  for (const clientId of walletClientIds) {
    const client = after.clients.find(item => item.client_id === clientId)
    const enabled = Boolean(client) && client.status !== false
    assert.equal(enabled, connection.enabled, `${connection.name} has an unexpected Wallet client state`)
  }
}

console.log('Reconciled Wallet web origins, removed verified retired hosts, verified Android callbacks, and restricted Wallet sign-in to Google.')
