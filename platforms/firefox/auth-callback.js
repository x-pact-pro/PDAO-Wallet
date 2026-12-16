(() => {
  const callbackUrl = window.location.href
  void browser.runtime.sendMessage({ type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl }).then(result => {
    // The shared website route belongs to the normal website unless the
    // extension registered this exact callback for this exact tab.
    if (result?.handled !== true) return
    window.stop()
    try { history.replaceState(null, '', window.location.pathname) } catch { /* The callback was already consumed by the extension. */ }
    const heading = document.createElement('h1')
    heading.textContent = 'Return to PDAO Wallet'
    const message = document.createElement('p')
    message.textContent = 'Your sign-in response was sent securely to the wallet. You can close this tab.'
    const body = document.body || document.documentElement.appendChild(document.createElement('body'))
    body.replaceChildren(heading, message)
  }).catch(() => { /* Leave the shared PDAO website route untouched. */ })
})()
