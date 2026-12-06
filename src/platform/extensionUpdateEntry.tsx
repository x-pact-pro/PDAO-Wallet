import { createRoot } from 'react-dom/client'
import { ExtensionUpdateNotice } from './ExtensionUpdateNotice'

if (window.location.protocol === 'chrome-extension:' && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  const host = document.getElementById('pdao-extension-update-root')
  if (host) createRoot(host).render(<ExtensionUpdateNotice />)
}
