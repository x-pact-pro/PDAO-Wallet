import { appendFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const API_ROOT = 'https://chromewebstore.googleapis.com/v2'
const UPLOAD_ROOT = 'https://chromewebstore.googleapis.com/upload/v2'
const OAUTH_URL = 'https://oauth2.googleapis.com/token'

export function safeProviderDetail(value) {
  return String(value)
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted JWT]')
    .replace(/\bya29\.[\w.-]+/g, '[redacted OAuth token]')
    .replace(/\b1\/\/[\w.-]+/g, '[redacted OAuth token]')
    .replace(/\b(access_token|refresh_token|client_secret|api[_-]?key|authorization)(["'=:\s]+)[^,\s"'}]+/gi, '$1$2[redacted]')
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 400)
}

function providerErrorMessage(payload) {
  const error = payload?.error
  if (!error || typeof error !== 'object') return ''
  const details = []
  if (typeof error.status === 'string') details.push(error.status)
  if (typeof error.code === 'number') details.push(`code ${error.code}`)
  if (typeof error.message === 'string') details.push(error.message)
  if (Array.isArray(error.errors)) {
    for (const item of error.errors) {
      if (item && typeof item.message === 'string') details.push(item.message)
      if (item && typeof item.reason === 'string') details.push(`reason ${item.reason}`)
    }
  }
  return safeProviderDetail(details.join('; '))
}

export function chromeStoreUrls(publisherId, extensionId) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(publisherId) || !/^[a-p]{32}$/.test(extensionId)) {
    throw new Error('Invalid Chrome Web Store publisher or extension ID.')
  }
  const item = `${API_ROOT}/publishers/${publisherId}/items/${extensionId}`
  return {
    upload: `${UPLOAD_ROOT}/publishers/${publisherId}/items/${extensionId}:upload?uploadType=media`,
    fetchStatus: `${item}:fetchStatus`,
    publish: `${item}:publish`,
  }
}

export function isChromeStoreReviewLock(status, payload) {
  const message = payload?.error?.message
  return status === 400 &&
    typeof message === 'string' &&
    /you may not edit or publish an item that is in review/i.test(message)
}

class ChromeStoreReviewLockError extends Error {
  constructor() {
    super('Chrome Web Store item is already under review.')
    this.name = 'ChromeStoreReviewLockError'
  }
}

async function responseJson(response, label) {
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    let payload
    try {
      payload = JSON.parse(body)
    } catch {
      payload = undefined
    }
    if (isChromeStoreReviewLock(response.status, payload)) {
      throw new ChromeStoreReviewLockError()
    }
    const detail = providerErrorMessage(payload)
    throw new Error(`${label} failed with HTTP ${response.status}.${detail ? ` ${detail}` : ''}`)
  }
  return response.json()
}

async function accessToken() {
  const fields = {
    client_id: process.env.CHROME_WEBSTORE_CLIENT_ID,
    client_secret: process.env.CHROME_WEBSTORE_CLIENT_SECRET,
    refresh_token: process.env.CHROME_WEBSTORE_REFRESH_TOKEN,
    grant_type: 'refresh_token',
  }
  if (Object.values(fields).some(value => !value)) {
    throw new Error('Configure the Chrome Web Store OAuth client ID, client secret, and refresh token as repository secrets.')
  }
  const response = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(15_000),
  })
  const payload = await responseJson(response, 'Chrome Web Store OAuth')
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new Error('Chrome Web Store OAuth did not return an access token.')
  }
  return payload.access_token
}

async function main() {
  const packagePath = process.argv[2]
  const publisherId = process.env.CHROME_WEBSTORE_PUBLISHER_ID
  const extensionId = process.env.CHROME_WEBSTORE_EXTENSION_ID
  if (!packagePath || !publisherId || !extensionId) {
    throw new Error('Usage: publish-chrome-store.mjs <extension-zip>; configure the publisher and extension IDs as repository secrets.')
  }
  const urls = chromeStoreUrls(publisherId, extensionId)
  const token = await accessToken()
  const packageBytes = await readFile(packagePath)
  const headers = { authorization: `Bearer ${token}` }
  const upload = await responseJson(await fetch(urls.upload, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/zip' },
    body: packageBytes,
    signal: AbortSignal.timeout(120_000),
  }), 'Chrome Web Store upload')
  let state = upload.uploadState || upload.state
  for (let attempt = 0; attempt < 30 && !['SUCCESS', 'SUCCEEDED', 'FAILED'].includes(state); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10_000))
    const status = await responseJson(await fetch(urls.fetchStatus, {
      headers,
      signal: AbortSignal.timeout(15_000),
    }), 'Chrome Web Store upload status')
    state = status.uploadState || status.state || status.lastAsyncUploadState
  }
  if (!['SUCCESS', 'SUCCEEDED'].includes(state)) {
    throw new Error(`Chrome Web Store package processing did not succeed (status: ${String(state || 'unknown')}).`)
  }
  await responseJson(await fetch(urls.publish, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
    signal: AbortSignal.timeout(30_000),
  }), 'Chrome Web Store publish request')
  process.stdout.write('Chrome Web Store accepted the verified package for its standard review and update channel.\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main()
  } catch (error) {
    if (error instanceof ChromeStoreReviewLockError) {
      const message = 'Chrome Web Store submission deferred: this item is already under review. No new update was submitted; retry after the review finishes.'
      process.stdout.write(`${message}\n`)
      if (process.env.GITHUB_ACTIONS === 'true') {
        process.stdout.write(`::warning title=Chrome Web Store update deferred::${message}\n`)
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        try {
          await appendFile(
            process.env.GITHUB_STEP_SUMMARY,
            `### Chrome Web Store submission deferred\n\n${message}\n`,
            'utf8',
          )
        } catch {
          // Keep the known store review lock from turning into a failed release.
        }
      }
      process.exitCode = 0
    } else {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    }
  }
}
