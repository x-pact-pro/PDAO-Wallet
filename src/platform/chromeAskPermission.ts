/// <reference types="chrome" />

const walletApiOrigin = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
const gatewayPermission = { origins: [`${walletApiOrigin}/*`] }

type Permissions = Pick<typeof chrome.permissions, 'contains' | 'request'>

export function isChromeAskPage() {
  return typeof location !== 'undefined' && location.protocol === 'chrome-extension:'
}

function askPermissions(): Permissions {
  if (!globalThis.chrome?.permissions) throw new Error('Chrome permissions are unavailable. Reopen the wallet extension and try again.')
  return chrome.permissions
}

export function hasChromeAskAccess(permissions = askPermissions()) {
  return permissions.contains(gatewayPermission)
}

/** Call directly from the Allow button while Chrome still has the user gesture. */
export function requestChromeAskAccess(permissions = askPermissions()) {
  return permissions.request(gatewayPermission)
}

export async function checkChromeAskAccess(apiOrigin: string, permissions = askPermissions()) {
  if (apiOrigin !== walletApiOrigin) throw new Error('The wallet API address does not match this extension release.')
  if (!await hasChromeAskAccess(permissions)) throw new Error('Allow Wallet API access from the banner at the top of this extension, then try again.')
}
