(() => {
  const callbackUrl = window.location.href
  window.stop()

  // Do not let the ordinary website process an extension's OAuth transaction.
  try { history.replaceState(null, '', window.location.pathname) } catch { /* Continue with the one-time handoff. */ }
  void browser.runtime.sendMessage({ type: 'PDAO_FIREFOX_AUTH_CALLBACK', callbackUrl }).then(() => {
    const heading = document.createElement('h1')
    heading.textContent = 'Return to PDAO Wallet'
    const message = document.createElement('p')
    message.textContent = 'Your sign-in response was sent securely to the wallet. You can close this tab.'
    const body = document.body || document.documentElement.appendChild(document.createElement('body'))
    body.replaceChildren(heading, message)
  }).catch(() => {
    const message = document.createElement('p')
    message.textContent = 'PDAO Wallet could not receive this sign-in response. Close this tab and try again.'
    const body = document.body || document.documentElement.appendChild(document.createElement('body'))
    body.replaceChildren(message)
  })
})()
