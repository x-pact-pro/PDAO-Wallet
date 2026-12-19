'use strict'

const { generateKeyPairSync } = require('node:crypto')
const { link, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const {
  artifactVersion,
  expectedArtifactName,
  hashArtifact,
  signUpdateArtifact,
  signatureUrl,
  verifyUpdateArtifact,
  writeSignedArtifact,
  verifySignedArtifact,
} = require('./linux-update-signature.cjs')

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pdao-linux-update-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keys = generateKeyPairSync('ed25519')
  const version = '0.1.3-beta.1'
  const filename = expectedArtifactName(version, 'x64')
  const filePath = path.join(directory, filename)
  await writeFile(filePath, Buffer.from('signed-appimage-fixture-bytes'))
  const record = await signUpdateArtifact({ filePath, privateKey: keys.privateKey })
  return { directory, keys, version, filename, filePath, record }
}

describe('Linux AppImage signed updates', () => {
  it('validates release versions and exact package names', () => {
    assert.deepEqual(artifactVersion('PDAO-Wallet-Linux-0.1.3-beta.1-x64.AppImage'), {
      version: '0.1.3-beta.1', arch: 'x64', extension: 'AppImage',
    })
    assert.equal(signatureUrl('0.1.3-beta.1', 'PDAO-Wallet-Linux-0.1.3-beta.1-x64.AppImage'),
      'https://github.com/x-pact-pro/PDAO-Wallet/releases/download/v0.1.3-beta.1/PDAO-Wallet-Linux-0.1.3-beta.1-x64.AppImage.sig.json')
    assert.throws(() => artifactVersion('../payload.AppImage'), /artifact name is invalid/)
    assert.throws(() => expectedArtifactName('0.1.3', 'ia32'), /architecture is unsupported/)
    assert.throws(() => signatureUrl('0.1.3', 'PDAO-Wallet-Linux-0.1.2-x64.AppImage'), /not an AppImage for this version/)
  })

  it('signs and verifies the downloaded AppImage against its exact release and bytes', async t => {
    const state = await fixture(t)
    const fetched = []
    const result = await verifyUpdateArtifact({
      filePath: state.filePath,
      version: state.version,
      arch: 'x64',
      publicKey: state.keys.publicKey,
      fetchImpl: async url => {
        fetched.push(url)
        return new Response(JSON.stringify(state.record), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    assert.equal(result.version, state.version)
    assert.equal(result.filename, state.filename)
    assert.equal(fetched.length, 1)
    assert.match(result.sha512, /^[A-Za-z0-9_-]{86}$/)
  })

  it('rejects a file whose bytes changed after signing', async t => {
    const state = await fixture(t)
    await writeFile(state.filePath, Buffer.from('replaced-appimage-bytes'))
    await assert.rejects(verifyUpdateArtifact({
      filePath: state.filePath,
      version: state.version,
      arch: 'x64',
      publicKey: state.keys.publicKey,
      signatureRecord: state.record,
    }), /signed checksum/)
  })

  it('rejects symlinks and hard-linked package paths', async t => {
    const state = await fixture(t)
    const symlinkPath = path.join(state.directory, 'linked.AppImage')
    await symlink(state.filePath, symlinkPath)
    await assert.rejects(hashArtifact(symlinkPath), /not a regular file/)
    const hardlinkPath = path.join(state.directory, 'hardlinked.AppImage')
    await link(state.filePath, hardlinkPath)
    await assert.rejects(hashArtifact(state.filePath), /not a regular file/)
  })

  it('verifies detached signatures for AppImage and Debian artifacts', async t => {
    const state = await fixture(t)
    const debPath = path.join(state.directory, `PDAO-Wallet-Linux-${state.version}-x64.deb`)
    await writeFile(debPath, Buffer.from('signed-debian-fixture-bytes'))
    const debRecord = await signUpdateArtifact({ filePath: debPath, privateKey: state.keys.privateKey })
    const verified = await verifySignedArtifact({ filePath: debPath, publicKey: state.keys.publicKey, signatureRecord: debRecord })
    assert.equal(verified.filename, path.basename(debPath))
  })

  it('rejects cross-version metadata, wrong keys, malformed metadata and network failures', async t => {
    const state = await fixture(t)
    await assert.rejects(verifyUpdateArtifact({
      filePath: state.filePath,
      version: '0.1.4',
      arch: 'x64',
      publicKey: state.keys.publicKey,
      signatureRecord: state.record,
    }), /selected release/)
    const other = generateKeyPairSync('ed25519')
    await assert.rejects(verifyUpdateArtifact({
      filePath: state.filePath,
      version: state.version,
      arch: 'x64',
      publicKey: other.publicKey,
      signatureRecord: state.record,
    }), /signature is invalid/)
    await assert.rejects(verifyUpdateArtifact({
      filePath: state.filePath,
      version: state.version,
      arch: 'x64',
      publicKey: state.keys.publicKey,
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    }), /metadata is invalid/)
    await assert.rejects(verifyUpdateArtifact({
      filePath: state.filePath,
      version: state.version,
      arch: 'x64',
      publicKey: state.keys.publicKey,
      fetchImpl: async () => new Response('unavailable', { status: 503 }),
    }), /metadata could not be downloaded/)
  })

  it('writes a detached signature file without overwriting an existing file', async t => {
    const state = await fixture(t)
    const signaturePath = await writeSignedArtifact({ filePath: state.filePath, privateKey: state.keys.privateKey })
    const record = JSON.parse(await readFile(signaturePath, 'utf8'))
    assert.equal(record.filename, state.filename)
    await assert.rejects(writeSignedArtifact({ filePath: state.filePath, privateKey: state.keys.privateKey }), { code: 'EEXIST' })
  })
})
