import type { TradeVenue } from '../TradeRouteMenu'

export type SignInSection = 'overview' | 'wallet' | 'cards' | 'identity' | 'ask' | 'bots' | 'trade'

const tradeVenues = new Set<TradeVenue>([
  'jupiter', 'ethereum', 'evm-multichain', 'pump', 'bridge-usdc', 'cross-swap',
])

export function signInSection(appState: unknown): SignInSection {
  const section = appState && typeof appState === 'object' && 'walletSection' in appState
    ? appState.walletSection
    : undefined
  return section === 'wallet' || section === 'cards' || section === 'identity' ||
    section === 'ask' || section === 'bots' || section === 'trade' ? section : 'overview'
}

export function signInTradeVenue(appState: unknown): TradeVenue | undefined {
  const venue = appState && typeof appState === 'object' && 'tradeVenue' in appState
    ? appState.tradeVenue
    : undefined
  return typeof venue === 'string' && tradeVenues.has(venue as TradeVenue) ? venue as TradeVenue : undefined
}

export function finishWalletSignIn(appState: unknown) {
  const tradeVenue = signInTradeVenue(appState)
  if (tradeVenue) {
    sessionStorage.setItem('pdao-pending-trade-venue', tradeVenue)
    window.dispatchEvent(new Event('pdao-auth-trade-venue'))
  }
  const entry = import.meta.env.BASE_URL === './' ? '/index.html' : import.meta.env.BASE_URL
  window.history.replaceState(window.history.state, '', `${entry}#${signInSection(appState)}`)
  window.dispatchEvent(new Event('hashchange'))
}

export async function finishManualSignIn(
  url: string,
  verify: (url: string) => Promise<{ appState?: unknown }>,
  navigate = finishWalletSignIn,
) {
  const result = await verify(url)
  navigate(result.appState)
}
