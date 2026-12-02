import test from 'node:test'
import assert from 'node:assert/strict'
import { chromeStoreUrls } from './publish-chrome-store.mjs'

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
