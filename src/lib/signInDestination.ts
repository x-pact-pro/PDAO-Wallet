export type SignInSection = 'overview' | 'wallet' | 'cards' | 'identity' | 'ask' | 'bots' | 'trade'

export function signInSection(appState: unknown): SignInSection {
  const section = appState && typeof appState === 'object' && 'walletSection' in appState
    ? appState.walletSection
    : undefined
  return section === 'wallet' || section === 'cards' || section === 'identity' ||
    section === 'ask' || section === 'bots' || section === 'trade' ? section : 'overview'
}

export function finishWalletSignIn(appState: unknown) {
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
