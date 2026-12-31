/// <reference types="chrome" />

/** Resolve the website selected by the browser's toolbar action. */
export async function extensionDappTarget(
  tabs: Pick<typeof chrome.tabs, 'getCurrent' | 'get' | 'query'>,
  protocol: string,
  runtime?: Pick<typeof chrome.runtime, 'sendMessage'>,
): Promise<chrome.tabs.Tab | undefined> {
  if (protocol === 'moz-extension:') {
    // The background binds the toolbar-selected site to the actual wallet tab.
    // This also works on Android, where tabs.Tab.openerTabId is unsupported.
    const target = await (runtime ?? chrome.runtime).sendMessage({ type: 'PDAO_FIREFOX_DAPP_TARGET' })
    if (typeof target?.tabId !== 'number' || !Number.isInteger(target.tabId) || target.tabId < 0) {
      throw new Error('Open the dApp, then click the PDAO Wallet toolbar button to connect it.')
    }
    return tabs.get(target.tabId)
  }
  const current = await tabs.getCurrent()
  return current?.id !== undefined
    ? current
    : (await tabs.query({ active: true, lastFocusedWindow: true }))[0]
}

/** Resolve the actual privileged background URL without trusting a message. */
export function extensionBackgroundUrl(protocol: string): Promise<string | undefined> {
  if (protocol !== 'moz-extension:') return Promise.resolve(chrome.runtime.getURL('open-wallet.js'))
  return new Promise(resolve => {
    chrome.runtime.getBackgroundPage(page => {
      if (chrome.runtime.lastError || !page) return resolve(undefined)
      resolve(page.location.href)
    })
  })
}
