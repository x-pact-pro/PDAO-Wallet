import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const API_ROOT = 'https://chromewebstore.googleapis.com/v2'
const UPLOAD_ROOT = 'https://chromewebstore.googleapis.com/upload/v2'
const OAUTH_URL = 'https://oauth2.googleapis.com/token'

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

async function responseJson(response, label) {
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}.`)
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
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
