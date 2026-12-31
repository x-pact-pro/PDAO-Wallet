'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { readFile } = require('node:fs/promises')
const path = require('node:path')
const { assertBetaChannelAdvance, LINUX_FEED_URL } = require('./linux-update-feed.cjs')
const { expectedArtifactName } = require('./linux-update-signature.cjs')

const REPOSITORY = 'x-pact-pro/PDAO-Wallet'
const CHANNEL_TAG = 'linux-update-feed'
const NOTES = 'Signed Linux beta with a dedicated update channel. Packaged AppRun launch, isolation and channel configuration passed in CI with Chromium sandboxing enabled. AppImage installation requires user approval and a valid signature. Debian packages use the OS package manager. Owner-device sign-in and funded operations remain separate acceptance checks.'

async function publishLinuxBeta({ directory, sourceCommit,
  gh = args => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }),
  fetchImpl = globalThis.fetch,
}) {
  assert.match(sourceCommit, /^[a-f0-9]{40}$/)
  const root = path.resolve(directory)
  const channelFile = path.join(root, 'channel', 'beta-linux.yml')
  const channelText = await readFile(channelFile, 'utf8')
  const channel = JSON.parse(channelText)
  assertBetaChannelAdvance(channel, channel)
  const version = channel.version
  const tag = `v${version}`
  const appImage = expectedArtifactName(version, 'x64')
  const deb = expectedArtifactName(version, 'x64', 'deb')
  const names = [appImage, deb, `${appImage}.sig.json`, `${deb}.sig.json`, 'latest-linux.yml', 'beta-linux.yml', 'SHA256SUMS']
  const local = await Promise.all(names.map(async name => ({ name,
    digest: `sha256:${createHash('sha256').update(await readFile(path.join(root, name))).digest('hex')}`,
  })))

  // A failed API request throws. Only a successful complete snapshot can
  // establish absence; no network/authentication error becomes "not found".
  const pages = JSON.parse(gh(['api', `repos/${REPOSITORY}/releases?per_page=100`, '--paginate', '--slurp']))
  assert(Array.isArray(pages) && pages.every(Array.isArray), 'Invalid release snapshot')
  const releases = pages.flat()
  for (const release of releases) {
    if (release.draft || !/^v\d+\.\d+\.\d+-beta\.\d+$/.test(release.tag_name)) continue
    const publishedVersion = release.tag_name.slice(1)
    const publishedAppImage = expectedArtifactName(publishedVersion, 'x64')
    if (!release.assets.some(asset => asset.name === publishedAppImage)) continue
    // Published immutable packages retain the version watermark even if a
    // failed --clobber left the mutable channel asset temporarily absent.
    assertBetaChannelAdvance({ version: publishedVersion }, { version })
  }
  const feed = releases.find(release => release.tag_name === CHANNEL_TAG)
  if (feed) assert(!feed.draft, 'Channel release is a draft')
  const currentAsset = feed?.assets.find(asset => asset.name === 'beta-linux.yml')
  if (currentAsset) {
    assert(Number.isSafeInteger(currentAsset.id) && currentAsset.id > 0)
    const current = JSON.parse(gh(['api', `repos/${REPOSITORY}/releases/assets/${currentAsset.id}`, '-H', 'Accept: application/octet-stream']))
    assertBetaChannelAdvance(current, channel)
  }

  const existing = releases.find(release => release.tag_name === tag)
  if (existing) {
    assert(!existing.draft && existing.prerelease, 'Existing release is not a public beta')
    assert.equal(existing.target_commitish, sourceCommit, 'Existing release has another source commit')
    for (const file of local) {
      assert.equal(existing.assets.find(asset => asset.name === file.name)?.digest, file.digest, `Existing asset mismatch: ${file.name}`)
    }
  } else {
    gh(['release', 'create', tag, '-R', REPOSITORY, '--target', sourceCommit,
      '--prerelease', '--latest=false', '--title', `PDAO Wallet Linux ${version} Beta`, '--notes', NOTES,
      ...names.map(name => path.join(root, name))])
  }

  if (feed) {
    gh(['release', 'upload', CHANNEL_TAG, channelFile, '-R', REPOSITORY, ...(currentAsset ? ['--clobber'] : [])])
  } else {
    gh(['release', 'create', CHANNEL_TAG, '-R', REPOSITORY, '--target', sourceCommit,
      '--prerelease', '--latest=false', '--title', 'PDAO Wallet Linux beta update feed',
      '--notes', 'Channel metadata for signed Linux beta AppImages. Package downloads remain on versioned releases.', channelFile])
  }
  const url = new URL('beta-linux.yml', LINUX_FEED_URL)
  url.searchParams.set('verification', Date.now().toString())
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) })
  assert(response.ok, `Channel readback failed: ${response.status}`)
  assert.equal(await response.text(), channelText, 'Published channel differs from signed package metadata')
  return { version, sourceCommit, resumed: Boolean(existing), channelVerified: true }
}

if (require.main === module) {
  publishLinuxBeta({ directory: process.argv[2], sourceCommit: process.env.RELEASE_SHA })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(`Linux beta publication failed: ${String(error.message).slice(0, 1000)}`); process.exitCode = 1 })
}

module.exports = { publishLinuxBeta }
