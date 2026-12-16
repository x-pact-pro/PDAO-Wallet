browser.action.onClicked.addListener(() => {
  return browser.tabs.create({ url: browser.runtime.getURL('index.html') })
})

const CALLBACKS = new Set(['/auth/callback', '/coinbase-import'])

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
  if (message?.type !== 'PDAO_FIREFOX_AUTH_CALLBACK' || !trustedCallback(message.callbackUrl, sender)) return undefined
  return browser.runtime.sendMessage({
    type: 'PDAO_FIREFOX_AUTH_RESULT',
    callbackUrl: message.callbackUrl,
    tabId: sender.tab.id,
  })
})
