import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const tenant = 'dev-xojmajo443e15z7n.us.auth0.com'
const walletClientId = 'wUmHt00awnKbC9Z3DXED0Ws6TYTVBNoh'
const origins = ['https://pdaowallet.com', 'https://www.pdaowallet.com']
const additions = {
  callbacks: origins.map(origin => `${origin}/auth/callback`),
  web_origins: origins,
  allowed_logout_urls: origins.map(origin => `${origin}/`),
}
const fields = ['client_id', 'app_type', ...Object.keys(additions)].join(',')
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
  return response.json()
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
const patch = {}
for (const [field, wanted] of Object.entries(additions)) {
  const existing = current[field] ?? []
  assert.ok(Array.isArray(existing) && existing.every(value => typeof value === 'string'))
  const missing = wanted.filter(value => !existing.includes(value))
  if (missing.length) patch[field] = [...existing, ...missing]
}
if (Object.keys(patch).length) {
  assert.deepEqual(await read(), current, 'Wallet application changed during review')
  await request(target, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }, 'Update Wallet origins')
}
const final = await read()
for (const [field, wanted] of Object.entries(additions)) {
  assert.deepEqual(new Set(final[field]), new Set([...(current[field] ?? []), ...wanted]))
}
console.log('Verified Wallet callbacks, web origins and logout URLs for the apex and www.')
