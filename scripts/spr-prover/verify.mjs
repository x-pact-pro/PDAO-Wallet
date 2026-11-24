import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = process.argv[2] ? resolve(process.argv[2]) : resolve(root, 'public')
const manifestPath = process.argv[3] ?? resolve(root, 'platforms/chrome/manifest.json')
const lock = JSON.parse(readFileSync(new URL('./assets.lock.json', import.meta.url)))
const hash = (data, encoding = 'hex') => createHash('sha256').update(data).digest(encoding)
for (const entry of Object.values(lock)) {
  const file = readFileSync(resolve(dir, 'spr-prover', entry.file))
  assert.equal(file.length, entry.downloadSize, entry.file)
  assert.equal(hash(file), entry.downloadSha256, entry.file)
  const data = entry.compressed ? gunzipSync(file, { maxOutputLength: entry.size }) : file
  assert.equal(data.length, entry.size, entry.file)
  assert.equal(hash(data), entry.sha256, entry.file)
}
const html = readFileSync(resolve(dir, 'spr-prover', lock.sandbox.file), 'utf8')
const hostedBootstrap = resolve(dir, 'spr-prover', 'sandbox.bin')
if (existsSync(hostedBootstrap)) assert.equal(hash(readFileSync(hostedBootstrap)), lock.sandbox.downloadSha256, 'sandbox.bin')
const bridge = html.match(/<script>([\s\S]*?)<\/script>/)[1]
const csp = `default-src 'none'; connect-src 'none'; script-src 'sha256-${hash(bridge, 'base64')}' 'wasm-unsafe-eval'; worker-src blob:; child-src 'none'; base-uri 'none'; form-action 'none'`
assert.ok(html.includes(`content="${csp}"`))
for (const name of ['worker', 'wasm', 'key']) assert.ok(bridge.includes(`'${lock[name].sha256}'`))
const manifest = JSON.parse(readFileSync(manifestPath))
assert.deepEqual(manifest.sandbox.pages, ['spr-prover/sandbox.html'])
assert.equal(manifest.content_security_policy.sandbox, `sandbox allow-scripts; ${csp}`)
console.log('SPR packaged bytes, sandbox policy and manifest match their pins.')
