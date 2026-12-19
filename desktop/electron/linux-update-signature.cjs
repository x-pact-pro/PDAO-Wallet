'use strict'

const { createHash, sign, verify } = require('node:crypto')
const { createReadStream, lstatSync, promises: fs } = require('node:fs')
const path = require('node:path')

const SIGNATURE_SCHEMA = 'pdao-linux-update/v1'
const MAX_UPDATE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_SIGNATURE_BYTES = 8 * 1024
const RELEASE_URL = 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download'
const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
const ARCHITECTURES = new Set(['x64', 'arm64'])

function expectedArtifactName(version, arch, extension = 'AppImage') {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw new Error('Linux update version is invalid.')
  if (!ARCHITECTURES.has(arch)) throw new Error('Linux update architecture is unsupported.')
  if (extension !== 'AppImage' && extension !== 'deb') throw new Error('Linux update package type is unsupported.')
  return `PDAO-Wallet-Linux-${version}-${arch}.${extension}`
}

function artifactVersion(fileName) {
  const match = /^PDAO-Wallet-Linux-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(x64|arm64)\.(AppImage|deb)$/.exec(fileName)
  if (!match || !VERSION_PATTERN.test(match[1])) throw new Error('Linux update artifact name is invalid.')
  return { version: match[1], arch: match[2], extension: match[3] }
}

function canonicalMetadata({ version, filename, size, sha512 }) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw new Error('Linux update version is invalid.')
  if (typeof filename !== 'string' || path.basename(filename) !== filename) throw new Error('Linux update filename is invalid.')
  const parsed = artifactVersion(filename)
  if (parsed.version !== version) throw new Error('Linux update filename version does not match its metadata.')
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPDATE_BYTES) throw new Error('Linux update size is invalid.')
  if (typeof sha512 !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sha512)) throw new Error('Linux update digest is invalid.')
  return Buffer.from(`${SIGNATURE_SCHEMA}\n${version}\n${filename}\n${size}\n${sha512}`, 'utf8')
}

async function hashArtifact(filePath) {
  const details = lstatSync(filePath)
  if (!details.isFile() || details.isSymbolicLink() || details.nlink !== 1) throw new Error('Downloaded Linux update is not a regular file.')
  if (!Number.isSafeInteger(details.size) || details.size <= 0 || details.size > MAX_UPDATE_BYTES) throw new Error('Downloaded Linux update size is invalid.')
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return { size: details.size, sha512: hash.digest('base64url') }
}

function signatureUrl(version, filename) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw new Error('Linux update version is invalid.')
  const parsed = artifactVersion(filename)
  if (parsed.version !== version || parsed.extension !== 'AppImage') throw new Error('Linux update artifact is not an AppImage for this version.')
  return `${RELEASE_URL}/v${encodeURIComponent(version)}/${encodeURIComponent(filename)}.sig.json`
}

async function verifySignedArtifact({ filePath, publicKey, signatureRecord }) {
  const filename = path.basename(filePath)
  const { version } = artifactVersion(filename)
  const record = validateSignatureRecord(signatureRecord, { version, filename })
  const { size, sha512 } = await hashArtifact(filePath)
  if (record.size !== size || record.sha512 !== sha512) throw new Error('Downloaded Linux update does not match its signed checksum.')
  let valid = false
  try { valid = verify(null, canonicalMetadata(record), publicKey, Buffer.from(record.signature, 'base64url')) }
  catch { valid = false }
  if (!valid) throw new Error('Downloaded Linux update signature is invalid.')
  return Object.freeze({ version, filename, size, sha512, signatureRecord: record })
}

async function readLimitedBody(response) {
  if (!response?.ok) throw new Error('Signed Linux update metadata could not be downloaded.')
  const declaredLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SIGNATURE_BYTES) throw new Error('Signed Linux update metadata is too large.')
  if (!response.body?.getReader) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_SIGNATURE_BYTES) throw new Error('Signed Linux update metadata is too large.')
    return text
  }
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > MAX_SIGNATURE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error('Signed Linux update metadata is too large.')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function validateSignatureRecord(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Signed Linux update metadata is invalid.')
  const allowed = ['schema', 'version', 'filename', 'size', 'sha512', 'signature']
  if (Object.keys(value).length !== allowed.length || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Signed Linux update metadata fields are invalid.')
  if (value.schema !== SIGNATURE_SCHEMA || value.version !== expected.version || value.filename !== expected.filename) {
    throw new Error('Signed Linux update metadata does not match the requested release.')
  }
  if (typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value.signature)) throw new Error('Linux update signature is malformed.')
  canonicalMetadata(value)
  return value
}

async function loadSignatureRecord({ signatureRecord, version, filename, fetchImpl = globalThis.fetch }) {
  if (signatureRecord !== undefined) return validateSignatureRecord(signatureRecord, { version, filename })
  if (typeof fetchImpl !== 'function') throw new Error('Signed Linux update metadata is unavailable.')
  const response = await fetchImpl(signatureUrl(version, filename), {
    headers: { accept: 'application/json', 'user-agent': 'PDAO-Wallet-Linux-Update-Check' },
    signal: AbortSignal.timeout(12_000),
    redirect: 'follow',
  })
  const text = await readLimitedBody(response)
  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error('Signed Linux update metadata is invalid.') }
  return validateSignatureRecord(parsed, { version, filename })
}

async function signUpdateArtifact({ filePath, privateKey }) {
  if (typeof privateKey !== 'string' && (!privateKey || typeof privateKey !== 'object')) throw new Error('Linux update signing key is required.')
  const filename = path.basename(filePath)
  const { version } = artifactVersion(filename)
  const { size, sha512 } = await hashArtifact(filePath)
  const payload = canonicalMetadata({ version, filename, size, sha512 })
  const signature = sign(null, payload, privateKey).toString('base64url')
  return Object.freeze({ schema: SIGNATURE_SCHEMA, version, filename, size, sha512, signature })
}

async function verifyUpdateArtifact({ filePath, version, arch, publicKey, signatureRecord, fetchImpl }) {
  const filename = path.basename(filePath)
  const expectedFilename = expectedArtifactName(version, arch, 'AppImage')
  if (filename !== expectedFilename) throw new Error('Downloaded AppImage does not match the selected release.')
  const record = await loadSignatureRecord({ signatureRecord, version, filename, fetchImpl })
  return verifySignedArtifact({ filePath, publicKey, signatureRecord: record })
}

async function writeSignedArtifact({ filePath, privateKey, outputPath = `${filePath}.sig.json` }) {
  const record = await signUpdateArtifact({ filePath, privateKey })
  await fs.writeFile(outputPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
  return outputPath
}

module.exports = {
  ARCHITECTURES,
  SIGNATURE_SCHEMA,
  artifactVersion,
  canonicalMetadata,
  expectedArtifactName,
  hashArtifact,
  signUpdateArtifact,
  signatureUrl,
  verifyUpdateArtifact,
  verifySignedArtifact,
  writeSignedArtifact,
}
