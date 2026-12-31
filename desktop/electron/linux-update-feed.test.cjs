'use strict'

const assert = require('node:assert/strict')
const { describe, it } = require('node:test')
const { generateKeyPairSync } = require('node:crypto')
const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { LINUX_FEED_URL, createLinuxBetaFeed, assertBetaChannelAdvance } = require('./linux-update-feed.cjs')
const { writeSignedArtifact } = require('./linux-update-signature.cjs')

async function fixture(t, version = '0.1.4-beta.1') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pdao-linux-feed-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keys = generateKeyPairSync('ed25519')
  const filePath = path.join(directory, `PDAO-Wallet-Linux-${version}-x64.AppImage`)
  await writeFile(filePath, 'disposable package fixture')
  await writeSignedArtifact({ filePath, privateKey: keys.privateKey })
  return { filePath, keys }
}

describe('Linux beta update channel', () => {
  it('allows forward publication and an identical retry while rejecting rollback or replacement', () => {
    const current = { version: '0.1.4-beta.10', files: [{ url: 'original', sha512: 'original' }] }
    assert.doesNotThrow(() => assertBetaChannelAdvance(current, structuredClone(current)))
    for (const version of ['0.1.4-beta.11', '0.1.5-beta.1', '0.2.0-beta.1', '1.0.0-beta.1']) {
      assert.doesNotThrow(() => assertBetaChannelAdvance(current, { ...current, version }))
    }
    for (const version of ['0.1.4-beta.9', '0.1.3-beta.99', '0.0.99-beta.99']) {
      assert.throws(() => assertBetaChannelAdvance(current, { ...current, version }), /roll back/)
    }
    assert.throws(() => assertBetaChannelAdvance(current, { ...current, files: [{ url: 'replacement' }] }), /different metadata/)
    assert.throws(() => assertBetaChannelAdvance(current, { version: '0.1.5' }), /invalid/)
  })

  it('packages a dedicated generic beta feed rather than the mixed repository release feed', () => {
    const config = require('./package.json').build.publish
    assert.deepEqual(config, [{ provider: 'generic', url: LINUX_FEED_URL, channel: 'beta', useMultipleRangeRequest: false }])
  })

  it('the official provider resolves a signed beta through its own metadata only', async t => {
    const { GenericProvider } = require('electron-updater/out/providers/GenericProvider')
    const state = await fixture(t)
    const feed = await createLinuxBetaFeed({ filePath: state.filePath, publicKey: state.keys.publicKey })
    const requests = []
    const provider = new GenericProvider(require('./package.json').build.publish[0], { isAddNoCacheQuery: false }, {
      platform: 'linux',
      executor: { async request(options) {
        const url = `${options.protocol}//${options.hostname}${options.path}`
        requests.push(url)
        assert.equal(url, `${LINUX_FEED_URL}beta-linux.yml`)
        return JSON.stringify(feed)
      } },
    })
    const resolved = await provider.getLatestVersion()
    const files = provider.resolveFiles(resolved)
    assert.equal(resolved.version, '0.1.4-beta.1')
    assert.equal(files.length, 1)
    assert.equal(files[0].url.href, 'https://github.com/x-pact-pro/PDAO-Wallet/releases/download/v0.1.4-beta.1/PDAO-Wallet-Linux-0.1.4-beta.1-x64.AppImage')
    assert.equal(Buffer.from(resolved.files[0].sha512, 'base64').length, 64)
    assert.equal(requests.length, 1)
  })

  it('does not publish metadata when package bytes changed after signing', async t => {
    const state = await fixture(t)
    await writeFile(state.filePath, 'different package fixture')
    await assert.rejects(createLinuxBetaFeed({ filePath: state.filePath, publicKey: state.keys.publicKey }), /signed checksum/)
  })

  it('does not publish metadata signed by a different release key', async t => {
    const state = await fixture(t)
    const other = generateKeyPairSync('ed25519')
    await assert.rejects(createLinuxBetaFeed({ filePath: state.filePath, publicKey: other.publicKey }), /signature is invalid/)
  })

  it('keeps stable releases out of the beta feed', async t => {
    const state = await fixture(t, '0.1.4')
    await assert.rejects(createLinuxBetaFeed({ filePath: state.filePath, publicKey: state.keys.publicKey }), /beta AppImage/)
  })
})
