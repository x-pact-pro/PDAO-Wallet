import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const mode = process.argv[2]
assert.ok(mode === undefined || mode === '--dist', 'Usage: node scripts/test-agent-login-discovery.mjs [--dist]')

const root = dirname(fileURLToPath(import.meta.url))
const directory = resolve(root, mode === '--dist' ? '../dist/.well-known' : '../public/.well-known')
const amplifyConfig = await readFile(resolve(root, '../amplify.yml'), 'utf8')
const hostingHeaders = await readFile(resolve(root, '../customHttp.yml'), 'utf8')
const expected = new Map([
  ['poppy.json', {
    protocol_version: '1.0',
    supported_versions: { '0.3': 'https://pdaowallet.com/.well-known/poppy-0.3.json' },
    organization: { name: 'PDAO Wallet', domain: 'pdaowallet.com' },
    web: {},
  }],
  ['poppy-0.3.json', {
    protocol_version: '0.3',
    organization: { name: 'PDAO Wallet', domain: 'pdaowallet.com' },
    web: {},
  }],
  ['oauth-protected-resource', {
    resource: 'https://pdaowallet.com',
    authorization_servers: ['https://api.descope.com/v1/apps/P3LeEm9CWaHUiGrt0hNS1Xglk2Mt'],
  }],
])

for (const [name, value] of expected) {
  const contents = await readFile(resolve(directory, name), 'utf8')
  assert.deepEqual(JSON.parse(contents), value, `${name} must match the Descope Agent Login discovery document`)
  assert.doesNotMatch(contents, /client_secret|client_credentials|access_token|private_key/i, `${name} must not contain credentials`)
}

for (const name of expected.keys()) {
  assert.ok(amplifyConfig.includes(`- '.well-known/${name}'`), `Amplify must retain .well-known/${name} in the deployment artifact`)
}
assert.ok(hostingHeaders.includes("pattern: '/.well-known/oauth-protected-resource'"), 'Amplify must serve OAuth resource metadata at its required path')
assert.ok(hostingHeaders.includes("value: 'application/json; charset=utf-8'"), 'OAuth resource metadata must have an application/json content type')

console.log(`Descope Agent Login discovery ${mode === '--dist' ? 'build ' : ''}checks passed`)
