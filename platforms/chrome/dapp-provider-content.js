(() => {
  const bridgeName = 'pdao:dapp-provider:v1'
  const marker = '__pdaoDappProviderRelayV1'
  if (globalThis[marker]) return
  Object.defineProperty(globalThis, marker, { value: true, configurable: false })

  function respond(id, result) {
    window.postMessage({
      channel: bridgeName,
      kind: 'response',
      id,
      ...(result?.ok ? { result: result.result, ...(typeof result.chainId === 'string' ? { chainId: result.chainId } : {}) }
        : { error: result?.error ?? { code: -32000, message: 'PDAO Wallet could not complete the request.' } }),
    }, location.origin)
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data || event.data.channel !== bridgeName ||
        event.data.kind !== 'request' || typeof event.data.id !== 'string' || event.data.id.length > 160) return
    void chrome.runtime.sendMessage({ type: 'PDAO_DAPP_PAGE_REQUEST', request: event.data.request }).then(
      (result) => respond(event.data.id, result),
      () => respond(event.data.id, { ok: false, error: { code: 4900, message: 'PDAO Wallet is disconnected.' } }),
    )
  })

  window.addEventListener('pagehide', () => {
    void chrome.runtime.sendMessage({ type: 'PDAO_DAPP_PAGE_DISCONNECT' }).catch(() => {})
  }, { once: true })
})()
