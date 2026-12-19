'use strict'

const { createPrivateKey } = require('node:crypto')
const { readFile, stat, unlink } = require('node:fs/promises')
const path = require('node:path')
const { appImagePublicKey } = require('./linux-updater.cjs')
const { artifactVersion, verifySignedArtifact, writeSignedArtifact } = require('./linux-update-signature.cjs')

async function signLinuxRelease(files, signingKey, publicKey = appImagePublicKey()) {
  if (typeof signingKey !== 'string' || !signingKey.includes('PRIVATE KEY')) throw new Error('PDAO_LINUX_UPDATE_SIGNING_KEY is required.')
  const privateKey = createPrivateKey(signingKey)
  const outputs = []
  for (const filePath of files) {
    const file = path.resolve(filePath)
    const details = await stat(file)
    if (!details.isFile()) throw new Error('Linux release package is not a regular file.')
    const fileName = path.basename(file)
    const parsed = artifactVersion(fileName)
    if (parsed.extension !== 'AppImage' && parsed.extension !== 'deb') throw new Error('Only the AppImage and Debian release packages can be signed.')
    const output = await writeSignedArtifact({ filePath: file, privateKey })
    try {
      const record = JSON.parse(await readFile(output, 'utf8'))
      await verifySignedArtifact({ filePath: file, publicKey, signatureRecord: record })
    } catch {
      await unlink(output).catch(() => {})
      throw new Error('Linux package signature does not match the embedded update key or package bytes.')
    }
    outputs.push(output)
  }
  return outputs
}

async function main() {
  const files = process.argv.slice(2)
  const outputs = await signLinuxRelease(files, process.env.PDAO_LINUX_UPDATE_SIGNING_KEY)
  for (const output of outputs) console.log(`Signed Linux package: ${path.basename(output)}`)
}

if (require.main === module) {
  main().catch(error => {
    const safeMessage = error?.message === 'PDAO_LINUX_UPDATE_SIGNING_KEY is required.'
      ? 'Linux release signing key is not configured.'
      : 'Linux release packages could not be signed.'
    console.error(safeMessage)
    process.exitCode = 1
  })
}

module.exports = { signLinuxRelease }
