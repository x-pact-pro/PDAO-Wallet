import { useAuth0 } from '@auth0/auth0-react'
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { BadgeCheck, ChevronLeft, Search, Star } from 'lucide-react'
import { TokenArtwork } from './TokenDiscovery'
import {
  FAVORITES_STORAGE_KEY, parseFavoriteTokens, pastedTradeToken, pickerTokens, scopedTradeToken,
  recentTradeTokens, searchTradeTokens, tokenNameQuery, tradeTokenKey, type TradeChain, type TradeToken, type TradeTokenScope,
} from './lib/tradeTokens'
import './TradeTokenPicker.css'

export { getCatalogTradeToken, NATIVE_ETH_ADDRESS, NATIVE_SOL_ADDRESS, ETH_USDC_ADDRESS, SOL_USDC_ADDRESS } from './lib/tradeTokens'
export type { TradeToken } from './lib/tradeTokens'

export type TradeTokenPickerProps = TradeTokenScope & {
  onSelect: (token: TradeToken) => void
  onClose: () => void
  title?: string
}
const chainName = { ethereum: 'Ethereum', solana: 'Solana' }

function storedFavorites() {
  try { return parseFavoriteTokens(window.localStorage.getItem(FAVORITES_STORAGE_KEY)) } catch { return [] }
}

function shortAddress(address: string) {
  return address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

export function TradeTokenPicker({ chains, tokens, restrictByChain, onSelect, onClose, title = 'Select token' }: TradeTokenPickerProps) {
  const { isAuthenticated, getAccessTokenSilently, loginWithRedirect } = useAuth0()
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const clipboardEdit = useRef(false)
  const heading = useId()
  const [query, setQuery] = useState('')
  const [localInput, setLocalInput] = useState(false)
  const [retry, setRetry] = useState(0)
  const [chainFilter, setChainFilter] = useState<TradeChain | 'all'>('all')
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [favorites, setFavorites] = useState(storedFavorites)
  const [remote, setRemote] = useState<{ key: string; state: 'loading' | 'done' | 'error'; rows: TradeToken[] }>()
  const available = Array.from(new Set(chains))
  const visibleChains = chainFilter === 'all' || !available.includes(chainFilter) ? available : [chainFilter]
  const scope = { chains: visibleChains, tokens, restrictByChain }
  const key = JSON.stringify([query.trim(), visibleChains, favoritesOnly, tokens !== undefined, restrictByChain])
  const current = remote?.key === key ? remote : undefined
  const rows = pickerTokens(scope, query, favorites, current?.rows ?? [], favoritesOnly)
  const canSearch = tokens === undefined && !favoritesOnly && !localInput && Boolean(tokenNameQuery(query)) &&
    !pastedTradeToken(query) && visibleChains.includes('solana') && restrictByChain?.solana === undefined && isAuthenticated
  const canLoadRecent = tokens === undefined && !favoritesOnly && !localInput && !query.trim() &&
    visibleChains.includes('solana') && restrictByChain?.solana === undefined && isAuthenticated
  const needsDiscoveryLogin = !isAuthenticated && tokens === undefined && !favoritesOnly &&
    visibleChains.includes('solana') && (tokenNameQuery(query) || !query.trim())

  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    node.showModal()
    // Keep the native mobile keyboard closed until the user chooses to search.
    // The close button is first in the dialog, so showModal() gives touch users
    // a useful initial focus target without covering the token list.
    if (!window.matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true })
    return () => {
      node.close()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  const discover = useEffectEvent(async (controller: AbortController) => {
    setRemote({ key, state: 'loading', rows: [] })
    const timeout = window.setTimeout(() => {
      controller.abort()
      setRemote({ key, state: 'error', rows: [] })
    }, 8000)
    controller.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })
    try {
      const matches = query.trim()
        ? await searchTradeTokens(query, scope, controller.signal, options => getAccessTokenSilently(options))
        : await recentTradeTokens(scope, controller.signal, options => getAccessTokenSilently(options))
      if (!controller.signal.aborted) setRemote({ key, state: 'done', rows: matches })
    } catch {
      if (!controller.signal.aborted) setRemote({ key, state: 'error', rows: [] })
    } finally {
      window.clearTimeout(timeout)
    }
  })

  useEffect(() => {
    if (!canSearch && !canLoadRecent) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => { void discover(controller) }, 400)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [key, canSearch, canLoadRecent, retry])

  function toggleFavorite(token: TradeToken) {
    const id = tradeTokenKey(token)
    const next = favorites.some(item => tradeTokenKey(item) === id) ? favorites.filter(item => tradeTokenKey(item) !== id) :
      [token, ...favorites].slice(0, 50)
    setFavorites(next)
    try { window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next)) } catch { /* Keep the in-session choice. */ }
  }

  function moveFocus(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.trade-picker-select'))
    const target = event.target as HTMLElement
    const index = buttons.indexOf(target as HTMLButtonElement)
    if (!buttons.length || (target !== search.current && index < 0)) return
    event.preventDefault()
    const direction = event.key === 'ArrowDown' ? 1 : -1
    const next = index < 0 ? (direction === 1 ? 0 : buttons.length - 1) : (index + direction + buttons.length) % buttons.length
    buttons[next].focus()
  }

  return <dialog className="trade-token-picker" ref={dialog} aria-labelledby={heading} onKeyDownCapture={moveFocus}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const bounds = event.currentTarget.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose()
    }}>
    <div className="trade-picker-body">
      <header><button type="button" className="trade-picker-back" aria-label="Close token picker" onClick={onClose}><ChevronLeft /></button>
        <h2 id={heading}>{title}</h2></header>
      <label className="trade-picker-search">
        <Search aria-hidden="true" size={20} />
        <input ref={search} value={query} onPaste={() => { clipboardEdit.current = true }}
          onDrop={() => { clipboardEdit.current = true }}
          onChange={event => {
            const value = event.target.value
            setLocalInput(Boolean(value) && (clipboardEdit.current || localInput))
            clipboardEdit.current = false
            setQuery(value)
          }}
          aria-label="Enter token name or paste address" placeholder="Enter token name or paste address"
          type="search" maxLength={2048} autoComplete="off" autoCapitalize="off" spellCheck={false} />
      </label>
      <div className="trade-picker-filters" role="group" aria-label="Token filters">
        <button type="button" aria-label="Favorites" aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}>
          <Star size={17} fill={favoritesOnly ? 'currentColor' : 'none'} aria-hidden="true" /></button>
        {available.length > 1 && <button type="button" aria-pressed={chainFilter === 'all'} onClick={() => setChainFilter('all')}>All</button>}
        {available.map(chain => <button type="button" key={chain} aria-pressed={visibleChains.length === 1 && visibleChains[0] === chain}
          onClick={() => setChainFilter(chain)}>{chainName[chain]}</button>)}
      </div>
      <div className="trade-picker-scroll">
        <ul aria-label="Matching tokens">{rows.map(token => {
          const id = tradeTokenKey(token)
          const isFavorite = favorites.some(item => tradeTokenKey(item) === id)
          return <li key={id}>
            <button type="button" className="trade-picker-select" onClick={() => {
              const checked = scopedTradeToken(token, scope)
              if (checked) onSelect(checked)
            }} aria-label={`${token.symbol}, ${token.name}, ${chainName[token.chain]}${token.officialAuthority ? `, official ${token.officialAuthority} asset` : ''}${token.verified ? ', verified listing' : ''}${token.riskFlag ? ', review risk' : ''}, address ${token.address}`}>
              <TokenArtwork image={token.image} label={token.symbol} address={token.address} />
              <span className="trade-picker-identity"><strong>{token.symbol}</strong>
                <span>{token.name} <span aria-hidden="true">·</span> {chainName[token.chain]}
                  {token.officialAuthority && <span className="trade-token-badge trade-token-official" title={`Official ${token.officialAuthority} address`}><BadgeCheck size={11} aria-hidden="true" /> Official</span>}
                  {token.verified && <span className="trade-token-badge trade-token-verified">Verified listing</span>}
                  {token.recent && <span className="trade-token-badge trade-token-recent">Recently added</span>}
                  {token.riskFlag && <span className="trade-token-badge trade-token-risk">Review risk</span>}
                </span>
                <small dir="ltr" title={token.address} aria-hidden="true">{shortAddress(token.address)}</small></span>
            </button>
            <button className="trade-picker-favorite" type="button" aria-pressed={isFavorite}
              aria-label={`${isFavorite ? 'Remove from favorites' : 'Add to favorites'} ${token.symbol} ${chainName[token.chain]} ${token.address}`}
              onClick={() => toggleFavorite(token)}><Star size={18} fill={isFavorite ? 'currentColor' : 'none'} aria-hidden="true" /></button>
          </li>
        })}</ul>
        <div className="trade-picker-feedback" role="status">
          {canSearch && (!current || current.state === 'loading') ? 'Looking for tokens…' :
            canLoadRecent && (!current || current.state === 'loading') ? 'Loading recently added tokens…' :
            current?.state === 'error' ? 'Could not load tokens. Try again.' :
            needsDiscoveryLogin
              ? 'Sign in to find tokens, or paste an address.' :
            !rows.length ? (favoritesOnly && !query ? 'No favorite tokens on this network.' : 'No matching tokens.') : null}
        </div>
        {needsDiscoveryLogin
          ? <button className="trade-picker-public" type="button" onClick={() => void loginWithRedirect()}>Sign in</button>
          : (canSearch || canLoadRecent) && current?.state === 'error' && <button className="trade-picker-public" type="button"
            onClick={() => setRetry(previous => previous + 1)}>Try again</button>}
      </div>
    </div>
  </dialog>
}

export default TradeTokenPicker
