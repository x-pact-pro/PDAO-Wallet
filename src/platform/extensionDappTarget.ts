/// <reference types="chrome" />

/** Resolve the website selected by the browser's toolbar action. */
export async function extensionDappTarget(
  tabs: Pick<typeof chrome.tabs, 'getCurrent' | 'get' | 'query'>,
  protocol: string,
): Promise<chrome.tabs.Tab | undefined> {
  const current = await tabs.getCurrent()
  if (protocol === 'moz-extension:') {
    // Firefox opens the wallet in its own tab. activeTab belongs to its opener.
    if (current?.openerTabId === undefined) {
      throw new Error('Open the dApp, then click the PDAO Wallet toolbar button to connect it.')
    }
    return tabs.get(current.openerTabId)
  }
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
