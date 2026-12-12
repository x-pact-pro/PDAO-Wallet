import { createHmac, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const AMO_API_BASE_URL = 'https://addons.mozilla.org/api/v5'
const AMO_PROFILE_URL = `${AMO_API_BASE_URL}/accounts/profile/`
const AMO_AUTHORED_ADDONS_URL = `${AMO_API_BASE_URL}/addons/addon/?size=100`
const AMO_ADDON_ID = 'pdaowallet-firefox-v2@pdaowallet.com'
const JWT_LIFETIME_SECONDS = 5 * 60
const MAX_AUTHOR_PAGES = 100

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
  const failure = async (response, stage, extra = {}) => {
    const body = await response.json().catch(() => null)
    return {
      ok: false,
      stage,
      status: response.status,
      detail: safeDetail(body?.detail),
      ...extra,
    }
  }

  const profile = await request(AMO_PROFILE_URL)
  if (!profile.ok) return failure(profile, 'profile')

  const addonUrl = `${AMO_API_BASE_URL}/addons/addon/${encodeURIComponent(addonId)}/`
  let authorListUrl = AMO_AUTHORED_ADDONS_URL
  const visitedAuthorPages = new Set()
  let authorListStatus = 0
  let isAuthor = false

  for (let page = 0; page < MAX_AUTHOR_PAGES && authorListUrl; page += 1) {
    const pageUrl = new URL(authorListUrl)
    if (
      pageUrl.origin !== 'https://addons.mozilla.org'
      || pageUrl.pathname !== '/api/v5/addons/addon/'
      || pageUrl.username.length > 0
      || pageUrl.password.length > 0
      || visitedAuthorPages.has(pageUrl.href)
    ) {
      return { ok: false, stage: 'author', status: authorListStatus || 0, detail: 'AMO returned an invalid author-list page.' }
    }
    visitedAuthorPages.add(pageUrl.href)

    const authorList = await request(pageUrl.href)
    authorListStatus = authorList.status
    if (!authorList.ok) return failure(authorList, 'author', { addonId })

    const authorData = await authorList.json().catch(() => null)
    if (!Array.isArray(authorData?.results)) {
      return { ok: false, stage: 'author', status: authorList.status, detail: 'AMO returned an invalid author-list response.', addonId }
    }
    if (authorData.results.some(addon => addon?.guid === addonId)) {
      isAuthor = true
      break
    }

    if (typeof authorData.next !== 'string' || authorData.next.length === 0) {
      authorListUrl = ''
    } else {
      authorListUrl = new URL(authorData.next, pageUrl).href
    }
  }

  if (!isAuthor) {
    return {
      ok: false,
      stage: 'author',
      status: authorListStatus,
      detail: `The authenticated AMO account is not listed as a developer of ${addonId}.`,
      addonId,
    }
  }

  const addon = await request(addonUrl)
  if (!addon.ok) return failure(addon, 'addon', { addonId })

  const addonData = await addon.json().catch(() => null)
  if (addonData?.guid !== addonId) {
    return { ok: false, stage: 'addon', status: addon.status, detail: 'AMO add-on identity did not match the configured ID.', addonId }
  }
  const isDisabledByMozilla = addonData.is_disabled_by_mozilla === true
  const isDisabledByDeveloper = addonData.is_disabled_by_developer === true
  if (
    addonData.status !== 'public'
    || addonData.is_disabled === true
    || isDisabledByMozilla
    || isDisabledByDeveloper
  ) {
    return {
      ok: false,
      stage: 'state',
      status: addon.status,
      detail: 'The AMO listing is not in an enabled public state.',
      addonId,
      addonState: safeDetail(addonData.status),
      isDisabled: addonData.is_disabled === true,
      isDisabledByMozilla,
      isDisabledByDeveloper,
    }
  }

  return {
    ok: true,
    profileStatus: profile.status,
    authorListStatus,
    addonStatus: addon.status,
    addonId,
    addonState: addonData.status,
    isDisabled: false,
    isDisabledByMozilla: false,
    isDisabledByDeveloper: false,
  }
}

async function main() {
  const result = await checkAMOReleaseAccess({
    apiKey: process.env.AMO_API_KEY,
    apiSecret: process.env.AMO_API_SECRET,
  })

  if (result.ok) {
    console.log(`AMO author access passed for ${result.addonId} (profile HTTP ${result.profileStatus}, author-list HTTP ${result.authorListStatus}, add-on HTTP ${result.addonStatus}, state ${result.addonState}); account data was not recorded.`)
    return
  }

  const detail = result.detail ? `: ${result.detail}` : ''
  if (result.stage === 'author') {
    console.error(`AMO credentials authenticated, but author access to ${result.addonId} was not confirmed (HTTP ${result.status})${detail}`)
  } else if (result.stage === 'addon' || result.stage === 'state') {
    console.error(`AMO author access for ${result.addonId} could not be cleared (HTTP ${result.status})${detail}`)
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
