import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'vite'
import { emitVoiceReleaseConfig, voiceReleaseConfigPlugin } from './voice-release-config.ts'

const canonical = 'https://voice.privatedao.org'
const original = 'window.PDAO_CONFIG = Object.freeze({ auth0: Object.freeze({ clientId: "public-fixture" }), voice: Object.freeze({ origin: "", retained: true }) });\n'
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pdao-voice-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'public'))
  await writeFile(join(root, 'public/pdao-config.js'), original)
  await writeFile(join(root, 'index.html'), '<!doctype html><script src="/pdao-config.js"></script><p>Hosted voice build fixture</p>')
  return root
}

test('default web output remains unchanged', async t => {
  const root = await fixture(t)
  await build({ root, configFile: false, logLevel: 'silent', plugins: [voiceReleaseConfigPlugin(undefined)] })
  assert.equal(await readFile(join(root, 'dist/pdao-config.js'), 'utf8'), original)
})

test('explicit canonical origin activates both root and relative Chrome-style output without editing source', async t => {
  const root = await fixture(t)
  for (const base of ['/', './']) {
    await build({ root, base, configFile: false, logLevel: 'silent', plugins: [voiceReleaseConfigPlugin(canonical)] })
    const emitted = await readFile(join(root, 'dist/pdao-config.js'), 'utf8')
    assert.ok(emitted.startsWith(original))
    const sandbox = { window: {} }
    runInNewContext(emitted, sandbox)
    assert.equal(sandbox.window.PDAO_CONFIG.voice.origin, canonical)
    assert.equal(sandbox.window.PDAO_CONFIG.voice.retained, true)
    assert.equal(sandbox.window.PDAO_CONFIG.auth0.clientId, 'public-fixture')
    assert.ok(Object.isFrozen(sandbox.window.PDAO_CONFIG.voice))
    assert.equal(await readFile(join(root, 'public/pdao-config.js'), 'utf8'), original)
    assert.equal(await emitVoiceReleaseConfig(join(root, 'dist'), canonical), 'unchanged')
    assert.equal(await readFile(join(root, 'dist/pdao-config.js'), 'utf8'), emitted)
  }
})

test('untrusted release URLs fail before touching preexisting build artifacts', async t => {
  const root = await fixture(t)
  await mkdir(join(root, 'dist'))
  const output = join(root, 'dist/pdao-config.js')
  await writeFile(output, original)
  for (const origin of ['http://voice.privatedao.org', 'https://voice.privatedao.org/', 'https://voice.privatedao.org/path',
    'https://voice.privatedao.org.evil.invalid', 'http://127.0.0.1:8787', 'https://localhost:9443']) {
    await assert.rejects(build({ root, configFile: false, logLevel: 'silent',
      plugins: [voiceReleaseConfigPlugin(origin)] }), /exact canonical HTTPS/)
    assert.equal(await readFile(output, 'utf8'), original)
  }
})

test('configured emitter rejects missing output and symlinks rather than changing another file', async t => {
  const root = await fixture(t)
  assert.equal(await emitVoiceReleaseConfig(join(root, 'missing'), undefined), 'not-configured')
  await assert.rejects(emitVoiceReleaseConfig(join(root, 'missing'), canonical), /ENOENT/)
  await mkdir(join(root, 'dist'))
  await symlink(join(root, 'public/pdao-config.js'), join(root, 'dist/pdao-config.js'))
  await assert.rejects(emitVoiceReleaseConfig(join(root, 'dist'), canonical), /regular emitted/)
  assert.equal(await readFile(join(root, 'public/pdao-config.js'), 'utf8'), original)
})
