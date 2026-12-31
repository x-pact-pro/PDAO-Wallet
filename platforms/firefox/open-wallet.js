const DAPP_TARGET_PREFIX = 'pdao.firefox.dapp.target.'
const pendingDappTargets = new Set()

async function openWalletFromToolbar(tab) {
  const { os } = await browser.runtime.getPlatformInfo()
  const wallet = await browser.tabs.create({
    url: browser.runtime.getURL('index.html'),
    // Keep desktop tab grouping, but don't depend on this Android-unsupported
    // property for the dApp target. Both platforms use the session association.
    ...(os !== 'android' && Number.isInteger(tab?.id) ? { openerTabId: tab.id, windowId: tab.windowId } : {}),
  })
  if (Number.isInteger(wallet.id) && Number.isInteger(tab?.id) && tab.id >= 0) {
    await browser.storage.session.set({ [DAPP_TARGET_PREFIX + wallet.id]: tab.id })
  }
  return wallet
}

browser.action.onClicked.addListener(tab => {
  const opening = openWalletFromToolbar(tab)
  pendingDappTargets.add(opening)
  void opening.finally(() => pendingDappTargets.delete(opening)).catch(() => {})
  return opening
})

async function clearDappTargets(tabId) {
  await Promise.allSettled(pendingDappTargets)
  const records = await browser.storage.session.get(null)
  const keys = Object.entries(records).filter(([key, source]) =>
    key.startsWith(DAPP_TARGET_PREFIX) && (key === DAPP_TARGET_PREFIX + tabId || source === tabId),
  ).map(([key]) => key)
  if (keys.length) await browser.storage.session.remove(keys)
}

async function dappTarget(sender) {
  if (!trustedExtensionPage(sender) || !Number.isInteger(sender.tab?.id)) return { tabId: null }
  const url = new URL(sender.url)
  const wallet = new URL(browser.runtime.getURL('index.html'))
  if (url.protocol !== wallet.protocol || url.host !== wallet.host || url.pathname !== wallet.pathname ||
      url.username || url.password) return { tabId: null }
  await Promise.allSettled(pendingDappTargets)
  const key = DAPP_TARGET_PREFIX + sender.tab.id
  const record = await browser.storage.session.get(key)
  const tabId = record[key]
  return { tabId: Number.isInteger(tabId) && tabId >= 0 ? tabId : null }
}

const CALLBACKS = new Set(['/auth/callback', '/coinbase-import'])
const AUTH_TIMEOUT_MS = 9 * 60 * 1000
const MAX_EXPECTED_CALLBACKS = 8
const expectedCallbacks = new Map()

browser.tabs.onRemoved.addListener(tabId => {
  const prefix = `${tabId}:`
  for (const key of expectedCallbacks.keys()) if (key.startsWith(prefix)) expectedCallbacks.delete(key)
  return clearDappTargets(tabId).catch(() => {})
})

function trustedExtensionPage(sender) {
  if (sender.frameId !== 0 || sender.id !== browser.runtime.id || typeof sender.url !== 'string') return false
  try { return new URL(sender.url).origin === new URL(browser.runtime.getURL('')).origin } catch { return false }
}

function callbackExpectation(message) {
  if (message.path === '/auth/callback' && typeof message.expected === 'string' &&
      message.expected.length >= 1 && message.expected.length <= 1024) return message.expected
  if (message.path === '/coinbase-import' && typeof message.expected === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(message.expected)) return message.expected
  return undefined
}

function trustedCallback(rawUrl, sender) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 8192 || sender.frameId !== 0 ||
      !Number.isInteger(sender.tab?.id) || typeof sender.url !== 'string') return false
  try {
    const url = new URL(rawUrl)
    const source = new URL(sender.url)
    if (url.origin !== 'https://pdaowallet.com' || !CALLBACKS.has(url.pathname) || url.hash ||
        url.username || url.password || source.origin !== url.origin || source.pathname !== url.pathname || source.hash ||
        (source.search && source.href !== url.href) ||
        [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)) return false
    if (url.pathname === '/auth/callback') {
      return Boolean(url.searchParams.get('state')) &&
        Boolean(url.searchParams.get('code')) !== Boolean(url.searchParams.get('error')) &&
        (url.searchParams.get('code')?.length ?? 0) <= 4096
    }
    return [...url.searchParams.keys()].sort().join(',') === 'pdao_cex_attempt,pdao_cex_proof' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(url.searchParams.get('pdao_cex_attempt') || '') &&
      /^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('pdao_cex_proof') || '')
  } catch {
    return false
  }
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === 'PDAO_FIREFOX_DAPP_TARGET') {
    return dappTarget(sender).catch(() => ({ tabId: null }))
  }
  if (message?.type === 'PDAO_FIREFOX_AUTH_EXPECT') {
    const expected = callbackExpectation(message)
    if (!trustedExtensionPage(sender) || !Number.isInteger(message.tabId) || !CALLBACKS.has(message.path) || !expected) {
      return Promise.resolve({ registered: false })
    }
    for (const [key, value] of expectedCallbacks) if (value.expiresAt < Date.now()) expectedCallbacks.delete(key)
    const key = `${message.tabId}:${message.path}`
    if (!expectedCallbacks.has(key) && expectedCallbacks.size >= MAX_EXPECTED_CALLBACKS) return Promise.resolve({ registered: false })
    expectedCallbacks.set(key, { expected, expiresAt: Date.now() + AUTH_TIMEOUT_MS })
    return Promise.resolve({ registered: true })
  }
  // Leave provider/approval messages to their listener. Returning a Promise
  // for an unrelated message consumes that listener's response in Firefox.
  if (message?.type !== 'PDAO_FIREFOX_AUTH_CALLBACK') return undefined
  if (!trustedCallback(message.callbackUrl, sender)) {
    return Promise.resolve({ handled: false })
  }
  const callback = new URL(message.callbackUrl)
  const key = `${sender.tab.id}:${callback.pathname}`
  const expected = expectedCallbacks.get(key)
  const actual = callback.pathname === '/auth/callback'
    ? callback.searchParams.get('state')
    : callback.searchParams.get('pdao_cex_attempt')
  if (!expected || expected.expiresAt < Date.now() || actual !== expected.expected) {
    return Promise.resolve({ handled: false })
  }
  expectedCallbacks.delete(key)
  return browser.runtime.sendMessage({
    type: 'PDAO_FIREFOX_AUTH_RESULT',
    callbackUrl: message.callbackUrl,
    tabId: sender.tab.id,
  }).then(() => ({ handled: true }), () => ({ handled: false }))
})
