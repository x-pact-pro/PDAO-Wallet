import { useEffect, useState } from 'react'
import { ArrowDownToLine, X } from 'lucide-react'
import './ExtensionUpdateNotice.css'

export function ExtensionUpdateNotice() {
  const [availableVersion, setAvailableVersion] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    if (typeof chrome === 'undefined' || window.location.protocol !== 'chrome-extension:') return
    const runtime = chrome.runtime
    if (!runtime?.id || !runtime.onUpdateAvailable) return

    const onUpdateAvailable = (details: chrome.runtime.UpdateAvailableDetails) => {
      setAvailableVersion(details.version)
      setDismissed(false)
    }

    runtime.onUpdateAvailable.addListener(onUpdateAvailable)
    return () => runtime.onUpdateAvailable.removeListener(onUpdateAvailable)
  }, [])

  if (!availableVersion || dismissed) return null

  return <section className="extension-update-notice" role="region" aria-label="PDAO Wallet update">
    <div className="extension-update-icon" aria-hidden="true"><ArrowDownToLine size={18} /></div>
    <div className="extension-update-copy">
      <h2>Update available</h2>
      <p>A new version of PDAO Wallet is ready. Update now to get the latest version.</p>
      <small>Version {availableVersion} is ready to install.</small>
      <div className="extension-update-actions">
        <button type="button" className="extension-update-primary" onClick={() => chrome.runtime.reload()}>
          Update now
        </button>
        <button type="button" className="extension-update-later" onClick={() => setDismissed(true)}>
          Later
        </button>
      </div>
    </div>
    <button type="button" className="extension-update-close" aria-label="Dismiss update notice" onClick={() => setDismissed(true)}>
      <X size={16} />
    </button>
  </section>
}
