import bs58 from 'bs58'

export type LaunchTokenIdentity = {
  mint: string
  source: 'mint' | 'gmgn' | 'pump'
}

function validMint(value: string): string | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return null
  try {
    const bytes = bs58.decode(value)
    return bytes.length === 32 && bs58.encode(bytes) === value ? value : null
  } catch {
    return null
  }
}

// Pure identity parsing only. Never resolve a user URL, select a trading venue,
// infer a token from a name/index, or claim that an address is an on-chain mint.
export function parseLaunchTokenInput(input: unknown): LaunchTokenIdentity | null {
  if (typeof input !== 'string' || input.length > 2048) return null
  const value = input.trim()
  const manual = validMint(value)
  if (manual) return { mint: manual, source: 'mint' }
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return null
  const parts = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i.exec(value)
  if (!parts || /[%@]/.test(parts[1]) || /%|(?:^|\/)\.{1,2}(?:\/|$)/.test(parts[2] ?? '')) return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.username || url.password || url.port) return null
  let source: LaunchTokenIdentity['source']
  let match: RegExpExecArray | null
  if (url.hostname === 'pump.fun') {
    source = 'pump'
    match = /^\/coin\/([^/]+)\/?$/.exec(url.pathname)
  } else if (url.hostname === 'gmgn.ai') {
    // Exact referral-share form documented by GMGN. The referral is discarded,
    // never followed, retained or applied to a trade.
    source = 'gmgn'
    match = /^\/sol\/token\/[A-Za-z0-9]+_([^/]+)\/?$/.exec(url.pathname)
  } else if (url.hostname === 'www.gmgn.cc') {
    // Exact Solana chart path published in GMGN's official integration guide.
    source = 'gmgn'
    match = /^\/kline\/sol\/([^/]+)\/?$/.exec(url.pathname)
  } else {
    return null
  }
  const mint = match && validMint(match[1])
  return mint ? { mint, source } : null
}
