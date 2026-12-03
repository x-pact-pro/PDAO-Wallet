import { useEffect, useRef, useState } from 'react'
import { hasChromeAskAccess, isChromeAskPage, requestChromeAskAccess } from './chromeAskPermission'

export function ChromeWalletApiAccess() {
  return isChromeAskPage() ? <WalletApiPermission /> : null
}

function WalletApiPermission() {
  const [access, setAccess] = useState<'checking' | 'missing' | 'granted'>('checking')
  const [requesting, setRequesting] = useState(false)
  const [notice, setNotice] = useState('')
  const mounted = useRef(false)
  const revision = useRef(0)

  useEffect(() => {
    mounted.current = true
    const refresh = () => {
      const version = ++revision.current
      void Promise.resolve().then(() => hasChromeAskAccess()).then(granted => {
        if (mounted.current && version === revision.current) setAccess(granted ? 'granted' : 'missing')
      }).catch(() => {
        if (mounted.current && version === revision.current) setAccess('missing')
      })
    }
    refresh()
    const permissions = globalThis.chrome?.permissions
    permissions?.onAdded.addListener(refresh)
    permissions?.onRemoved.addListener(refresh)
    return () => {
      mounted.current = false
      revision.current++
      permissions?.onAdded.removeListener(refresh)
      permissions?.onRemoved.removeListener(refresh)
    }
  }, [])

  async function allow() {
    if (requesting) return
    setRequesting(true)
    setNotice('')
    try {
      const granted = await requestChromeAskAccess()
      if (mounted.current) {
        revision.current++
        setAccess(granted ? 'granted' : 'missing')
        if (!granted) setNotice('Access declined. You can try again when you’re ready.')
      }
    } catch {
      if (mounted.current) setNotice('Chrome could not grant access. Try again from this extension tab.')
    } finally {
      if (mounted.current) setRequesting(false)
    }
  }

  if (access !== 'missing') return null
  return <div className="chrome-ask-access card-surface">
    <p>Allow this extension to reach the Wallet API for portfolio reads and protected trade quotes. The permission is optional and can be removed in Chrome’s extension settings.</p>
    <button type="button" className="button-secondary" disabled={requesting} onClick={() => void allow()}>
      {requesting ? 'Waiting for Chrome…' : 'Allow Wallet API access'}
    </button>
    {notice && <p role="status">{notice}</p>}
  </div>
}
