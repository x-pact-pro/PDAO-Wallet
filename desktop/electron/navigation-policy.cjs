'use strict'

const APP_ORIGINS = new Set([
  'https://pdaowallet.com',
  'https://www.pdaowallet.com',
  'https://auth.pdaowallet.com',
])

// Keep Auth0's Google connection in the same Electron session so its callback
// returns to the wallet window that initiated authentication.
const AUTH_PROVIDER_ORIGINS = new Set(['https://accounts.google.com'])

function safeUrl(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url : null
  } catch { return null }
}

function isAllowedNavigation(raw) {
  const url = safeUrl(raw)
  return !!url && (APP_ORIGINS.has(url.origin) || AUTH_PROVIDER_ORIGINS.has(url.origin))
}

module.exports = { safeUrl, isAllowedNavigation }
