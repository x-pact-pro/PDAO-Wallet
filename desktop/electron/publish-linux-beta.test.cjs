'use strict'

const assert = require('node:assert/strict')
const { it } = require('node:test')
const { createHash } = require('node:crypto')
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { publishLinuxBeta } = require('./publish-linux-beta.cjs')

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pdao-publication-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sourceCommit = 'a'.repeat(40)
  const version = '0.1.4-beta.1'
  const app = `PDAO-Wallet-Linux-${version}-x64.AppImage`
  const deb = `PDAO-Wallet-Linux-${version}-x64.deb`
  const channel = { version, files: [{ url: 'public-package-fixture', sha512: 'fixture' }] }
  const channelText = `${JSON.stringify(channel)}\n`
  await mkdir(path.join(directory, 'channel'))
  await writeFile(path.join(directory, 'channel/beta-linux.yml'), channelText)
  const assets = []
  for (const name of [app, deb, `${app}.sig.json`, `${deb}.sig.json`, 'beta-linux.yml', 'latest-linux.yml', 'SHA256SUMS']) {
    const bytes = Buffer.from(`public fixture ${name}`)
    await writeFile(path.join(directory, name), bytes)
    assets.push({ name, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` })
  }
  const release = { tag_name: `v${version}`, draft: false, prerelease: true, target_commitish: sourceCommit, assets }
  const feed = { tag_name: 'linux-update-feed', draft: false, assets: [] }
  const calls = []
  const run = (releases, options = {}) => publishLinuxBeta({ directory, sourceCommit,
    gh(args) {
      calls.push(args)
      if (args[0] === 'api' && args.includes('--paginate')) {
        if (options.listFailure) throw new Error('GitHub lookup unavailable')
        return JSON.stringify([releases])
      }
      if (args[0] === 'api') {
        if (options.assetFailure) throw new Error('Channel download unavailable')
        return options.currentText || channelText
      }
      return ''
    },
    fetchImpl: async () => ({ ok: true, text: async () => options.readback || channelText }),
  })
  return { release, feed, calls, run }
}

it('a transient release lookup never falls through to a write', async t => {
  const f = await fixture(t)
  await assert.rejects(f.run([], { listFailure: true }), /lookup unavailable/)
  assert(f.calls.every(args => args[0] === 'api'))
})

it('a transient channel download never falls through to a write', async t => {
  const f = await fixture(t)
  f.feed.assets.push({ id: 42, name: 'beta-linux.yml' })
  await assert.rejects(f.run([f.feed, f.release], { assetFailure: true }), /download unavailable/)
  assert(f.calls.every(args => args[0] === 'api'))
})

it('recovers a missing channel asset without replacing immutable release files', async t => {
  const f = await fixture(t)
  const result = await f.run([f.feed, f.release])
  assert.equal(result.resumed, true)
  assert.equal(result.channelVerified, true)
  const writes = f.calls.filter(args => args[0] === 'release')
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].slice(0, 3), ['release', 'upload', 'linux-update-feed'])
  assert(!writes[0].includes('--clobber'))
})

it('a missing channel still cannot roll back a newer published Linux package', async t => {
  const f = await fixture(t)
  const newer = { ...f.release, tag_name: 'v0.1.5-beta.1', assets: [{ name: 'PDAO-Wallet-Linux-0.1.5-beta.1-x64.AppImage' }] }
  await assert.rejects(f.run([f.feed, f.release, newer]), /roll back/)
  assert(f.calls.every(args => args[0] === 'api'))
})

it('rejects a mismatched existing package or source before changing the channel', async t => {
  const f = await fixture(t)
  f.release.assets[0].digest = 'sha256:changed'
  await assert.rejects(f.run([f.feed, f.release]), /asset mismatch/)
  f.release.target_commitish = 'b'.repeat(40)
  await assert.rejects(f.run([f.feed, f.release]), /another source/)
  assert(f.calls.every(args => args[0] === 'api'))
})

it('creates the versioned package release before the first channel', async t => {
  const f = await fixture(t)
  await f.run([])
  const writes = f.calls.filter(args => args[0] === 'release')
  assert.deepEqual(writes.map(args => args.slice(0, 3)), [
    ['release', 'create', 'v0.1.4-beta.1'], ['release', 'create', 'linux-update-feed'],
  ])
})

it('retries an identical published channel and rejects an incorrect public readback', async t => {
  const f = await fixture(t)
  f.feed.assets.push({ id: 42, name: 'beta-linux.yml' })
  await f.run([f.feed, f.release])
  assert(f.calls.find(args => args[0] === 'release').includes('--clobber'))
  await assert.rejects(f.run([f.feed, f.release], { readback: 'incorrect' }), /differs/)
})
