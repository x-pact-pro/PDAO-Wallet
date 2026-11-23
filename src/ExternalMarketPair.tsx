import { ArrowDownUp, ChevronDown, ExternalLink } from 'lucide-react'
import { getAddress } from 'ethers/address'
import { parseLaunchTokenInput } from './lib/launchTokenInput'
import { NATIVE_ETH_ADDRESS, tradeTokenKey, type TradeToken } from './lib/tradeTokens'
import type { MarketLeg, MarketPair } from './lib/marketPair'
import { TokenArtwork } from './TokenDiscovery'

export function externalMarketUrl({ pay, receive }: MarketPair): string | undefined {
  if (pay.chain !== receive.chain || tradeTokenKey(pay) === tradeTokenKey(receive)) return
  if (pay.chain === 'solana') {
    if ([pay, receive].some(token => parseLaunchTokenInput(token.address)?.mint !== token.address)) return
    return `https://jup.ag/swap/${pay.address}-${receive.address}`
  }
  try {
    const currency = (token: TradeToken) => token.address === NATIVE_ETH_ADDRESS ? 'ETH' : getAddress(token.address)
    const url = new URL('https://app.uniswap.org/swap')
    url.search = new URLSearchParams({ chain: 'mainnet', inputCurrency: currency(pay), outputCurrency: currency(receive) }).toString()
    return url.href
  } catch { return }
}

export function ExternalMarketPair({ pay, receive, onPick, onFlip }: MarketPair & {
  onPick: (leg: MarketLeg) => void
  onFlip: () => void
}) {
  const venue = pay.chain === 'solana' ? 'Jupiter' : 'Uniswap'
  const url = externalMarketUrl({ pay, receive })
  function card(token: TradeToken, leg: MarketLeg) {
    return <div className="swap-leg">
      <span className="swap-leg-label">You {leg}</span>
      <div className="swap-leg-row"><strong>{token.name}</strong>
        <button type="button" className="swap-asset-button" onClick={() => onPick(leg)} aria-label={`Choose token to ${leg}, ${token.symbol}`}>
          <TokenArtwork address={token.address} image={token.image} label={token.symbol} /><span>{token.symbol}</span><ChevronDown size={16} />
        </button>
      </div>
      <small className="swap-mint"><bdi>{token.address === NATIVE_ETH_ADDRESS ? 'Native ETH' : token.address}</bdi></small>
    </div>
  }
  return <section className="external-market-pair" aria-label={`${venue} market swap`}>
    {card(pay, 'pay')}
    <button type="button" className="swap-flip" aria-label="Reverse assets" onClick={onFlip}><ArrowDownUp size={20} /></button>
    {card(receive, 'receive')}
    <p>Enter your amount and review this pair on {venue}.</p>
    {url ? <a href={url} className="button-primary trade-submit" target="_blank" rel="noopener noreferrer">
      Continue on {venue}<ExternalLink size={16} /></a> : <p role="alert">Select two different token addresses on the same network.</p>}
  </section>
}
