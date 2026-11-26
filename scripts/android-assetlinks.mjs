import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ANDROID_PACKAGE = 'org.privatedao.wallet'
export const DAL_RELATION = 'delegate_permission/common.handle_all_urls'
const DEFAULT_DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const SOURCE_ENV = 'PDAO_ANDROID_RELEASE_CERT_SOURCE'
const CERT_ENV = 'PDAO_ANDROID_RELEASE_CERT_SHA256'
const COLON_SHA256 = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i

function releaseCertificates(env) {
  const source = env[SOURCE_ENV]?.trim()
  const input = env[CERT_ENV]?.trim()
  if (!source && !input) return undefined
  if (!['release-apk', 'play-app-signing'].includes(source) || !input) {
    throw new Error(`Set both ${CERT_ENV} and ${SOURCE_ENV}=release-apk|play-app-signing; debug/upload-key metadata is not accepted`)
  }
  const certificates = input.split(',').map(value => {
    const fingerprint = value.trim()
    if (!COLON_SHA256.test(fingerprint) && !/^[0-9a-f]{64}$/i.test(fingerprint)) {
      throw new Error(`${CERT_ENV} must contain comma-separated SHA-256 certificate fingerprints, not placeholders or signing material`)
    }
    const hex = fingerprint.replaceAll(':', '').toUpperCase()
    if (/^([0-9A-F]{2})\1{31}$/.test(hex)) throw new Error(`${CERT_ENV} cannot contain a repeated-byte placeholder`)
    return hex.match(/../g).join(':')
  })
  return { source, certificates: [...new Set(certificates)] }
}

async function optionalStat(path) {
  try { return await lstat(path) } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function existingStatements(path) {
  const stat = await optionalStat(path)
  if (!stat) return { text: undefined, entries: [] }
  if (!stat.isFile()) throw new Error('Existing assetlinks.json must be a regular file; nothing was replaced')
  const text = await readFile(path, 'utf8')
  let entries
  try { entries = JSON.parse(text) } catch {
    throw new Error('Existing assetlinks.json is invalid JSON; nothing was replaced')
  }
  if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
    throw new Error('Existing assetlinks.json must be an array of statements; nothing was replaced')
  }
  return { text, entries }
}

// Public certificate metadata is supplied explicitly by the release owner.
// This emitter never discovers a keystore, debug signer, APK or credential.
export async function emitAndroidAssetLinks({ distDir = DEFAULT_DIST, env = process.env } = {}) {
  const configuration = releaseCertificates(env)
  if (!configuration) return { status: 'not-configured' }
  const dist = resolve(distDir)
  if (!(await optionalStat(dist))?.isDirectory() || !(await optionalStat(join(dist, 'index.html')))?.isFile()) {
    throw new Error('Build the web output before emitting Android Asset Links')
  }
  const directory = join(dist, '.well-known')
  const directoryStat = await optionalStat(directory)
  if (directoryStat && !directoryStat.isDirectory()) {
    throw new Error('Existing .well-known must be a regular directory; nothing was replaced')
  }
  const output = join(directory, 'assetlinks.json')
  const { text, entries } = await existingStatements(output)
  const covered = new Set(entries.flatMap(entry =>
    Array.isArray(entry.relation) && entry.relation.includes(DAL_RELATION) &&
    entry.target?.namespace === 'android_app' && entry.target.package_name === ANDROID_PACKAGE &&
    Array.isArray(entry.target.sha256_cert_fingerprints)
      ? entry.target.sha256_cert_fingerprints.filter(value => typeof value === 'string' && COLON_SHA256.test(value))
        .map(value => value.toUpperCase())
      : []))
  const missing = configuration.certificates.filter(value => !covered.has(value))
  if (!missing.length) return { status: 'unchanged', output, source: configuration.source }
  if (await optionalStat(join(dist, 'release-manifest.json'))) {
    throw new Error('Emit Asset Links before release-manifest generation; existing packaged output was not changed')
  }
  const statement = {
    relation: [DAL_RELATION],
    target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: missing },
  }
  // Append a separate statement: never widen or rewrite an existing statement's
  // relations, certificate list, extensions, include directive or formatting.
  const close = text?.lastIndexOf(']')
  const content = text === undefined ? `${JSON.stringify([statement], null, 2)}\n`
    : `${text.slice(0, close)}${entries.length ? ',' : ''}\n${JSON.stringify(statement, null, 2)}\n${text.slice(close)}`
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.assetlinks-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o644 })
    await rename(temporary, output)
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  return { status: 'emitted-unverified', output, source: configuration.source, addedCertificates: missing.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    if (args.length && (args.length !== 2 || args[0] !== '--dist-dir' || !args[1])) {
      throw new Error('Usage: node scripts/android-assetlinks.mjs [--dist-dir built-directory]')
    }
    const result = await emitAndroidAssetLinks({ distDir: args[1] })
    console.log(`Android Asset Links: ${result.status}. ${result.status === 'not-configured'
      ? 'No explicit release certificate metadata; build output left untouched.'
      : 'Local artifact only; signer provenance and hosted wallet verification require separate evidence.'}`)
  } catch (error) {
    console.error(`Android Asset Links: ${error.message}`)
    process.exitCode = 1
  }
}
