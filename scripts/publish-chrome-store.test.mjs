import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chromeStoreUrls,
  isChromeStoreReviewLock,
  safeProviderDetail,
} from './publish-chrome-store.mjs'

test('Chrome Web Store v2 endpoints share the configured publisher and extension', () => {
  const urls = chromeStoreUrls('publisher-123', 'a'.repeat(32))
  assert.equal(
    urls.upload,
    'https://chromewebstore.googleapis.com/upload/v2/publishers/publisher-123/items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:upload?uploadType=media',
  )
  assert.equal(
    urls.fetchStatus,
    'https://chromewebstore.googleapis.com/v2/publishers/publisher-123/items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:fetchStatus',
  )
  assert.match(urls.publish, /:publish$/)
})

test('rejects malformed Chrome Web Store IDs before making any request', () => {
  assert.throws(() => chromeStoreUrls('publisher/other', 'a'.repeat(32)), /Invalid/)
  assert.throws(() => chromeStoreUrls('publisher', 'z'.repeat(32)), /Invalid/)
})

test('recognizes only the Chrome Web Store in-review publish lock', () => {
  assert.equal(isChromeStoreReviewLock(400, {
    error: { message: 'You may not edit or publish an item that is in review.' },
  }), true)
  assert.equal(isChromeStoreReviewLock(400, {
    error: { message: 'Invalid OAuth token.' },
  }), false)
  assert.equal(isChromeStoreReviewLock(403, {
    error: { message: 'You may not edit or publish an item that is in review.' },
  }), false)
  assert.equal(isChromeStoreReviewLock(400, undefined), false)
})

test('sanitizes provider diagnostics before surfacing them in build logs', () => {
  const detail = safeProviderDetail(
    'Bad request at https://chromewebstore.googleapis.com/v2?key=hidden with Bearer abc.def and refresh_token=secret',
  )
  assert.equal(detail.includes('https://'), false)
  assert.equal(detail.includes('abc.def'), false)
  assert.equal(detail.includes('refresh_token=secret'), false)
  assert.match(detail, /\[URL\]/)
  assert.match(detail, /Bearer \[redacted\]/)
})
