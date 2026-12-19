'use strict'

const { generateKeyPairSync } = require('node:crypto')
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { expectedArtifactName } = require('./linux-update-signature.cjs')
const { signLinuxRelease } = require('./sign-linux-updates.cjs')

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pdao-linux-sign-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keys = generateKeyPairSync('ed25519')
  const filePath = path.join(directory, expectedArtifactName('0.1.3-beta.1', 'x64'))
  await writeFile(filePath, Buffer.from('verified-linux-package-bytes'))
  return { directory, filePath, keys }
}

describe('Linux release package signing', () => {
  it('writes only a signature that matches the package and embedded public key', async t => {
    const state = await fixture(t)
    const outputs = await signLinuxRelease(
      [state.filePath],
      state.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      state.keys.publicKey,
    )
    assert.deepEqual(outputs, [`${state.filePath}.sig.json`])
    const record = JSON.parse(await readFile(outputs[0], 'utf8'))
    assert.equal(record.filename, path.basename(state.filePath))
    assert.deepEqual((await readdir(state.directory)).sort(), [path.basename(state.filePath), path.basename(outputs[0])].sort())
  })

  it('removes a signature if its key does not match the embedded public key', async t => {
    const state = await fixture(t)
    const other = generateKeyPairSync('ed25519')
    await assert.rejects(signLinuxRelease(
      [state.filePath],
      state.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      other.publicKey,
    ), /does not match the embedded update key/)
    assert.deepEqual(await readdir(state.directory), [path.basename(state.filePath)])
  })

  it('refuses to sign when no private key is supplied', async t => {
    const state = await fixture(t)
    await assert.rejects(signLinuxRelease([state.filePath], ''), /PDAO_LINUX_UPDATE_SIGNING_KEY is required/)
  })
})
