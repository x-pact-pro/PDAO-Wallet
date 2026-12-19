import { useEffect, useState } from 'react'
import { WALLET_SESSION_STATE_EVENT } from './lib/walletSessionState'

/** Track only the selected wallet's in-memory unlock session; pagehide and idle expiry lock it. */
export function useWalletSessionUnlocked(walletId?: string): boolean {
  const [unlockedWalletId, setUnlockedWalletId] = useState<string | null>(null)

  useEffect(() => {
    if (!walletId) {
      setUnlockedWalletId(null)
      return
    }
    let active = true
    const selectedId = walletId
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setUnlockedWalletId(isWalletSessionUnlocked(selectedId) ? selectedId : null)
    }).catch(() => {
      if (active) setUnlockedWalletId(null)
    })
    const sessionChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ walletId?: string; unlocked?: boolean }>).detail
      if (detail?.walletId === selectedId && typeof detail.unlocked === 'boolean') {
        setUnlockedWalletId(detail.unlocked ? selectedId : null)
      }
    }
    const pageHidden = () => setUnlockedWalletId(null)
    refresh()
    const timer = window.setInterval(refresh, 15_000)
    window.addEventListener(WALLET_SESSION_STATE_EVENT, sessionChanged)
    window.addEventListener('pagehide', pageHidden)
    window.addEventListener('pageshow', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener(WALLET_SESSION_STATE_EVENT, sessionChanged)
      window.removeEventListener('pagehide', pageHidden)
      window.removeEventListener('pageshow', refresh)
    }
  }, [walletId])

  return Boolean(walletId && unlockedWalletId === walletId)
}
