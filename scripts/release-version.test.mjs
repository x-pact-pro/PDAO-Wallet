import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveReleaseVersion } from './release-version.mjs'

test('one CI sequence creates a semver shared by browser packages and Android', () => {
  assert.deepEqual(resolveReleaseVersion(351), {
    version: '1.0.352',
    androidVersionCode: 100000352,
  })
})

test('version sequence remains increasing when browser patch range rolls over', () => {
  assert.deepEqual(resolveReleaseVersion(65_535), {
    version: '1.1.1',
    androidVersionCode: 100065537,
  })
})

test('rejects invalid sequence values', () => {
  assert.throws(() => resolveReleaseVersion(0), /positive integer/)
  assert.throws(() => resolveReleaseVersion('1.5'), /positive integer/)
})
