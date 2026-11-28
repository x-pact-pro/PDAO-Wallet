import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build, createServer, resolveConfig } from 'vite'
import { localVoiceDevPlugin } from './voice-local-dev.ts'

const original = 'window.PDAO_CONFIG = Object.freeze({ auth0: Object.freeze({ clientId: "public-fixture" }), voice: Object.freeze({ origin: "", retained: true }) });\n'
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pdao-voice-dev-'))
  const servers = []
  t.after(async () => {
    for (const server of servers) await server.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'public'))
  await writeFile(join(root, 'public/pdao-config.js'), original)
  await writeFile(join(root, 'index.html'), '<!doctype html><script src="/pdao-config.js"></script><p>Local voice fixture</p>')
  return { root, servers }
}

test('explicit dev option overlays only the exact localhost response without changing the release file', async t => {
  const { root, servers } = await fixture(t)
  const server = await createServer({ root, configFile: false, logLevel: 'silent', plugins: [localVoiceDevPlugin(true)] })
  servers.push(server)
  await server.listen()
  const address = server.httpServer.address()
  assert.ok(address && typeof address === 'object')
  assert.ok(address.address === '127.0.0.1' || address.address === '::1')
  const requestLocal = (path, method = 'GET', host = `localhost:${address.port}`) => new Promise((resolve, reject) => {
    const req = request({
      hostname: address.address,
      family: address.family === 'IPv6' ? 6 : 4,
      port: address.port,
      path,
      method,
      headers: { Host: host },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    req.end()
  })
  const response = await requestLocal('/pdao-config.js?cache=fixture')
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  const sandbox = { window: {} }
  runInNewContext(response.body, sandbox)
  assert.equal(sandbox.window.PDAO_CONFIG.voice.origin, 'http://127.0.0.1:8787')
  assert.equal(sandbox.window.PDAO_CONFIG.voice.retained, true)
  assert.equal(sandbox.window.PDAO_CONFIG.auth0.clientId, 'public-fixture')
  assert.ok(Object.isFrozen(sandbox.window.PDAO_CONFIG))
  assert.ok(Object.isFrozen(sandbox.window.PDAO_CONFIG.voice))
  assert.equal(await readFile(join(root, 'public/pdao-config.js'), 'utf8'), original)
  assert.equal((await requestLocal('/pdao-config.js', 'HEAD')).status, 200)
  assert.equal((await requestLocal('/pdao-config.js', 'POST')).status, 405)
  assert.equal((await requestLocal('/pdao-config.js', 'GET', `127.0.0.1:${address.port}`)).status, 403)
  await rm(join(root, 'public/pdao-config.js'))
  assert.equal((await requestLocal('/pdao-config.js')).status, 503)
})

test('ordinary unconfigured dev remains unchanged', async t => {
  const { root, servers } = await fixture(t)
  const server = await createServer({ root, configFile: false, logLevel: 'silent',
    plugins: [localVoiceDevPlugin(false)], server: { host: '127.0.0.1', port: 0 } })
  servers.push(server)
  await server.listen()
  const port = server.httpServer.address().port
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/pdao-config.js`)).text(), original)
})

test('opted-in dev rejects a LAN host, changed Auth0 port, permissive port fallback and a non-root base', async t => {
  const { root } = await fixture(t)
  for (const options of [
    { server: { host: '0.0.0.0' } },
    { server: { port: 5174 } },
    { server: { strictPort: false } },
    { base: '/different/' },
    { publicDir: false },
  ]) {
    await assert.rejects(resolveConfig({ root, configFile: false, logLevel: 'silent',
      plugins: [localVoiceDevPlugin(true)], ...options }, 'serve'), /Local voice requires/)
  }
})

test('even an enabled environment leaves production build output unchanged', async t => {
  const { root } = await fixture(t)
  await build({ root, configFile: false, logLevel: 'silent', plugins: [localVoiceDevPlugin(true)] })
  assert.equal(await readFile(join(root, 'dist/pdao-config.js'), 'utf8'), original)
  assert.equal(await readFile(join(root, 'public/pdao-config.js'), 'utf8'), original)
})

test('preview never enables the localhost overlay', () => {
  assert.equal(localVoiceDevPlugin(true).apply({}, { command: 'serve', isPreview: true }), false)
})

test('normal repository config discovery reaches the canonical voice plugins through the JS entry', async () => {
  const previous = process.env.PDAO_VOICE_LOCAL_DEV
  process.env.PDAO_VOICE_LOCAL_DEV = '1'
  try {
    const root = fileURLToPath(new URL('../', import.meta.url))
    const dev = await resolveConfig({ root, logLevel: 'silent' }, 'serve')
    assert.ok(dev.plugins.some(plugin => plugin.name === 'pdao-local-voice'))
    assert.equal(dev.server.host, 'localhost')
    assert.equal(dev.server.port, 5173)
    assert.equal(dev.server.strictPort, true)
    const production = await resolveConfig({ root, logLevel: 'silent' }, 'build')
    assert.ok(production.plugins.some(plugin => plugin.name === 'pdao-hosted-voice-config'))
    assert.ok(!production.plugins.some(plugin => plugin.name === 'pdao-local-voice'))
    assert.equal(production.build.target, 'es2022')
    assert.equal(production.build.sourcemap, false)
  } finally {
    if (previous === undefined) delete process.env.PDAO_VOICE_LOCAL_DEV
    else process.env.PDAO_VOICE_LOCAL_DEV = previous
  }
})
