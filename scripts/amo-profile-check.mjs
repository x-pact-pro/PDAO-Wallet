import { createHmac, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const AMO_API_BASE_URL = 'https://addons.mozilla.org/api/v5'
const AMO_PROFILE_URL = `${AMO_API_BASE_URL}/accounts/profile/`
const AMO_ADDON_ID = 'pdaowallet-firefox-v2@pdaowallet.com'
const JWT_LIFETIME_SECONDS = 5 * 60

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url')
}

export function createAMOProfileJwt(apiKey, apiSecret, issuedAt = Math.floor(Date.now() / 1000), jwtId = randomUUID()) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new Error('AMO_API_KEY is required')
  if (typeof apiSecret !== 'string' || apiSecret.length === 0) throw new Error('AMO_API_SECRET is required')
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw new Error('issuedAt must be a positive integer timestamp')
  if (typeof jwtId !== 'string' || jwtId.length === 0) throw new Error('JWT ID must be a non-empty string')

  const header = encodeBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = encodeBase64Url(JSON.stringify({
    iss: apiKey,
    iat: issuedAt,
    exp: issuedAt + JWT_LIFETIME_SECONDS,
    jti: jwtId,
  }))
  const signingInput = `${header}.${payload}`
  const signature = createHmac('sha256', Buffer.from(apiSecret, 'utf8'))
    .update(signingInput)
    .digest('base64url')

  return `${signingInput}.${signature}`
}

function safeDetail(value) {
  if (typeof value !== 'string') return ''
  const visible = Array.from(value, character => character.codePointAt(0))
    .filter(codePoint => codePoint > 0x1f && (codePoint < 0x7f || codePoint > 0x9f))
    .map(codePoint => String.fromCodePoint(codePoint))
    .join('')
  return visible.replace(/\s+/g, ' ').trim().slice(0, 120)
}

export async function checkAMOReleaseAccess({
  apiKey,
  apiSecret,
  addonId = AMO_ADDON_ID,
  fetchImpl = fetch,
  issuedAt,
}) {
  const headers = { Accept: 'application/json', 'User-Agent': 'PDAO-Wallet-AMO-release-access-check' }
  const request = url => fetchImpl(url, {
    method: 'GET',
    headers: { ...headers, Authorization: `JWT ${createAMOProfileJwt(apiKey, apiSecret, issuedAt)}` },
    signal: AbortSignal.timeout(10_000),
  })

  const profile = await request(AMO_PROFILE_URL)
  if (!profile.ok) {
    const body = await profile.json().catch(() => null)
    return {
      ok: false,
      stage: 'profile',
      status: profile.status,
      detail: safeDetail(body?.detail),
    }
  }

  const addonUrl = `${AMO_API_BASE_URL}/addons/addon/${encodeURIComponent(addonId)}/`
  const addon = await request(addonUrl)
  if (addon.ok) return { ok: true, profileStatus: profile.status, addonStatus: addon.status, addonId }

  const body = await addon.json().catch(() => null)
  return {
    ok: false,
    stage: 'addon',
    status: addon.status,
    detail: safeDetail(body?.detail),
    addonId,
  }
}

async function main() {
  const result = await checkAMOReleaseAccess({
    apiKey: process.env.AMO_API_KEY,
    apiSecret: process.env.AMO_API_SECRET,
  })

  if (result.ok) {
    console.log(`AMO release access passed for ${result.addonId} (profile HTTP ${result.profileStatus}, add-on HTTP ${result.addonStatus}); account data was not recorded.`)
    return
  }

  const detail = result.detail ? `: ${result.detail}` : ''
  if (result.stage === 'addon') {
    console.error(`AMO credentials authenticated, but access to ${result.addonId} failed (HTTP ${result.status})${detail}`)
  } else {
    console.error(`AMO API credential authentication failed (HTTP ${result.status})${detail}`)
  }
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(`AMO API credential check could not complete (${error?.name ?? 'Error'}).`)
    process.exitCode = 1
  })
}
