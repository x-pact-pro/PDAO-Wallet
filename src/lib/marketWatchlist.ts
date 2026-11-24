import { useEffect, useState } from 'react'

const key = 'pdao-market-watchlist'

function readWatchlist(): string[] | undefined {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(saved)) return saved.filter((id): id is string => typeof id === 'string')
    return []
  } catch {
    return undefined
  }
}

export function useMarketWatchlist() {
  const [watchlist, setWatchlist] = useState(() => readWatchlist() ?? [])

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === key || event.key === null)) {
        setWatchlist(readWatchlist() ?? [])
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  function toggleWatch(id: string) {
    const next = watchlist.includes(id) ? watchlist.filter(item => item !== id) : [...watchlist, id]
    setWatchlist(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Keep the current tab usable when the browser refuses persistence.
    }
  }

  return { watchlist, toggleWatch }
}

export type MarketWatchlist = ReturnType<typeof useMarketWatchlist>
