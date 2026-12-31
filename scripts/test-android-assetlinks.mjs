import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { ANDROID_PACKAGE, DAL_RELATION, emitAndroidAssetLinks } from './android-assetlinks.mjs'

// Synthetic test bytes only; never copied to public/ or the application's dist.
const FIRST = '0123456789abcdef'.repeat(4)
const SECOND = 'fedcba9876543210'.repeat(4)
const colon = value => value.toUpperCase().match(/../g).join(':')
const config = (fingerprints = FIRST, source = 'release-apk') => ({
  PDAO_ANDROID_RELEASE_CERT_SOURCE: source, PDAO_ANDROID_RELEASE_CERT_SHA256: fingerprints,
})
const statement = (certificate, relation = DAL_RELATION) => ({
  relation: [relation], target: {
    namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: [certificate],
  },
})

async function fixture(t, existing) {
  const root = await mkdtemp(join(tmpdir(), 'pdao-dal-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const distDir = join(root, 'dist')
  await mkdir(join(distDir, '.well-known'), { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<html>Fixture build</html>')
  const output = join(distDir, '.well-known/assetlinks.json')
  if (existing !== undefined) await writeFile(output, existing)
  return { root, distDir, output }
}

test('unset release configuration preserves existing output bytes, including unrelated manifests', async t => {
  const { distDir, output } = await fixture(t, 'owner-controlled existing file\n')
  await writeFile(join(distDir, 'manifest.json'), '{"name":"Existing web app"}\n')
  assert.deepEqual(await emitAndroidAssetLinks({ distDir, env: {} }), { status: 'not-configured' })
  assert.equal(await readFile(output, 'utf8'), 'owner-controlled existing file\n')
  assert.equal(await readFile(join(distDir, 'manifest.json'), 'utf8'), '{"name":"Existing web app"}\n')
})

test('incomplete, debug, upload-key and placeholder metadata fail before writing', async t => {
  const { distDir, output } = await fixture(t, '[]\n')
  for (const env of [
    { PDAO_ANDROID_RELEASE_CERT_SOURCE: 'release-apk' },
    { PDAO_ANDROID_RELEASE_CERT_SHA256: FIRST },
    config(FIRST, 'debug'), config(FIRST, 'upload-key'),
    config('REPLACE_WITH_RELEASE_CERTIFICATE'), config(`${FIRST},`), config('ab'.repeat(31)), config('00'.repeat(32)),
  ]) {
    await assert.rejects(emitAndroidAssetLinks({ distDir, env }), /Set both|certificate fingerprints|placeholder/)
    assert.equal(await readFile(output, 'utf8'), '[]\n')
  }
})

test('explicit release APK metadata emits only the pinned package and required relation', async t => {
  const { distDir, output } = await fixture(t)
  assert.equal((await emitAndroidAssetLinks({ distDir, env: config() })).status, 'emitted-unverified')
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), [statement(colon(FIRST))])
})

test('Play App Signing rotation accepts multiple distinct certificates and canonicalizes new metadata', async t => {
  const { distDir, output } = await fixture(t)
  await emitAndroidAssetLinks({ distDir, env: config(`${FIRST},${colon(SECOND).toLowerCase()},${FIRST}`, 'play-app-signing') })
  const entries = JSON.parse(await readFile(output, 'utf8'))
  assert.deepEqual(entries[0].target.sha256_cert_fingerprints, [colon(FIRST), colon(SECOND)])
})

test('append preserves every preexisting relation, certificate, extension and original text', async t => {
  const previous = [
    { ...statement(colon(FIRST).toLowerCase()), relation: [DAL_RELATION, 'delegate_permission/common.get_login_creds'],
      relation_extensions: { custom: { retained: true } } },
    { include: 'https://example.invalid/other-statements.json' },
    { target: { namespace: 'web', site: 'https://example.invalid' }, relation: ['custom/relation'] },
  ]
  const original = `[\n${previous.map(value => JSON.stringify(value)).join(',\n')}\n]  \n`
  const { distDir, output } = await fixture(t, original)
  await emitAndroidAssetLinks({ distDir, env: config(`${FIRST},${SECOND}`) })
  const emitted = await readFile(output, 'utf8')
  assert.ok(emitted.startsWith(original.slice(0, original.lastIndexOf(']'))))
  assert.ok(emitted.endsWith(']  \n'))
  const entries = JSON.parse(emitted)
  assert.deepEqual(entries.slice(0, previous.length), previous)
  assert.deepEqual(entries.at(-1), statement(colon(SECOND)))
  assert.equal((await emitAndroidAssetLinks({ distDir, env: config(`${FIRST},${SECOND}`) })).status, 'unchanged')
  assert.equal(await readFile(output, 'utf8'), emitted)
})

test('an unrelated relation or different package never substitutes for the required association', async t => {
  const otherApp = statement(colon(FIRST))
  otherApp.target.package_name = 'org.example.other'
  const { distDir, output } = await fixture(t)
  for (const prior of [statement(colon(FIRST), 'delegate_permission/common.get_login_creds'), otherApp]) {
    await writeFile(output, JSON.stringify([prior]))
    await emitAndroidAssetLinks({ distDir, env: config() })
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), [prior, statement(colon(FIRST))])
  }
})

test('invalid existing statement files fail without overwriting their contents', async t => {
  const { distDir, output } = await fixture(t)
  for (const original of ['{broken', '{}', '[null]', '[["unexpected"]]']) {
    await writeFile(output, original)
    await assert.rejects(emitAndroidAssetLinks({ distDir, env: config() }), /Existing assetlinks.json/)
    assert.equal(await readFile(output, 'utf8'), original)
  }
})

test('a configured run requires an actual web output and preserves an existing release inventory', async t => {
  const { root, distDir, output } = await fixture(t, '[]')
  await assert.rejects(emitAndroidAssetLinks({ distDir: join(root, 'missing'), env: config() }), /Build the web output/)
  await writeFile(join(distDir, 'release-manifest.json'), '{"already":"inventoried"}')
  await assert.rejects(emitAndroidAssetLinks({ distDir, env: config() }), /before release-manifest/)
  assert.equal(await readFile(output, 'utf8'), '[]')
  assert.equal(await readFile(join(distDir, 'release-manifest.json'), 'utf8'), '{"already":"inventoried"}')
})

test('configured emission refuses symlinked files and directories rather than replacing them', async t => {
  const { root, distDir, output } = await fixture(t)
  const outside = join(root, 'outside.json')
  await writeFile(outside, '[]')
  await symlink(outside, output)
  await assert.rejects(emitAndroidAssetLinks({ distDir, env: config() }), /regular file/)
  assert.equal(await readFile(outside, 'utf8'), '[]')
  await rm(join(distDir, '.well-known'), { recursive: true })
  await symlink(root, join(distDir, '.well-known'))
  await assert.rejects(emitAndroidAssetLinks({ distDir, env: config() }), /regular directory/)
})

test('real Vite fixture outputs: clean default and configured CLI merge, without touching source artifacts', async t => {
  const { root, distDir } = await fixture(t)
  const publicDir = join(root, 'public')
  await mkdir(publicDir)
  await writeFile(join(root, 'index.html'), '<html><body>Public fixture</body></html>')
  await writeFile(join(publicDir, 'manifest.json'), '{"name":"Preserved PWA"}\n')
  const emitScript = fileURLToPath(new URL('./android-assetlinks.mjs', import.meta.url))
  // Deliberately exclude ambient signing metadata: test fixtures never inherit it.
  const cleanEnv = { PATH: process.env.PATH }
  await build({ root, configFile: false, logLevel: 'silent', build: { outDir: distDir, emptyOutDir: true } })
  const plain = spawnSync(process.execPath, [emitScript, '--dist-dir', distDir], { env: cleanEnv, encoding: 'utf8' })
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /not-configured/)
  assert.ok(!(await readdir(distDir)).includes('.well-known'))
  const existing = JSON.stringify([statement(colon(SECOND), 'delegate_permission/common.get_login_creds')])
  await mkdir(join(publicDir, '.well-known'))
  await writeFile(join(publicDir, '.well-known/assetlinks.json'), existing)
  await build({ root, configFile: false, logLevel: 'silent', build: { outDir: distDir, emptyOutDir: true } })
  const configured = spawnSync(process.execPath, [emitScript, '--dist-dir', distDir], {
    env: { ...cleanEnv, ...config() }, encoding: 'utf8',
  })
  assert.equal(configured.status, 0, configured.stderr)
  assert.match(configured.stdout, /emitted-unverified/)
  assert.deepEqual(JSON.parse(await readFile(join(distDir, '.well-known/assetlinks.json'), 'utf8')),
    [JSON.parse(existing)[0], statement(colon(FIRST))])
  assert.equal(await readFile(join(publicDir, '.well-known/assetlinks.json'), 'utf8'), existing)
  assert.equal(await readFile(join(distDir, 'manifest.json'), 'utf8'), '{"name":"Preserved PWA"}\n')
})

test('Amplify invokes the emitter after the web-only build and explicitly includes the hidden artifact', async () => {
  const source = await readFile(new URL('../amplify.yml', import.meta.url), 'utf8')
  const android = await readFile(new URL('../android/app/build.gradle', import.meta.url), 'utf8')
  assert.match(android, new RegExp(`applicationId\\s+["']${ANDROID_PACKAGE.replaceAll('.', '\\.')}\\$\\{qaApplicationIdSuffix\\}["']`))
  assert.match(android, /qaApplicationIdSuffix\s*=\s*qaInstallSetting\s*==\s*['"]true['"]\s*\?\s*['"]\.qa['"]\s*:\s*['"]['"]/)
  assert.match(source, /- npm run build:web\s+- node scripts\/android-assetlinks\.mjs/)
  assert.match(source, /baseDirectory: dist/)
  assert.match(source, /- '\.well-known\/assetlinks\.json'/)
})
