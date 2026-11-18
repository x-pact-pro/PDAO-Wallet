import { useCallback, useEffect, useState } from 'react'

type Quote = { usd: number; usd_24h_change: number | null }
export function useMarketTicker() {
  const [quotes, setQuotes] = useState<Record<string, Quote>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const timeout = window.setTimeout(() => controller.abort(), 12000)
    setLoading(true)
    setError('')
    fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana,ethereum,usd-coin&vs_currencies=usd&include_24hr_change=true', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Prices temporarily unavailable')
        const data = await response.json()
        const next: Record<string, Quote> = {}
        for (const asset of ['solana', 'ethereum', 'usd-coin']) {
          const quote = data[asset]
          if (!quote || typeof quote.usd !== 'number' || !Number.isFinite(quote.usd) || quote.usd <= 0) throw new Error('Incomplete market prices')
          next[asset] = { usd: quote.usd, usd_24h_change: typeof quote.usd_24h_change === 'number' && Number.isFinite(quote.usd_24h_change) ? quote.usd_24h_change : null }
        }
        if (active) setQuotes(next)
      })
      .catch(() => { if (active) { setQuotes({}); setError('Prices unavailable. Retry to reconnect.') } })
      .finally(() => { window.clearTimeout(timeout); if (active) setLoading(false) })
    const interval = window.setInterval(refresh, 60000)
    return () => { active = false; controller.abort(); window.clearTimeout(timeout); window.clearInterval(interval) }
  }, [revision, refresh])
  return { quotes, loading, error, refresh }
}
