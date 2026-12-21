'use strict'

const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { appImagePublicKey } = require('./linux-updater.cjs')
const { artifactVersion, verifySignedArtifact } = require('./linux-update-signature.cjs')

const LINUX_FEED_URL = 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download/linux-update-feed/'
const RELEASE_DOWNLOAD_URL = 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download'

function assertBetaChannelAdvance(current, next) {
  const version = value => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/.exec(value?.version)
    if (!match) throw new Error('Linux beta channel version is invalid.')
    return match.slice(1).map(BigInt)
  }
  const before = version(current)
  const after = version(next)
  for (let index = 0; index < before.length; index++) {
    if (after[index] < before[index]) throw new Error('Refusing to roll back the Linux beta channel.')
    if (after[index] > before[index]) return
  }
  // An identical publication may be retried, but a version cannot acquire
  // different package URLs, sizes, checksums or additional metadata.
  require('node:assert/strict').deepEqual(current, next, 'Linux beta version already has different metadata.')
}

async function createLinuxBetaFeed({ filePath, publicKey = appImagePublicKey() }) {
  const filename = path.basename(filePath)
  const { version, arch, extension } = artifactVersion(filename)
  if (extension !== 'AppImage' || arch !== 'x64' || !/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) {
    throw new Error('The beta feed requires a signed x64 beta AppImage.')
  }
  const signatureRecord = JSON.parse(await readFile(`${filePath}.sig.json`, 'utf8'))
  const verified = await verifySignedArtifact({ filePath, publicKey, signatureRecord })
  const url = `${RELEASE_DOWNLOAD_URL}/v${encodeURIComponent(version)}/${encodeURIComponent(filename)}`
  const sha512 = Buffer.from(verified.sha512, 'base64url').toString('base64')
  return { version, files: [{ url, sha512, size: verified.size }], path: url, sha512 }
}

async function main() {
  if (process.argv[2] === '--check-advance' && process.argv.length === 5) {
    const current = JSON.parse(await readFile(process.argv[3], 'utf8'))
    const next = JSON.parse(await readFile(process.argv[4], 'utf8'))
    assertBetaChannelAdvance(current, next)
    console.log('Linux beta channel publication will not roll back or replace an existing version.')
    return
  }
  const [filePath, output] = process.argv.slice(2)
  if (!filePath || !output || process.argv.length !== 4 || path.basename(output) !== 'beta-linux.yml') {
    throw new Error('Usage: linux-update-feed.cjs APPIMAGE OUTPUT/beta-linux.yml')
  }
  const feed = await createLinuxBetaFeed({ filePath })
  // JSON is valid YAML; use the official updater schema without another parser.
  await writeFile(output, `${JSON.stringify(feed, null, 2)}\n`, { flag: 'wx', mode: 0o644 })
  console.log(`Verified Linux beta update metadata: ${feed.version}`)
}

if (require.main === module) main().catch(() => {
  console.error('Linux beta metadata could not be generated from the signed package.')
  process.exitCode = 1
})

module.exports = { LINUX_FEED_URL, createLinuxBetaFeed, assertBetaChannelAdvance }
