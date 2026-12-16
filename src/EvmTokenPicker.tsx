import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BadgeCheck, Search, X } from 'lucide-react'
import { TokenArtwork } from './TokenDiscovery'
import { EVM_NATIVE_TOKEN_ADDRESS, searchEvmTokens } from './lib/evmTokenSearch'
import type { LifiEvmToken } from './lib/lifiEvm'
import './EvmTokenPicker.css'

type Props = {
  label: 'Pay token' | 'Receive token'
  network: string
  token?: LifiEvmToken
  tokens: readonly LifiEvmToken[]
  disabled?: boolean
  onSelect: (token: LifiEvmToken) => void
}

function shortAddress(address: string) {
  return `${address.slice(0, 7)}…${address.slice(-5)}`
}

function VerificationMark({ status }: { status?: LifiEvmToken['verificationStatus'] }) {
  if (status === 'verified') return <span className="evm-token-verified" aria-label="Listed token" title="Listed token">
    <BadgeCheck size={15} aria-hidden="true" /> Listed
  </span>
  if (status === 'unverified') return <span className="evm-token-unverified">Check address</span>
  return null
}

export default function EvmTokenPicker({ label, network, token, tokens, disabled = false, onSelect }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [announcedCount, setAnnouncedCount] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const headingId = useId()
  const dialogId = useId()
  const searchId = useId()
  const helpId = useId()
  const selectionId = useId()
  const { matches, totalMatches } = useMemo(() => searchEvmTokens(tokens, query), [tokens, query])

  useLayoutEffect(() => {
    if (!open) return
    const node = dialog.current
    if (!node || node.open) return
    node.showModal()
    // Keep the native touch keyboard closed until the user chooses to search.
    // The close button is first in the dialog and receives the initial focus.
    if (!window.matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true })
    return () => {
      if (node.open) node.close()
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => setAnnouncedCount(totalMatches), 180)
    return () => window.clearTimeout(timer)
  }, [open, totalMatches])

  function close() {
    if (dialog.current?.open) dialog.current.close()
    setOpen(false)
  }

  function choose(candidate: LifiEvmToken) {
    onSelect(candidate)
    close()
  }

  return <div className="lifi-token-field">
    <span className="lifi-token-label" id={`${selectionId}-label`}>{label}</span>
    <button type="button" className="lifi-token-trigger" disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? dialogId : undefined}
      aria-labelledby={`${selectionId}-label ${selectionId}`}
      title={token ? `Token contract: ${token.address}` : network}
      onClick={() => { setQuery(''); setOpen(true) }}>
      <TokenArtwork image={token?.logoURI} label={token?.symbol ?? '?'} address={token?.address ?? EVM_NATIVE_TOKEN_ADDRESS} />
      <span id={selectionId} className="lifi-token-trigger-copy">
        <strong>{token?.symbol ?? 'Choose token'}</strong>
        <small>{token ? `${token.name} · ${shortAddress(token.address)}` : network}</small>
        {token && <VerificationMark status={token.verificationStatus} />}
      </span>
      <span className="lifi-token-trigger-network">{network}</span>
      <Search size={16} aria-hidden="true" />
    </button>
    {open && <dialog className="evm-token-dialog" ref={dialog}
      id={dialogId} aria-labelledby={headingId} onClose={() => setOpen(false)}>
      <header className="evm-token-dialog-heading">
        <div><span className="small-label">{network}</span><h1 id={headingId}>{label}</h1></div>
        <button type="button" className="evm-token-close" aria-label="Close token selector" onClick={close}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <p className="evm-token-help" id={helpId}>Search tokens by name, symbol, or contract address. Names and logos help identify tokens; a listing is not an issuer endorsement. Check the network and full contract address before trading.</p>
      <search className="evm-token-search">
        <label htmlFor={searchId}>Find a token</label>
        <div className="evm-token-search-control">
          <Search size={17} aria-hidden="true" />
          <input ref={search} id={searchId} name="token-search" type="search" value={query}
            aria-describedby={helpId} autoComplete="off" autoCapitalize="none" spellCheck={false}
            onChange={event => setQuery(event.target.value)} />
        </div>
      </search>
      {!query.trim() && <div className="evm-token-shortcuts" aria-label="Popular token searches">
        {['ETH', 'USDC', 'USDT', 'WETH'].map(symbol =>
          <button type="button" key={symbol} onClick={() => setQuery(symbol)}>{symbol}</button>)}
      </div>}
      <p className="evm-token-result-count" role="status" aria-live="polite">
        {!query.trim() ? 'Choose a common token or search the supported list.' :
          `${announcedCount} matching ${announcedCount === 1 ? 'token' : 'tokens'}${totalMatches > matches.length ? ` · showing ${matches.length}` : ''}`}
      </p>
      {query.trim() && <ul className="evm-token-results" aria-label={`Token results on ${network}`}>
        {matches.map(candidate => <li key={`${candidate.chainId}:${candidate.address.toLowerCase()}`}>
          <button type="button" className="evm-token-result"
            onClick={() => choose(candidate)}
            aria-label={`${candidate.symbol}, ${candidate.name}, ${network}${candidate.verificationStatus === 'verified' ? ', listed token' : candidate.verificationStatus === 'unverified' ? ', check the full contract address' : ''}, address ${candidate.address}`}>
            <TokenArtwork image={candidate.logoURI} label={candidate.symbol} address={candidate.address} />
            <span className="evm-token-result-copy">
              <strong>{candidate.symbol}</strong>
              <span>{candidate.name}</span>
              <small dir="ltr" title={candidate.address} aria-hidden="true">{shortAddress(candidate.address)}</small>
            </span>
            <span className="evm-token-status-badges">
              <VerificationMark status={candidate.verificationStatus} />
              {candidate.address.toLowerCase() === EVM_NATIVE_TOKEN_ADDRESS &&
                <span className="evm-token-native">Native</span>}
            </span>
          </button>
        </li>)}
      </ul>}
      {query.trim() && totalMatches > matches.length &&
        <p className="evm-token-more">Showing the first {matches.length}. Refine the search to narrow results.</p>}
      {query.trim() && totalMatches === 0 && <p className="evm-token-empty">No matching tokens. Check the address or search another symbol.</p>}
    </dialog>}
  </div>
}
