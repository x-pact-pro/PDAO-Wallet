'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { isAllowedNavigation, safeUrl } = require('./navigation-policy.cjs')

describe('Electron navigation policy', () => {
  it('keeps wallet and Auth0 callback pages in the persistent wallet session', () => {
    for (const url of [
      'https://pdaowallet.com/auth/callback',
      'https://www.pdaowallet.com/',
      'https://auth.pdaowallet.com/authorize',
    ]) assert.equal(isAllowedNavigation(url), true, url)
  })

  it('keeps Google sign-in in the same session and rejects other origins', () => {
    assert.equal(isAllowedNavigation('https://accounts.google.com/o/oauth2/v2/auth'), true)
    assert.equal(isAllowedNavigation('https://example.com/'), false)
    assert.equal(isAllowedNavigation('https://pdaowallet.com.example.com/'), false)
  })

  it('never accepts non-HTTPS navigation as internal or externally launchable', () => {
    for (const url of ['http://pdaowallet.com/', 'javascript:alert(1)', 'com.pdaowallet://callback']) {
      assert.equal(isAllowedNavigation(url), false, url)
      assert.equal(safeUrl(url), null, url)
    }
  })
})
