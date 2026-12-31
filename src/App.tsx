import { PRIVATEPAY_ORIGIN } from './lib/exchangeOrigin'
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import { SolanaSignTransaction } from '@solana/wallet-standard-features'
import { StandardEvents, type StandardEventsFeature } from '@wallet-standard/features'
import { SendNative } from './SendNative'
import { PrivateBalanceDisclosure } from './PrivateBalanceDisclosure'
import { BotPrivacyPolicy, privacyChoices } from './BotPrivacyPolicy'
import { botLimitErrors, botLimitFields, botPolicyKey, parseBotLimit, readBotPolicyState, saveBotPolicy, type BotPolicy } from './lib/botPolicy'
import { readTeamBots, saveTeamBots, type TeamBot } from './lib/teamBots'
import type { Wallet as StandardWallet } from '@wallet-standard/base'
import type { WalletConnectSignerHandle } from './lib/walletConnectSigner'
import { LocalWalletDialog, LocalWalletSetup, type VaultAction } from './LocalWalletSetup'
import type { WalletRecord } from './lib/walletVault'
import { freshPortfolioObservation, portfolioNetworkLabel, valuePortfolioToken, readPortfolioBalances, readPortfolioTokens, type PortfolioBalance, type TokenSnapshot } from './lib/portfolio'
import { canSignMainnetSwap, connectEvmWallet, connectEvmWalletAccounts, connectSolanaWalletAccounts, discoverEvmWallets, discoverSolanaWallets, disconnectSolanaWallet, createExternalWalletSessions, getExternalWalletProvider, getWalletProviderId, onSolanaWalletsChanged, signWithExternalSolanaWallet, type ConnectedExternalWallet, type EvmProviderOption, type EvmWalletDiscovery } from './lib/externalWallets'
import {
  Activity, ArrowDownLeft, ArrowDownUp, ArrowLeftRight, ArrowRight, ArrowUpRight, SlidersHorizontal,
  Bot, BookOpen, ChevronDown, CircleHelp, Command, Compass, Copy, CreditCard, ExternalLink,
  Eye, EyeOff, Fingerprint, KeyRound, LayoutDashboard, LockKeyhole, Menu,
  Layers, LifeBuoy, Link2, Network, PanelLeftClose, Plus, Radar, RefreshCw, RotateCcw, Search, ShieldCheck, Store, UsersRound,
  Settings as SettingsIcon, Sparkles, Star, Trash2, UserRound, Wallet, X,
  type LucideIcon,
} from 'lucide-react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { formatUsdPrice } from './lib/formatPrice'
import { getOfficialAsset } from './lib/officialAssets'
import { effectiveMarket, freshMarketTime, marketChangeHints, marketHoldingUsd, marketStatusLabel, readMarketPrices, type Market } from './lib/marketPrices'
import { useMarketWatchlist, type MarketWatchlist } from './lib/marketWatchlist'
import { TokenArtwork, TokenDiscovery, type TokenSwapHandoff } from './TokenDiscovery'
import { TradeTokenPicker, type TradeToken } from './TradeTokenPicker'
import { getCatalogTradeToken, NATIVE_ETH_ADDRESS, pastedTradeToken } from './lib/tradeTokens'
import { localMarketRoute, selectMarketLeg, type MarketPair, type MarketLeg } from './lib/marketPair'
import { ExternalMarketPair } from './ExternalMarketPair'
import { useJupiterEstimate } from './useJupiterEstimate'
import { DEFAULT_SWAP_SLIPPAGE_BPS, parseTokenAmount } from './lib/swapAmounts'
import { AdaptiveSwapApiError, prepareAdaptiveJupiterBuild } from './lib/jupiterBuildFlow'
import { useSwapBalance } from './useSwapBalance'
import { useWalletSessionUnlocked } from './useWalletSessionUnlocked'
import { TradeRouteMenu, type TradeVenue } from './TradeRouteMenu'
import { SwapLimitDesk } from './SwapLimitDesk'
import { connectEmbeddedWallet, disconnectEmbeddedWallet, embeddedWalletErrorMessage, subscribeToEmbeddedWalletChanges } from './lib/embeddedWallet'
import { inspectJupiterSwap, type InspectedSwap } from './lib/solanaTransactionSecurity'
import { JupiterInstructionReviewError, JupiterSimulationError } from './lib/jupiterSimulationError'
import { PUMP_AMM_DEX_LABEL, pumpAmmInRoutePlan, UnsupportedJupiterRouteShape } from './lib/jupiterTransit'
import { createJupiterApi, JUPITER_AUTH_REQUIRED } from './lib/jupiterApi'
import { createJupiterTradeRpc } from './lib/jupiterTradeRpc'
import { buildJupiterSwapTransaction } from './lib/jupiterBuild'
import { pdaoJupiterFeeAccount, pdaoJupiterSpotFeeBpsAt } from './lib/jupiterPlatformFee'
import { CLASSIC_TOKEN_PROGRAM } from './lib/swapMint'
import { describeInspectedQuote, quoteReviewQuestion, type ReviewedVoiceQuote } from './lib/reviewedVoiceQuote'
import { tradePriceSummary } from './lib/executionPrice'
import {
  assertJupiterReviewCurrent, decodeJupiterTransaction, describeJupiterPriceReview, jupiterSwapToken, jupiterReceiptKey,
  readJupiterChainStatus, readJupiterIntent, readJupiterReceipt, readJupiterSwapMint,
  SOL_MINT, USDC_MINT,
  type JupiterChainState, type JupiterIntent, type JupiterReceipt,
} from './lib/jupiterOrder'
import { executeJupiterSwap } from './lib/jupiterExecution'
import { SwapReceiptDetails } from './SwapReceiptDetails'
import { tradeUserMessage } from './lib/tradeUserMessage'
import { SwapRecoveryHistory, UnresolvedSwapChoice } from './SwapRecoveryHistory'
import { extensionAuthRedirectUri, isExtensionRuntime, openExtensionAuthUrl } from './lib/chromeAuth'
import {
  botStatusFailureLabel, privatePaySetupLabel, projectBotRoutes, projectBotTradingStatus, readExchangeCatalog, readPrivatePayAutopilot,
  type BotCatalogService, type BotStatusRead, type PrivatePayAutopilotStatus,
} from './lib/botStatus'
import { openNativeAuthUrl } from './authNativeRuntime'
import { buildAskBody, preferredResponseLanguage, typedLanguageFallback, type AskHistoryMessage } from './aiHistory'
import { explainPublicBalance, publicBalanceAnalysisPrompt, publicBalanceFact, readAgentPublicBalance, type AgentPublicBalance, type PublicChain } from './lib/agentPublicBalance'
import AssistantVoice from './AssistantVoice'
import AgentAvatar from './AgentAvatar'
import AssistantPlans from './AssistantPlans'
import AgentClientConnections from './AgentClientConnections'
import { buildBotVoicePolicy } from './lib/liveVoice'
import { ChromeWalletApiAccess } from './platform/ChromeAskAccess'
import { checkChromeAskAccess, isChromeAskPage } from './platform/chromeAskPermission'
import { ResearchControls, SourceLinks, readResearchSources, type ResearchSource } from './ResearchControls'
import { DIRECT_VOICE_LANGUAGES } from './lib/directVoiceSession'
import { routeHashFromLocation, sectionFromHash, type Section } from './lib/sections'
import { SettingsPage } from './SettingsPage'
import { HelpCenter } from './HelpCenter'
import { ChristmasSwapOffer } from './ChristmasSwapOffer'
import { WalletConnectDappAccess } from './WalletConnectDappAccess'
import { readWalletConnectRedirectUri, readWalletEntry } from './lib/walletEntry'
import type { NativeSendDraft } from './lib/nativeSend'
import { finishManualSignIn, signInTradeVenue, type SignInSection } from './lib/signInDestination'
import { initializeMobileWalletAdapter, isBrowserWalletImportIntent, isRegisteredNativeMobileWallet, parseWatchedWalletAddress, type MobileWalletAdapterSetup } from './lib/walletConnectionModes'
import { nativeMobileWalletFailure } from './lib/nativeMobileWallet'
import { CardEarlyAccess, CARD_API_AUDIENCE } from './CardEarlyAccess'
import { catalogCounts, catalogNetworks, catalogPrice, catalogPublicLink, privatePayServiceId, serviceInputTemplate, type ExchangeCatalogService as Service } from './lib/exchangeCatalog'
import Payments from './Payments'
import ExchangePurchases from './ExchangePurchases'
import VerificationInputEditor from './VerificationInputEditor'
import ServiceInputEditor from './ServiceInputEditor'
import { supportsSellerCheckout } from './lib/exchangePurchase'
import './App.css'
import './AppRefinements.css'
import './Ask.css'
import './WalletPresentation.css'
import './PortfolioPresentation.css'
import './SectionInteraction.css'
import './ChoicePresentation.css'
import './SwapWorkspace.css'
import { PortfolioAccountPicker, PortfolioAccountScope, PortfolioSnapshotRows, usePortfolioAccounts } from './PortfolioHome'
import { SpatialTesseract } from './SpatialTesseract'
import PredictionRoomsPreview from './PredictionRoomsPreview'
import './SpatialWalletTheme.css'
import './Welcome.css'
import './WalletEase.css'

const PersonaReact = lazy(() => import('persona-react'))
const ExchangeAccountImport = lazy(() => import('./ExchangeAccountImport'))
const ChromeWalletAccountImport = lazy(() => import('./platform/ChromeWalletAccountImport').then(module => ({ default: module.ChromeWalletAccountImport })))
const WalletConnectAccountImport = lazy(() => import('./WalletConnectAccountImport'))
const WalletConnectSigning = lazy(() => import('./WalletConnectSigning'))
const PumpTradeDesk = lazy(() => import('./PumpTradeDesk'))
const EthereumSwapDesk = lazy(() => import('./EthereumSwapDesk'))
const LifiEvmDesk = lazy(() => import('./LifiEvmDesk'))
const CrossChainDesk = lazy(() => import('./CrossChainDesk'))
const CrossChainSwap = lazy(() => import('./CrossChainSwap').then(module => ({ default: module.CrossChainSwap })))
const DelegatedTrading = lazy(() => import('./DelegatedTrading').then(module => ({ default: module.DelegatedTrading })))

const SOLANA_DAPP_STORE_URI = 'solanadappstore://details?id=com.pdaowallet'
const SprDeposit = lazy(() => import('./SprDeposit').then(module => ({ default: module.SprDeposit })))
const SprRegistration = lazy(() => import('./SprRegistration').then(module => ({ default: module.SprRegistration })))
const SprSpend = lazy(() => import('./SprSpend').then(module => ({ default: module.SprSpend })))
const NativeDappBrowserWorkspace = lazy(() => import('./platform/NativeDappBrowserWorkspace').then(module => ({ default: module.NativeDappBrowserWorkspace })))

type PortfolioWalletAction = 'create' | 'connect' | 'receive' | 'send'


type NetworkStatus = { network: string; label?: string; status: string; latency_ms?: number; provider?: string; cluster?: string; block_number?: string }
type WalletConnectionAttempt = { state: 'pending' } | { state: 'failed'; message: string }
type WalletConnectionAttempts = Partial<Record<string, WalletConnectionAttempt>>


const navItems: { id: Section; label: string; icon: LucideIcon | typeof AgentAvatar; group?: string }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'Workspace' },
  { id: 'markets', label: 'Markets', icon: Activity },
  { id: 'prediction-launchpad', label: 'Prediction Launchpad', icon: Sparkles, group: 'Launchpad' },
  { id: 'trade', label: 'Trade', icon: ArrowLeftRight },
  { id: 'alpha', label: 'Alpha', icon: Radar, group: 'Discover' },
  { id: 'exchange', label: 'Marketplaces', icon: Compass },
  { id: 'bots', label: 'Bots', icon: Bot, group: 'Automate' },
  { id: 'wallet', label: 'Wallets', icon: Wallet, group: 'Manage' },
  { id: 'payments', label: 'Payments', icon: ArrowDownUp },
  { id: 'cards', label: 'Cards', icon: CreditCard },
  { id: 'identity', label: 'Identity', icon: Fingerprint, group: 'Account' },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
  { id: 'help', label: 'Help & support', icon: LifeBuoy },
  { id: 'ask', label: 'PDAO Agent', icon: AgentAvatar },
]
const primaryNavIds = new Set<Section>(['overview', 'trade', 'wallet', 'payments', 'markets'])
const primaryNavItems = navItems.filter(item => primaryNavIds.has(item.id))
const moreNavItems = navItems.filter(item => !primaryNavIds.has(item.id))
const sectionMeta: Record<Section, { eyebrow: string; title: string; subtitle: string }> = {
  overview: { eyebrow: 'YOUR WALLET', title: 'Your wallet, at a glance.', subtitle: 'Balances, markets and recent activity in one clear view.' },
  markets: { eyebrow: 'MARKET INTELLIGENCE', title: 'The market, in focus.', subtitle: 'Live prices and movement, with the signal in view.' },
  'prediction-launchpad': { eyebrow: 'PDAO PREDICTION MARKETS', title: 'A market for your community.', subtitle: 'Shape a question, set access and payout terms, then invite your audience to take part.' },
  trade: { eyebrow: '', title: 'Swap', subtitle: '' },
  alpha: { eyebrow: 'DISCOVERY', title: 'Find the signal.', subtitle: 'Explore momentum, liquidity and emerging on-chain activity.' },
  exchange: { eyebrow: 'PDAO MARKETPLACES', title: 'Explore services and tools.', subtitle: 'Browse inspection, research and information services. AI trading bots are in Bots; human trading and swaps are in Trade.' },
  bots: { eyebrow: '', title: 'Bot workspace', subtitle: 'Manage trading policies and review execution status.' },
  wallet: { eyebrow: '', title: 'Your wallets', subtitle: 'Connect a wallet, receive funds, or import a public address.' },
  payments: { eyebrow: 'PAYMENTS', title: 'Payments', subtitle: 'Direct merchant payments and protected checkout are reviewed separately.' },
  cards: { eyebrow: 'EARLY ACCESS', title: 'PDAO Wallet card', subtitle: 'Explore the concept and register your interest.' },
  identity: { eyebrow: 'IDENTITY & TRUST', title: 'Your identity, on your terms.', subtitle: 'Choose a verification or sign-in method when a service needs it.' },
  settings: { eyebrow: 'PREFERENCES', title: 'Your wallet, your settings.', subtitle: 'Adjust the interface and manage wallet connections. Protected quotes require sign-in; transactions still need your wallet’s approval.' },
  help: { eyebrow: 'PDAO WALLET', title: 'Help & support.', subtitle: 'Product guidance, privacy information, and terms in one place.' },
  ask: { eyebrow: '', title: 'PDAO Agent', subtitle: '' },
}

function money(value: number, digits = 2) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
}

function walletConnectionError(reason: unknown, fallback: string) {
  const message = typeof reason === 'string' ? reason
    : typeof reason === 'object' && reason !== null && 'message' in reason && typeof reason.message === 'string'
      ? reason.message : ''
  return message.replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 320) || fallback
}
function Mark({ size = 34 }: { size?: number }) {
  return <img className="brand-mark" src={`${import.meta.env.BASE_URL}assets/pdao-mark.png`} width={size} height={size} alt="" />
}

function BrandLockup({ detail, size }: { detail: string; size: number }) {
  return <><Mark size={size} /><span className="brand-wordmark"><b>PDAO</b><small>{detail}</small></span></>
}

function Sparkline({ data, positive = true, large = false }: { data?: number[]; positive?: boolean; large?: boolean }) {
  if (!data?.length) return <span className={`trend-unavailable ${large ? 'trend-unavailable-large' : ''}`}>—</span>
  const points = data
  const min = Math.min(...points), max = Math.max(...points), range = max - min || 1
  const path = points.map((value, index) => `${index ? 'L' : 'M'} ${(index / (points.length - 1)) * 100} ${36 - ((value - min) / range) * 30}`).join(' ')
  return <svg className={`sparkline ${large ? 'sparkline-large' : ''} ${positive ? 'is-up' : 'is-down'}`} viewBox="0 0 100 40" preserveAspectRatio="none" aria-label={`Price trend ${positive ? 'up' : 'down'}`} role="img"><path className="spark-fill" d={`${path} L 100 40 L 0 40 Z`} /><path className="spark-path" d={path} /></svg>
}

function App() {
  const { loginWithRedirect, handleRedirectCallback, logout, isAuthenticated, user, isLoading: authLoading, getAccessTokenSilently } = useAuth0()
  const nativeAuth = Capacitor.isNativePlatform()
  const authConfig = window.PDAO_CONFIG.auth0
  const authEnvironmentMismatch = authConfig.environment === 'development' && (nativeAuth || window.location.hostname === authConfig.productionHostname || isExtensionRuntime())
  const extensionRuntime = isExtensionRuntime()
  const authEnabled = authConfig.enabled && !authEnvironmentMismatch
  const nativeRedirectUri = window.PDAO_CONFIG.auth0.nativeRedirectUri
  const browserWalletImportIntent = isBrowserWalletImportIntent(window.location.search)
  const [walletConnectRedirect] = useState(() => {
    try { return { uri: readWalletConnectRedirectUri(window.location.pathname, window.location.search), error: '' } }
    catch (reason) { return { uri: undefined, error: reason instanceof Error ? reason.message : 'The WalletConnect link is invalid.' } }
  })
  const [routeHash, setRouteHash] = useState(() => walletConnectRedirect.uri ? '#wallet' : routeHashFromLocation(window.location.pathname, window.location.hash))
  const section = sectionFromHash(routeHash)
  useLayoutEffect(() => {
    document.getElementById('main-content')?.scrollTo({ left: 0, top: 0, behavior: 'auto' })
    window.scrollTo({ left: 0, top: 0, behavior: 'auto' })
  }, [section])
  const entry = useMemo(() => walletConnectRedirect.error
    ? { kind: 'invalid' as const, reason: walletConnectRedirect.error }
    : readWalletEntry(routeHash), [routeHash, walletConnectRedirect])
  useEffect(() => {
    if (!walletConnectRedirect.uri) return
    // WalletConnect URIs are pairing secrets. Remove them from the visible URL and browser history immediately.
    window.history.replaceState(window.history.state, '', `${window.location.pathname}#wallet`)
  }, [walletConnectRedirect.uri])
  const invalidEntry = entry?.kind === 'invalid'
  const [welcome, setWelcome] = useState(() => !walletConnectRedirect.uri && !sessionStorage.getItem('pdao-entered') && !browserWalletImportIntent && window.location.pathname.replace(/\/+$/, '') !== '/prediction-markets' && !window.location.hash.startsWith('#help'))
  const [openOnDeviceTools, setOpenOnDeviceTools] = useState(false)
  const welcomeWalletAction = useRef<'create' | 'restore' | null>(null)
  const [openPrivateBalance, setOpenPrivateBalance] = useState(false)
  const portfolioWalletAction = useRef<PortfolioWalletAction | null>(null)
  const [mobileNav, setMobileNav] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('pdao-sidebar-collapsed') === 'true')
  const [marketRows, setMarketRows] = useState<Market[]>([])
  const previousMarkets = useRef<Market[]>([])
  const marketRequest = useRef<AbortController | null>(null)
  const [marketClock, setMarketClock] = useState(Date.now)
  const prices = useMemo(() => marketRows.map(row => effectiveMarket(row, marketClock)), [marketRows, marketClock])
  const marketWatchlist = useMarketWatchlist()
  const [priceState, setPriceState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [services, setServices] = useState<Service[]>([])
  const [botCatalog, setBotCatalog] = useState<BotStatusRead<BotCatalogService[]>>({ state: 'loading' })
  const catalogRequest = useRef(0)
  const [serviceState, setServiceState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('All services')
  const [selectedTradeVenue, setTradeVenue] = useState<TradeVenue>(() =>
    signInTradeVenue({ tradeVenue: sessionStorage.getItem('pdao-pending-trade-venue') }) ?? 'jupiter')
  const tradeVenue = entry?.kind === 'jupiter' || entry?.kind === 'ethereum' ? entry.kind : selectedTradeVenue
  const [tradeMode, setTradeMode] = useState<'market' | 'limit'>('market')
  const [externalPair, setExternalPair] = useState<MarketPair | null>(null)
  const [jupiterPair, setJupiterPair] = useState<MarketPair | null>(null)
  const [evmPair, setEvmPair] = useState<MarketPair | null>(null)
  const [externalLeg, setExternalLeg] = useState<MarketLeg | null>(null)
  const [buyEntry, setBuyEntry] = useState(false)
  const [ethereumDirection, setEthereumDirection] = useState<'ETH to USDC' | 'USDC to ETH'>('ETH to USDC')
  const [routedToken, setRoutedToken] = useState<RoutedSwapToken>()
  const [menuOpen, setMenuOpen] = useState(false)
  const [askOpen, setAskOpen] = useState(false)
  const askTrigger = useRef<HTMLButtonElement>(null)
  const navigationTrigger = useRef<HTMLButtonElement>(null)
  const navigationClose = useRef<HTMLButtonElement>(null)
  const ecosystemResources = useRef<HTMLDetailsElement>(null)
  const [toast, setToast] = useState('')
  const [embeddedWalletBusy, setEmbeddedWalletBusy] = useState(false)
  const [portfolioRefreshNonce, setPortfolioRefreshNonce] = useState(0)
  const authRequestInFlight = useRef(false)
  useEffect(() => {
    if (isAuthenticated) authRequestInFlight.current = false
  }, [isAuthenticated, getAccessTokenSilently])
  useEffect(() => {
    if (!isAuthenticated) return
    sessionStorage.setItem('pdao-entered', '1')
    setWelcome(false)
  }, [isAuthenticated])
  useEffect(() => {
    const restoreTradeVenue = () => {
      const venue = signInTradeVenue({ tradeVenue: sessionStorage.getItem('pdao-pending-trade-venue') })
      if (!venue) return
      sessionStorage.removeItem('pdao-pending-trade-venue')
      setTradeVenue(venue)
    }
    window.addEventListener('pdao-auth-trade-venue', restoreTradeVenue)
    restoreTradeVenue()
    return () => window.removeEventListener('pdao-auth-trade-venue', restoreTradeVenue)
  }, [])
  useEffect(() => {
    const reportAuthError = (event: Event) => {
      authRequestInFlight.current = false
      const detail = (event as CustomEvent<{ code?: string; description?: string }>).detail
      const description = `${detail?.code ?? ''} ${detail?.description ?? ''}`.toLowerCase()
      if (description.includes('mfa') || description.includes('multifactor') || description.includes('otp')) {
        setToast('Complete the additional verification step in your browser to finish signing in. Your wallet and trade remain unchanged.')
      } else if (description.includes('unauthorized') || description.includes('access_denied')) {
        setToast('Sign-in was not authorized. Choose one method and try again.')
      } else {
        setToast('Sign-in could not be completed. Please try again.')
      }
    }
    window.addEventListener('pdao-auth-error', reportAuthError)
    return () => window.removeEventListener('pdao-auth-error', reportAuthError)
  }, [])
  const [standardWallets, setStandardWallets] = useState<readonly StandardWallet[]>([])
  const [evmProviders, setEvmProviders] = useState<EvmProviderOption[]>([])
  const [connectedWallets, setConnectedWallets] = useState<ConnectedExternalWallet[]>([])
  const [connectionAttempts, setConnectionAttempts] = useState<WalletConnectionAttempts>({})
  const [mobileWalletSetup, setMobileWalletSetup] = useState<MobileWalletAdapterSetup | null>(null)
  const [mobileWalletSetupError, setMobileWalletSetupError] = useState('')
  const evmDiscovery = useRef<EvmWalletDiscovery | null>(null)
  const walletSessions = useRef<ReturnType<typeof createExternalWalletSessions> | null>(null)
  const signingAccountScope = isAuthenticated ? user?.sub ?? 'guest' : 'guest'
  const remoteSessions = useRef<{
    scope: string
    handles: Map<EvmProviderOption['provider'], WalletConnectSignerHandle>
  } | null>(null)
  const embeddedCleanup = useRef<(() => void) | null>(null)
  const embeddedPending = useRef(false)
  const pendingWallets = useRef(new Set<ReturnType<typeof getExternalWalletProvider>>())

  useEffect(() => {
    const sessions = createExternalWalletSessions(setConnectedWallets)
    walletSessions.current = sessions
    return () => {
      embeddedCleanup.current?.()
      embeddedCleanup.current = null
      sessions.dispose()
      walletSessions.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const current = { scope: signingAccountScope, handles: new Map<EvmProviderOption['provider'], WalletConnectSignerHandle>() }
    remoteSessions.current = current
    return () => {
      remoteSessions.current = null
      for (const handle of current.handles.values()) {
        walletSessions.current?.remove(handle.option.provider)
        void handle.close().catch(() => {})
      }
      current.handles.clear()
    }
  }, [signingAccountScope])

  useEffect(() => {
    let active = true
    let previousWallets: readonly StandardWallet[] = []
    const refresh = (wallets: readonly StandardWallet[]) => {
      for (const wallet of previousWallets) {
        if (!wallets.includes(wallet)) walletSessions.current?.remove(wallet)
      }
      previousWallets = wallets
      setStandardWallets(wallets)
    }
    const unsubscribe = onSolanaWalletsChanged(refresh)
    refresh(discoverSolanaWallets())
    void initializeMobileWalletAdapter().then(
      result => { if (active) setMobileWalletSetup(result) },
      reason => {
        if (active) setMobileWalletSetupError(walletConnectionError(reason, 'Mobile Wallet Adapter could not start.'))
      },
    )
    return () => { active = false; unsubscribe() }
  }, [])
  useEffect(() => {
    const discovery = discoverEvmWallets(option => {
      setEvmProviders(current => current.some(item => item.provider === option.provider)
        ? current.map(item => item.provider === option.provider ? option : item)
        : [...current, option])
    })
    evmDiscovery.current = discovery
    return () => {
      discovery.dispose()
      evmDiscovery.current = null
    }
  }, [])

  const connectExternal = async (
    provider: ReturnType<typeof getExternalWalletProvider>,
    name: string,
    connect: () => Promise<ConnectedExternalWallet[]>,
  ) => {
    const sessions = walletSessions.current
    if (!sessions || pendingWallets.current.has(provider)) return
    const nativeWallet = 'features' in provider && isRegisteredNativeMobileWallet(provider)
    if (nativeWallet && [...pendingWallets.current].some(item => 'features' in item && isRegisteredNativeMobileWallet(item))) return
    const providerId = getWalletProviderId(provider)
    pendingWallets.current.add(provider)
    setConnectionAttempts(current => ({ ...current, [providerId]: { state: 'pending' } }))
    let failure: string | undefined
    try {
      const wallets = await connect()
      if (walletSessions.current !== sessions) return
      if (wallets.some(wallet => wallet.chain === 'solana' && !discoverSolanaWallets().includes(wallet.wallet))) {
        failure = `${name} is no longer available. Rescan and reconnect.`
        setToast(failure)
        return
      }
      sessions.addMany(wallets)
      const accountCount = wallets.length
      setToast(wallets[0]?.chain === 'solana'
        ? `${name} connected ${accountCount} authorized ${accountCount === 1 ? 'account' : 'accounts'}. Signing stays inside its wallet approval.`
        : `${name} connected ${accountCount} authorized ${accountCount === 1 ? 'account' : 'accounts'}.`)
    } catch (reason) {
      if (walletSessions.current === sessions) {
        failure = (nativeWallet && nativeMobileWalletFailure(reason)?.message) || walletConnectionError(reason, `Could not connect ${name}.`)
      }
    } finally {
      pendingWallets.current.delete(provider)
      if (walletSessions.current === sessions) {
        setConnectionAttempts(current => ({ ...current, [providerId]: failure ? { state: 'failed', message: failure } : undefined }))
      }
    }
  }
  const connectStandard = (wallet: StandardWallet) => connectExternal(wallet, wallet.name, () => connectSolanaWalletAccounts(wallet))
  const connectEvm = (option: EvmProviderOption) => connectExternal(option.provider, option.info.name, () => connectEvmWalletAccounts(option))
  const adoptRemoteSession = async (handle: WalletConnectSignerHandle) => {
    const owner = remoteSessions.current
    const sessions = walletSessions.current
    const provider = handle.option.provider
    try {
      if (!owner || owner.scope !== signingAccountScope || !sessions || !handle.isActive()) throw new Error('WalletConnect session expired.')
      owner.handles.set(provider, handle)
      handle.onInvalidated(() => {
        owner.handles.delete(provider)
        sessions.remove(provider)
      })
      const wallet = await connectEvmWallet(handle.option)
      if (owner !== remoteSessions.current || sessions !== walletSessions.current || !handle.isActive()) throw new Error('WalletConnect session expired.')
      sessions.add(wallet)
      setToast('WalletConnect connected for reviewed EVM Mainnet transactions.')
    } catch (error) {
      void handle.close().catch(() => {})
      throw error
    }
  }
  const disconnectExternal = (id: string) => {
    const target = connectedWallets.find(item => item.id === id)
    const sessions = walletSessions.current
    if (!target || !sessions) return
    if (target.id.startsWith('embedded:')) {
      embeddedCleanup.current?.()
      embeddedCleanup.current = null
      sessions.removeMatching(wallet => wallet.id.startsWith('embedded:'))
      embeddedPending.current = true
      void disconnectEmbeddedWallet().catch(() => {
        if (walletSessions.current === sessions) setToast('The app disconnected the embedded wallet. Its sign-in session could not be closed.')
      }).finally(() => { embeddedPending.current = false })
      return
    }
    const provider = getExternalWalletProvider(target)
    sessions.remove(provider)
    const remote = target.chain === 'evm' && remoteSessions.current?.handles.get(target.provider)
    if (remote) {
      void remote.close().catch(() => {
        if (walletSessions.current === sessions) setToast('WalletConnect closed in PDAO. Check the connection in your wallet.')
      })
      return
    }
    if (target.chain === 'solana') {
      pendingWallets.current.add(provider)
      void disconnectSolanaWallet(target.wallet).catch(() => {
        if (walletSessions.current === sessions) setToast('The app disconnected the wallet. Its authorization could not be revoked.')
      }).finally(() => { pendingWallets.current.delete(provider) })
    }
  }
  const rescanWalletProviders = () => {
    const wallets = discoverSolanaWallets()
    setStandardWallets(wallets)
    evmDiscovery.current?.refresh()
    void initializeMobileWalletAdapter().then(
      result => { setMobileWalletSetup(result); setMobileWalletSetupError('') },
      reason => setMobileWalletSetupError(walletConnectionError(reason, 'Mobile Wallet Adapter could not start.')),
    )
    setToast('Wallet providers rescanned. Choose an available connection method to continue.')
  }

  const refreshPrices = async () => {
    if (marketRequest.current) return
    const controller = new AbortController()
    marketRequest.current = controller
    setPriceState('loading')
    try {
      const getMarketToken = isAuthenticated
        ? (options: { authorizationParams: { audience: string } }) => getAccessTokenSilently(options)
        : undefined
      const rows = await readMarketPrices(previousMarkets.current, controller.signal, getMarketToken)
      if (controller.signal.aborted) return
      previousMarkets.current = rows
      setMarketRows(rows)
      setMarketClock(Date.now())
      setPriceState(rows.some(row => row.priceUsd !== null) ? 'live' : 'unavailable')
    } catch {
      if (!controller.signal.aborted) setPriceState('unavailable')
    } finally {
      if (marketRequest.current === controller) marketRequest.current = null
    }
  }
  const refreshServices = async () => {
    const request = ++catalogRequest.current
    setServiceState('loading')
    setBotCatalog({ state: 'loading' })
    const catalog = await readExchangeCatalog()
    if (request !== catalogRequest.current) return
    setBotCatalog(catalog)
    if (catalog.state === 'ready') setServices(catalog.value)
    setServiceState(catalog.state === 'ready' ? 'live' : 'unavailable')
  }
  useEffect(() => {
    void refreshPrices()
    void refreshServices()
    const marketRefresh = window.setInterval(() => { void refreshPrices() }, 60_000)
    const serviceRefresh = window.setInterval(() => { void refreshServices() }, 5 * 60_000)
    const ageMarketPrices = () => setMarketClock(Date.now())
    const marketAge = window.setInterval(ageMarketPrices, 15_000)
    window.addEventListener('focus', ageMarketPrices)
    return () => {
      marketRequest.current?.abort(); marketRequest.current = null
      window.clearInterval(marketRefresh); window.clearInterval(serviceRefresh); window.clearInterval(marketAge)
      window.removeEventListener('focus', ageMarketPrices)
    }
  }, [isAuthenticated])
  useLayoutEffect(() => {
    const followLocation = () => {
      const hash = routeHashFromLocation(window.location.pathname, window.location.hash)
      setRouteHash(hash)
      if (hash.startsWith('#trade?')) {
        tradeWalletReturnDraft = undefined
        setRoutedToken(undefined)
        setEthereumDirection('ETH to USDC')
        setTradeVenue('jupiter')
        setTradeMode('market')
        setExternalPair(null)
        setExternalLeg(null)
        setBuyEntry(false)
      }
      setAskOpen(false)
      setMenuOpen(false)
      setMobileNav(false)
    }
    window.addEventListener('hashchange', followLocation)
    window.addEventListener('popstate', followLocation)
    followLocation()
    return () => { window.removeEventListener('hashchange', followLocation); window.removeEventListener('popstate', followLocation) }
  }, [])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
  useEffect(() => {
    if (section !== 'wallet') {
      welcomeWalletAction.current = null
      setOpenOnDeviceTools(false)
      setOpenPrivateBalance(false)
      return
    }
    if (welcome) return
    const welcomeAction = welcomeWalletAction.current
    if (welcomeAction) {
      welcomeWalletAction.current = null
      const launcher = document.getElementById(welcomeAction === 'create' ? 'portfolio-wallet-create' : 'on-device-wallet-restore')
      launcher?.focus({ preventScroll: true })
      launcher?.click()
      return
    }
    const action = portfolioWalletAction.current
    if (!action) return
    portfolioWalletAction.current = null
    const target = document.getElementById(`portfolio-wallet-${action}`)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center', behavior: 'instant' })
  }, [section, welcome])
  useEffect(() => {
    if (!mobileNav) return
    const closeButton = navigationClose.current
    if (!closeButton) return
    const visibleCloseButton = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      if (!closeButton.closest('aside')?.contains(document.activeElement)) {
        closeButton.focus({ preventScroll: true })
      }
      visibleCloseButton.disconnect()
    })
    visibleCloseButton.observe(closeButton)
    const drawerLayout = window.matchMedia('(max-width: 1020px)')
    const closeOnWideLayout = () => { if (!drawerLayout.matches) setMobileNav(false) }
    drawerLayout.addEventListener('change', closeOnWideLayout)
    return () => {
      visibleCloseButton.disconnect()
      drawerLayout.removeEventListener('change', closeOnWideLayout)
    }
  }, [mobileNav])

  const closeNavigation = useCallback(() => {
    setMobileNav(false)
    window.requestAnimationFrame(() => navigationTrigger.current?.focus())
  }, [])

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target
      const editing = target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      if (event.key === 'Escape') {
        if (mobileNav) {
          closeNavigation()
          return
        }
        setMenuOpen(false)
        if (askOpen) { setAskOpen(false); askTrigger.current?.focus() }
        return
      }
      if (!mobileNav && !editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setMenuOpen(open => !open)
      }
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [askOpen, mobileNav, closeNavigation])

  const filteredServices = useMemo(() => services.filter(service => {
    const name = `${service.name ?? service.title ?? ''} ${service.id ?? ''} ${service.description ?? ''}`.toLowerCase()
    const matchesQuery = name.includes(query.toLowerCase())
    const matchesCategory = category === 'All services' || String(service.category ?? '').toLowerCase().includes(category.toLowerCase().replace(' services', ''))
    return matchesQuery && matchesCategory
  }), [services, query, category])
  const featured = prices.find(coin => coin.id === 'solana')
  const currentMeta = sectionMeta[section]

  const changeSection = (id: Section) => {
    const onPredictionPermalink = window.location.pathname.replace(/\/+$/, '') === '/prediction-markets'
    if (id === 'prediction-launchpad') {
      if (!onPredictionPermalink) window.history.pushState(window.history.state, '', '/prediction-markets')
    } else if (onPredictionPermalink) {
      window.history.pushState(window.history.state, '', `/#${id}`)
    } else if (window.location.hash !== `#${id}`) {
      window.location.hash = id
    }
    setRouteHash(`#${id}`)
    setAskOpen(false)
    setMenuOpen(false)
    setMobileNav(false)
  }
  const openWalletFromPortfolio = (action: PortfolioWalletAction) => {
    portfolioWalletAction.current = action
    setOpenOnDeviceTools(action === 'create')
    changeSection('wallet')
  }
  const openBotPrivateBalance = () => {
    setOpenPrivateBalance(true)
    changeSection('wallet')
  }
  const openTradeDesk = (venue: TradeVenue) => {
    setExternalPair(null)
    setJupiterPair(null)
    setEvmPair(null)
    setExternalLeg(null)
    setTradeMode('market')
    setBuyEntry(false)
    setRoutedToken(undefined)
    setTradeVenue(venue)
    changeSection('trade')
  }
  const openRoutedSwap = (mint: string, side: 'buy' | 'sell', draft?: Pick<RoutedSwapToken, 'amount' | 'slippageMode' | 'slippageBps'>) => {
    setExternalPair(null)
    setJupiterPair(null)
    setExternalLeg(null)
    setTradeMode('market')
    setBuyEntry(false)
    tradeWalletReturnDraft = undefined
    setRoutedToken({ mint, side, ...draft })
    setTradeVenue('jupiter')
    changeSection('trade')
  }
  function openMarketPair(pair: MarketPair) {
    const route = localMarketRoute(pair)
    if (route === 'jupiter') {
      setExternalPair(null)
      setExternalLeg(null)
      setTradeMode('market')
      setBuyEntry(false)
      setRoutedToken(undefined)
      setJupiterPair(pair)
      setTradeVenue('jupiter')
      changeSection('trade')
    } else if (route === 'ethereum') {
      setEthereumDirection(pair.pay.address === NATIVE_ETH_ADDRESS ? 'ETH to USDC' : 'USDC to ETH')
      openTradeDesk('ethereum')
    } else if (pair.pay.chain === 'ethereum' && pair.receive.chain === 'ethereum') {
      openTradeDesk('evm-multichain')
      setEvmPair(pair)
    } else {
      openTradeDesk(pair.pay.chain === 'solana' ? 'jupiter' : 'ethereum')
      setExternalPair(pair)
    }
  }
  const enter = (destination?: Section) => {
    sessionStorage.setItem('pdao-entered', '1')
    if (destination || !entry) changeSection(destination ?? section)
    setWelcome(false)
  }
  const startHumanSignIn = (
    connection?: string,
    destination: SignInSection = 'overview',
  ) => {
    // A wallet sign-in must request its API audience up front. Otherwise the
    // post-login portfolio silently falls back to public RPC reads without
    // indexed token metadata and the protected quote routes need a second
    // silent authorization that can fail under MFA or a fresh browser session.
    const walletApiAccess = destination !== 'identity'
    if (authRequestInFlight.current || authLoading || (isAuthenticated && !walletApiAccess)) return
    if (authEnvironmentMismatch) { setToast('Secure sign-in is not configured for this release environment.'); return }
    if (!authEnabled) { setToast('Sign-in is unavailable in this release. You can continue with a wallet directly.'); return }
    authRequestInFlight.current = true
    const loginConnection = connection ?? (destination === 'identity' ? undefined : 'google-oauth2')
    void loginWithRedirect({
      authorizationParams: {
        ...(loginConnection ? { connection: loginConnection } : {}),
        ...(walletApiAccess ? { audience: CARD_API_AUDIENCE } : {}),
        ...(extensionRuntime ? { redirect_uri: extensionAuthRedirectUri() } : {}),
      },
      appState: { walletSection: destination, ...(destination === 'trade' ? { tradeVenue: selectedTradeVenue } : {}) },
      ...(nativeAuth ? { openUrl: openNativeAuthUrl } : {}),
      ...(extensionRuntime ? { openUrl: async (url: string) => { await finishManualSignIn(await openExtensionAuthUrl(url), handleRedirectCallback) } } : {}),
    }).catch(() => {
      authRequestInFlight.current = false
      setToast('Sign-in could not be completed. Please choose one sign-in method and try again.')
    })
  }
  const startEmbeddedWallet = async () => {
    const sessions = walletSessions.current
    if (!sessions || embeddedPending.current || embeddedWalletBusy) return
    embeddedPending.current = true
    setEmbeddedWalletBusy(true)
    setConnectionAttempts(current => ({ ...current, embedded: { state: 'pending' } }))
    let failure: string | undefined
    try {
      const wallets = await connectEmbeddedWallet()
      if (walletSessions.current !== sessions) return
      const replaceEmbedded = (next: ConnectedExternalWallet[]) => {
        sessions.removeMatching(wallet => wallet.id.startsWith('embedded:'))
        next.forEach(wallet => sessions.add(wallet))
      }
      embeddedCleanup.current?.()
      embeddedCleanup.current = subscribeToEmbeddedWalletChanges(replaceEmbedded, wallets)
      replaceEmbedded(wallets)
      enter('wallet')
      setToast('Embedded wallet connected. Transactions still require your explicit approval.')
    } catch (error) {
      if (walletSessions.current === sessions) {
        failure = embeddedWalletErrorMessage(error)
      }
    } finally {
      embeddedPending.current = false
      if (walletSessions.current === sessions) {
        setEmbeddedWalletBusy(false)
        setConnectionAttempts(current => ({ ...current, embedded: failure ? { state: 'failed', message: failure } : undefined }))
      }
    }
  }
  const canFloatAsk = section !== 'ask'

  if (welcome) {
    const enterOnDeviceWallets = (action: 'create' | 'restore') => {
      welcomeWalletAction.current = action
      setOpenOnDeviceTools(true)
      enter('wallet')
    }
    return <Welcome
      onEnter={() => enter()}
      onGoogle={() => startHumanSignIn('google-oauth2')}
      onCreateWallet={() => enterOnDeviceWallets('create')}
      onRestoreWallet={() => enterOnDeviceWallets('restore')}
      onConnectWeb3={() => enter('wallet')}
      onExplorePayments={() => { sessionStorage.setItem('pdao-open-direct-payment', '1'); enter('payments') }}
      onOpenHelp={(topic) => { setWelcome(false); window.location.hash = `help?${topic}`; setRouteHash(`#help?${topic}`) }}
    />
  }

  const toggleSidebar = () => setSidebarCollapsed(current => {
    const next = !current
    localStorage.setItem('pdao-sidebar-collapsed', String(next))
    return next
  })
  const renderNavigationItem = (item: (typeof navItems)[number], showGroup = true) => <div key={item.id}>
    {showGroup && item.group && <span className="nav-group">{item.group}</span>}
    <button className={`nav-link ${section === item.id ? 'active' : ''}`} aria-label={item.label} aria-current={section === item.id ? 'page' : undefined} title={sidebarCollapsed ? item.label : undefined} onClick={() => {
      changeSection(item.id)
      if (mobileNav) window.requestAnimationFrame(() => document.getElementById('main-content')?.focus())
    }}><span className="nav-glyph"><item.icon size={18} strokeWidth={1.75} /></span><span>{item.label}</span></button>
  </div>
  const moreNavigationActive = moreNavItems.some(item => item.id === section)

  return <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}
    onPointerMove={trackSpatialPointer} onPointerOut={resetSpatialPointer}
    onPointerLeave={event => {
      event.currentTarget.style.setProperty('--water-x', '72%')
      event.currentTarget.style.setProperty('--water-y', '38%')
    }}>
    <a className="skip-link" href="#main-content" tabIndex={mobileNav ? -1 : undefined} onClick={event => { event.preventDefault(); document.getElementById('main-content')?.focus() }}>Skip to main content</a>
    <aside id="wallet-navigation" className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}
      role={mobileNav ? 'dialog' : undefined} aria-modal={mobileNav || undefined} aria-label={mobileNav ? 'Main navigation' : undefined}
      onKeyDown={event => {
        if (!mobileNav || event.key !== 'Tab') return
        const first = navigationClose.current
        const last = event.currentTarget.querySelector<HTMLAnchorElement>('.help-link')
        if (event.shiftKey ? event.target !== first : event.target !== last) return
        event.preventDefault()
        const destination = event.shiftKey ? last : first
        destination?.focus()
      }}>
      <div className="sidebar-brand"><BrandLockup size={39} detail="Wallet" /><button ref={navigationClose} className="icon-button sidebar-close" aria-label="Close navigation" onClick={closeNavigation}><X size={18} /></button></div>
      <div className="workspace-select"><span className="workspace-avatar" aria-hidden="true"><Layers size={17} /></span><span className="workspace-label"><b>Personal workspace</b><small>Self-custody account</small></span></div>
      <nav className="primary-nav" aria-label="Main navigation">
        <span className="nav-group">Everyday</span>
        {primaryNavItems.map(item => renderNavigationItem(item, false))}
        <details className="nav-more" open={moreNavigationActive || undefined}>
          <summary className={`nav-more-trigger ${moreNavigationActive ? 'active' : ''}`} aria-label="More services" title={sidebarCollapsed ? 'More services' : undefined}>
            <span className="nav-glyph"><Network size={18} strokeWidth={1.75} /></span>
            <span className="nav-more-label">More services</span>
            <ChevronDown className="nav-more-chevron" size={15} aria-hidden="true" />
          </summary>
          <div className="nav-more-items">{moreNavItems.map(item => renderNavigationItem(item))}</div>
        </details>
      </nav>
      <div className="sidebar-bottom"><div className="privacy-card"><span className="privacy-emblem"><Fingerprint size={25} /></span><div><b>Private by design</b><p>Your assets. Your decisions.</p></div><ArrowUpRight size={16} /></div><button type="button" className="help-link ecosystem-help" aria-controls="ecosystem-resources" onClick={() => {
        if (mobileNav) closeNavigation()
        window.requestAnimationFrame(() => {
          const resources = ecosystemResources.current
          if (!resources) return
          resources.open = true
          resources.querySelector('summary')?.focus()
        })
      }}><CircleHelp size={16} aria-hidden="true" /><span>Help &amp; support</span></button></div>
    </aside>
    {mobileNav && <button className="scrim" aria-label="Close navigation" tabIndex={-1} onClick={closeNavigation} />}

    <main id="main-content" tabIndex={-1} className="main-area" inert={mobileNav}>
      <header className="topbar">
        <button ref={navigationTrigger} className="icon-button mobile-menu" aria-label="Open navigation" aria-expanded={mobileNav} aria-controls="wallet-navigation" onClick={() => { setMenuOpen(false); setMobileNav(true) }}><Menu size={20} /></button>
        <div className="breadcrumb"><span className="compact-brand"><Mark size={24} /></span><span>Workspace</span><span className="crumb-slash">/</span><b>{navItems.find(item => item.id === section)?.label}</b></div>
        <div className="topbar-actions"><span className="network-pill"><i aria-hidden="true" /> MAINNET</span><button className="account-button" onClick={() => {
          if (isAuthenticated) void logout({
            logoutParams: { returnTo: nativeAuth ? nativeRedirectUri : extensionRuntime ? extensionAuthRedirectUri('') : `${window.location.origin}${import.meta.env.BASE_URL}` },
            ...(nativeAuth ? { openUrl: async (url: string) => { await Browser.open({ url, windowName: '_self' }) } } : {}),
            ...(extensionRuntime ? { openUrl: async (url: string) => { await openExtensionAuthUrl(url, '') } } : {}),
          })
          else if (authEnabled) setWelcome(true)
          else if (authEnvironmentMismatch) setToast('Secure sign-in is not configured for this release environment. You can still connect a wallet directly.')
          else { changeSection('wallet'); setToast('Connect any available wallet directly. An account sign-in is not required.') }
        }}><span className="account-dot" aria-hidden="true">{isAuthenticated && user?.name ? user.name.slice(0, 1) : <UserRound size={15} />}</span><span>{authLoading ? 'Loading…' : isAuthenticated ? (user?.name ?? 'Account') : 'Sign in'}</span></button></div>
      </header>
      <ChristmasSwapOffer />
      {section !== 'overview' && section !== 'ask' && section !== 'trade' && section !== 'payments' && <MarketTicker prices={prices} state={priceState} refresh={refreshPrices} />}
      <div className={`content-wrap${section === 'trade' ? ' swap-workspace' : ''}${section === 'payments' ? ' payments-workspace' : ''}`}>
        <WalletConnectDappAccess visible={section === 'wallet'} projectId={window.PDAO_CONFIG.walletConnect?.projectId}
          initialUri={walletConnectRedirect.uri ?? (entry?.kind === 'walletconnect-pairing' ? entry.uri : undefined)} onToast={setToast} />
        <ChromeWalletApiAccess />
        <div className="page-heading"><div>{currentMeta.eyebrow && <div className="eyebrow"><span className="eyebrow-dot" />{currentMeta.eyebrow}</div>}<h1>{currentMeta.title}</h1>{currentMeta.subtitle && <p>{currentMeta.subtitle}</p>}</div><div className="heading-utilities"><button className="icon-button quiet-button" aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} onClick={toggleSidebar}><PanelLeftClose className={sidebarCollapsed ? 'sidebar-icon-collapsed' : ''} size={18} /></button></div></div>
        <div className={`workspace-stage workspace-stage-${section}`}>
        {section === 'overview' && <Overview prices={prices} priceState={priceState} connectedWallets={connectedWallets} onNavigate={id => id === 'trade' ? openTradeDesk('jupiter') : changeSection(id)} onOpenWallet={openWalletFromPortfolio} onSignIn={() => startHumanSignIn('google-oauth2')} onBuy={(chain?: 'solana' | 'ethereum') => {
          tradeWalletReturnDraft = undefined
          if (chain === 'ethereum') {
            setEthereumDirection('USDC to ETH')
            openTradeDesk('ethereum')
          } else {
            openTradeDesk('jupiter')
            setBuyEntry(true)
          }
        }} refresh={refreshPrices} marketWatchlist={marketWatchlist} refreshNonce={portfolioRefreshNonce} />}
        {section === 'markets' && <Markets prices={prices} state={priceState} refresh={refreshPrices} marketWatchlist={marketWatchlist} onOpenRoutedSwap={openRoutedSwap} />}
        {section === 'prediction-launchpad' && <PredictionRoomsPreview />}
        {invalidEntry && <section className="card-surface">
          <p role="alert" className="form-error">{entry.reason}</p>
          <button type="button" className="button-secondary" onClick={() => changeSection(section)}>
            Open {section === 'trade' ? 'Trade' : section === 'wallet' ? 'Wallets' : 'Payments'}
          </button>
        </section>}
        {section === 'trade' && !invalidEntry && <>
          <div className="swap-toolbar">
            <nav className="swap-modes" aria-label="Order type">
              <button type="button" aria-pressed={tradeMode === 'market'} onClick={() => setTradeMode('market')}>Market</button>
              <button type="button" aria-pressed={tradeMode === 'limit'} onClick={() => setTradeMode('limit')}>Limit</button>
            </nav>
            {tradeMode === 'market' && <TradeRouteMenu venue={tradeVenue} onChange={openTradeDesk} />}
          </div>
          <Suspense fallback={<p role="status">Opening trading desk…</p>}>
            {tradeMode === 'limit' ? <SwapLimitDesk /> : externalPair ? <>
              <ExternalMarketPair pay={externalPair.pay} receive={externalPair.receive} onPick={setExternalLeg}
                onFlip={() => setExternalPair({ pay: externalPair.receive, receive: externalPair.pay })} />
              {externalLeg && <TradeTokenPicker title={`Select token to ${externalLeg}`} chains={['solana','ethereum']}
                onClose={() => setExternalLeg(null)} onSelect={token => openMarketPair(selectMarketLeg(externalPair, externalLeg, token))} />}
            </> : <>
            {tradeVenue === 'jupiter' && <Trade key={`${user?.sub ?? 'guest'}-${entry ? routeHash : `${routedToken?.mint ?? ''}-${routedToken?.side ?? ''}-${jupiterPair ? `${jupiterPair.pay.address}:${jupiterPair.receive.address}` : 'default'}`}`} initialToken={entry?.kind === 'jupiter' ? entry : routedToken} initialPair={jupiterPair ?? undefined} pickReceiveOnEntry={buyEntry} onPickerOpened={() => setBuyEntry(false)} onMarketPair={openMarketPair}
              prices={prices} priceState={priceState} connectedWallets={connectedWallets} onNavigate={changeSection} onToast={setToast}
              onSignInForVoice={authEnabled ? () => startHumanSignIn(undefined, 'trade') : undefined}
              onAuthorizeTrade={authEnabled ? () => startHumanSignIn('google-oauth2', 'trade') : undefined} />}
            {tradeVenue === 'pump' && <PumpTradeDesk key={user?.sub ?? 'guest'} connectedWallets={connectedWallets}
                onOpenWallets={() => changeSection('wallet')} onReviewQuote={reviewLaunchQuote} onOpenRoutedSwap={openRoutedSwap}
                onSignIn={authEnabled ? () => startHumanSignIn(undefined, 'trade') : undefined} />}
            {tradeVenue === 'ethereum' && <EthereumSwapDesk key={`${user?.sub ?? 'guest'}-${entry ? routeHash : ''}`} accountScope={user?.sub ?? 'guest'}
                initialDirection={entry?.kind === 'ethereum' ? entry.direction : ethereumDirection}
                initialAmount={entry?.kind === 'ethereum' ? entry.amount : undefined} onExternalPair={(pay, receive) => openMarketPair({ pay, receive })}
                connectedWallets={connectedWallets} onOpenWallets={() => changeSection('wallet')}
                onSignIn={authEnabled ? () => startHumanSignIn(undefined, 'trade') : undefined} />}
            {tradeVenue === 'evm-multichain' && <LifiEvmDesk key={`${user?.sub ?? 'guest'}-${tradeVenue}-${evmPair ? `${evmPair.pay.address}:${evmPair.receive.address}` : 'default'}`} initialPair={evmPair ?? undefined}
                connectedWallets={connectedWallets} onOpenWallets={() => changeSection('wallet')}
                onRefreshBalances={() => setPortfolioRefreshNonce(value => value + 1)}
                onSignIn={authEnabled ? () => startHumanSignIn(undefined, 'trade') : undefined} />}
            {tradeVenue === 'bridge-usdc' && <CrossChainDesk key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'}
                connectedWallets={connectedWallets} onOpenWallets={() => changeSection('wallet')} />}
            {tradeVenue === 'cross-swap' && <CrossChainSwap key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'} />}
            </>}
          </Suspense>
        </>}
        {section === 'alpha' && <Alpha prices={prices} state={priceState} onNavigate={changeSection} />}
        {section === 'exchange' && <Exchange key={user?.sub ?? 'guest'} accountScope={isAuthenticated ? user?.sub ?? 'guest' : 'guest'}
          connectedWallets={connectedWallets} onOpenWallets={() => changeSection('wallet')} services={filteredServices} totals={catalogCounts(services)}
          state={serviceState} query={query} setQuery={setQuery} category={category} setCategory={setCategory}
          refresh={refreshServices} onOpenPayments={() => changeSection('payments')} />}
        {section === 'wallet' && !invalidEntry && <>
        {Capacitor.getPlatform() === 'android' && <Suspense fallback={null}><NativeDappBrowserWorkspace /></Suspense>}
        <Wallets
          initialSendDraft={entry?.kind === 'send' ? entry.draft : undefined}
          onToast={setToast} standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets}
          onViewBalances={() => changeSection('overview')}
          connectionAttempts={connectionAttempts} mobileWalletSetup={mobileWalletSetup} mobileWalletSetupError={mobileWalletSetupError} extensionRuntime={extensionRuntime}
          accountScope={signingAccountScope} onRemoteSession={adoptRemoteSession}
          openOnDeviceTools={openOnDeviceTools}
          openPrivateBalance={openPrivateBalance}
          onSignInForImport={authEnabled ? () => startHumanSignIn(undefined, 'wallet') : undefined}
          onConnectSolana={connectStandard} onConnectEvm={connectEvm} onConnectEmbedded={() => void startEmbeddedWallet()}
          onDisconnectExternal={disconnectExternal} onRescanWallets={rescanWalletProviders}
        />
        </>}
        {section === 'bots' && <BotsWorkspace key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'} connectedWallets={connectedWallets} prices={prices} catalog={botCatalog} onToast={setToast} onNavigate={changeSection} onOpenTradeDesk={openTradeDesk} onOpenPrivateBalance={openBotPrivateBalance} onAuthorizePlans={authEnabled ? () => startHumanSignIn(undefined, 'bots') : undefined} />}
        {section === 'payments' && !invalidEntry && <Payments key={`${user?.sub ?? 'guest'}-${entry ? routeHash : ''}`} initialIntent={entry?.kind === 'payment' ? entry.intent : undefined} services={services} catalogState={serviceState} onRefreshCatalog={refreshServices} onToast={setToast} onNavigate={changeSection} connectedWallets={connectedWallets} />}
        {section === 'cards' && <CardEarlyAccess key={user?.sub ?? 'guest'} signIn={() => startHumanSignIn(undefined, 'cards')} authEnabled={authEnabled} />}
        {section === 'identity' && <Identity dockConfigured={authEnabled && Boolean(authConfig.dockConnection)} onDockLogin={() => {
          if (authEnvironmentMismatch) { setToast('Dock sign-in is unavailable until production identity is configured.'); return }
          if (authEnabled && authConfig.dockConnection) startHumanSignIn(authConfig.dockConnection, 'identity')
        }} />}
        {section === 'settings' && <SettingsPage
          authenticated={isAuthenticated}
          connectedWalletCount={connectedWallets.length}
          onNavigate={changeSection}
          onAccountAction={() => {
            if (isAuthenticated) void logout({
              logoutParams: { returnTo: nativeAuth ? nativeRedirectUri : extensionRuntime ? extensionAuthRedirectUri('') : `${window.location.origin}${import.meta.env.BASE_URL}` },
              ...(nativeAuth ? { openUrl: async (url: string) => { await Browser.open({ url, windowName: '_self' }) } } : {}),
              ...(extensionRuntime ? { openUrl: async (url: string) => { await openExtensionAuthUrl(url, '') } } : {}),
            })
            else if (authEnabled) setWelcome(true)
            else if (authEnvironmentMismatch) setToast('Secure sign-in is not configured for this release environment. You can still connect a wallet directly.')
            else { changeSection('wallet'); setToast('Connect any available wallet directly. An account sign-in is not required.') }
          }}
        />}
        {section === 'help' && <HelpCenter />}
        <div hidden={section !== 'ask' && !(canFloatAsk && askOpen)}
          className={section === 'ask' ? 'ask-full' : 'ask-popover'}
          id="pdao-assistant" aria-label="PDAO Agent">
          {section !== 'ask' && <div className="ask-popover-bar">
            <button onClick={() => changeSection('ask')}>Open PDAO Agent <ArrowUpRight size={15}/></button>
            <button aria-label="Close PDAO Agent" onClick={() => { setAskOpen(false); askTrigger.current?.focus() }}><X size={16}/></button>
          </div>}
          <Ask key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'} sectionLabel={navItems.find(item => item.id === section)!.label}
            services={services} compact={section !== 'ask'} open={askOpen && canFloatAsk} onOpenTradeDesk={() => openTradeDesk('pump')} onAuthorizePlans={authEnabled ? () => startHumanSignIn(undefined, 'ask') : undefined} />
        </div>
        <EcosystemResources detailsRef={ecosystemResources} />
        </div>
        <footer className="page-footer"><span>PDAO Wallet <span className="footer-dot">·</span> Private by design <span className="footer-dot">·</span> <a href="#help?terms">Terms</a> <span className="footer-dot">·</span> <a href="#help?privacy">Privacy</a></span></footer>
      </div>
    </main>
    <nav className="mobile-tabs" aria-label="Quick navigation" inert={mobileNav}>
      {(['overview', 'markets', 'ask', 'trade', 'wallet'] as const).map(id => {
        const item = navItems.find(nav => nav.id === id)!
        return <button key={id} className={section === id ? 'selected' : ''} aria-label={item.label}
          aria-current={section === id ? 'page' : undefined} onClick={() => changeSection(id)}>
          {id === 'ask' ? <span className="mobile-ask-mark" aria-hidden="true"><AgentAvatar size={26} /></span>
            : <item.icon size={19} strokeWidth={1.75} aria-hidden="true" />}
          <span>{item.label}</span>
        </button>
      })}
    </nav>
    {menuOpen && <nav className="floating-menu" aria-label="Quick navigation"><div className="floating-menu-heading"><b>Go to</b><kbd>ESC</kbd></div>{navItems.map(item => <button key={item.id} onClick={() => { changeSection(item.id); setMenuOpen(false) }}><item.icon size={15} /><span>{item.label}</span></button>)}</nav>}
    {toast && <div className="toast" role="status" aria-live="polite"><span className="toast-mark"><Mark size={20} /></span>{toast}<button aria-label="Dismiss" inert={mobileNav} onClick={() => setToast('')}><X size={15} /></button></div>}
    {canFloatAsk && <button ref={askTrigger} className="ask-trigger" aria-expanded={askOpen} aria-controls="pdao-assistant" inert={mobileNav} onClick={() => { setMenuOpen(false); setAskOpen(!askOpen) }}><AgentAvatar size={24} /> PDAO Agent</button>}
    <button className="shortcut-trigger" aria-label="Open quick navigation" aria-expanded={menuOpen} inert={mobileNav} title="Quick navigation · Ctrl/⌘ K" onClick={() => setMenuOpen(open => !open)}><Command size={15} /></button>
    {featured && <span className="sr-only">Solana USD price {marketPriceText(featured)}. {marketStatusLabel(featured.status)}</span>}
  </div>
}

function Identity({ dockConfigured, onDockLogin }: { dockConfigured: boolean; onDockLogin: () => void }) {
  const persona = window.PDAO_CONFIG.persona
  const [personaState, setPersonaState] = useState<{ inquiryId: string; status: string } | null>(null)
  const [ready, setReady] = useState(false)
  const canStartPersona = Boolean(persona.templateId && persona.environmentId)

  return <div className="identity-layout">
    <section className="identity-hero card-surface">
      <div className="identity-orbit"><div /><div /><span><Fingerprint size={31} /></span></div>
      <div><span className="small-label">PRIVATE, USER-CHOSEN IDENTITY</span><h2>Proof without a heavier footprint.</h2><p>Keep everyday wallet use open. Bring a verified credential only when the service or account flow you choose asks for one.</p>
        <div className="identity-pills"><span><ShieldCheck size={14} /> You choose when</span><span><LockKeyhole size={14} /> Wallet keys stay local</span></div>
      </div>
    </section>
    <div className="identity-provider-grid">
      <section className="identity-provider card-surface">
        <div className="identity-provider-head"><span className="identity-provider-icon persona-icon">P</span><span className="service-live"><i /> PERSONA</span></div>
        <h3>Identity verification</h3><p>Start a Persona inquiry for individual or business verification. It opens only when you choose it.</p>
        {personaState ? <div className="identity-result"><span className="status-light live" /> Inquiry {personaState.status.replaceAll('_', ' ')}<code>{personaState.inquiryId}</code><small>Persona’s inquiry status is shown as returned; this app does not convert completion into approval.</small></div> : canStartPersona ? <div className="persona-frame-wrap">{!ready && <div className="persona-loading"><Fingerprint size={20} /> Preparing your private inquiry…</div>}<Suspense fallback={<div className="persona-loading"><Fingerprint size={20} /> Preparing your private inquiry…</div>}><PersonaReact templateId={persona.templateId} environmentId={persona.environmentId} onReady={() => setReady(true)} onComplete={({ inquiryId, status }) => setPersonaState({ inquiryId, status })} onCancel={() => setReady(false)} /></Suspense></div> : <div className="identity-configure"><span className="status-light" /><div><b>Persona is ready to connect</b><small>Set the public inquiry template and environment IDs in runtime configuration to launch your published Persona flow.</small></div></div>}
        <div className="identity-provider-foot"><ShieldCheck size={14} /> Verification is an optional service choice, not a wallet-access requirement.</div>
      </section>
      <section className="identity-provider card-surface">
        <div className="identity-provider-head"><span className="identity-provider-icon dock-icon">D</span><span className={`service-live ${dockConfigured ? '' : 'identity-muted'}`}><i /> {dockConfigured ? 'DID SIGN-IN' : 'NOT CONFIGURED'}</span></div>
        <h3>Dock Web3 ID</h3><p>Sign in with a DID from Dock Wallet and return after you approve the credential.</p>
        <div className="dock-flow"><span>01</span><div><b>Choose Dock in sign-in</b><small>Continue to the secure sign-in page.</small></div><ArrowRight size={15} /><span>02</span><div><b>Approve with your Dock Wallet</b><small>Scan the QR and approve the DID credential in Dock.</small></div></div>
        <button className="button-primary identity-action" disabled={!dockConfigured} onClick={onDockLogin}><Fingerprint size={16} /> Continue with Dock Web3 ID <ArrowUpRight size={15} /></button>
        <div className="identity-provider-foot"><ShieldCheck size={14} /> DID sign-in shares a verifiable credential; it does not expose the wallet recovery phrase.</div>
      </section>
    </div>
  </div>
}

function Welcome({ onEnter, onGoogle, onCreateWallet, onRestoreWallet, onConnectWeb3, onExplorePayments, onOpenHelp }: { onEnter: () => void; onGoogle: () => void; onCreateWallet: () => void; onRestoreWallet: () => void; onConnectWeb3: () => void; onExplorePayments: () => void; onOpenHelp: (topic: 'privacy' | 'terms') => void }) {
  return <main className="welcome-screen pdao-entry-page">
    <header className="pdao-entry-top">
      <div className="welcome-brand"><BrandLockup size={38} detail="Wallet" /></div>
      <a className="pdao-entry-store-link pdao-entry-store-link--hero" href={SOLANA_DAPP_STORE_URI}>
        <img src={`${import.meta.env.BASE_URL}assets/solana-dapp-store-badge-white.svg`} alt="Get it on the Solana dApp Store" />
      </a>
    </header>
    <ChristmasSwapOffer />
    <section className="pdao-entry-grid" aria-labelledby="wallet-entry-title">
      <div className="pdao-entry-copy">
        <span className="pdao-entry-eyebrow">SELF-CUSTODY · PDAO UTILITY BUILT IN</span>
        <h1 id="wallet-entry-title">Your wallet.<br /><em>Put PDAO to work.</em></h1>
        <p>Explore Solana and Ethereum, then use PDAO for direct Solana payments. Review the recipient, fee and network cost before approving with your wallet.</p>
        <div className="pdao-entry-actions">
          <button className="pdao-entry-primary" type="button" onClick={onConnectWeb3}><Wallet size={17} /> Connect wallet <ArrowRight size={16} /></button>
          <button className="pdao-entry-google" type="button" onClick={onGoogle}><span className="wallet-google-initial" aria-hidden="true">G</span> Continue with Google</button>
          <div className="pdao-entry-local" role="group" aria-label="On-device wallet actions">
            <button type="button" onClick={onCreateWallet}><KeyRound size={15} /> Create wallet</button>
            <button type="button" onClick={onRestoreWallet}><RotateCcw size={15} /> Import wallet</button>
          </div>
          <button className="pdao-entry-guest" type="button" onClick={onEnter}>Continue without signing in <ArrowRight size={14} /></button>
        </div>
        <section className="pdao-entry-utility" aria-labelledby="pdao-entry-utility-title">
          <span className="pdao-entry-download-eyebrow">$PDAO · BUILT FOR REAL USE</span>
          <h2 id="pdao-entry-utility-title">A core wallet payment option with PDAO built in.</h2>
          <p>Put PDAO to work in a core wallet feature: pay a Solana address directly. Before approval, review the recipient, payment amount, disclosed 10% platform fee, total and estimated SOL network cost together.</p>
          <p className="pdao-entry-commercial-note">PDAO has a visible, customer-facing job in the product: customers can choose it at checkout for a direct Solana payment, review the complete cost, and approve with their wallet. That gives the token a clear, usable role and gives PDAO Wallet a distinctive payment experience.</p>
          <div className="pdao-entry-utility-points" aria-label="PDAO payment benefits">
            <span>Use PDAO in Payments</span><span>Fee shown upfront</span><span>You approve</span>
          </div>
          <button className="pdao-entry-payment-cta" type="button" onClick={onExplorePayments}>Open direct Solana payment <ArrowRight size={14} aria-hidden="true" /></button>
          <p className="pdao-entry-holder-note">PDAO has a practical transactional role in the product, while remaining optional alongside SOL, USDC and USDT. Eligible holders may separately qualify for first-party service credits and discounts under the published balance-history rules and exclusions.</p>
          <a className="pdao-entry-utility-link" href={`${import.meta.env.BASE_URL}pdao-token.html`}>How PDAO works in the wallet <ArrowUpRight size={13} aria-hidden="true" /></a>
          <a className="pdao-entry-utility-link" href={`${import.meta.env.BASE_URL}pdao-wallet-whitepaper.html`}>Read the PDAO utility whitepaper <ArrowUpRight size={13} aria-hidden="true" /></a>
          <a className="pdao-entry-utility-link" href="https://agents.pdaowallet.com/holder-benefits" target="_blank" rel="noopener noreferrer">View PDAO holder benefits <ArrowUpRight size={13} aria-hidden="true" /></a>
        </section>
        <section className="pdao-entry-download" aria-labelledby="pdao-entry-download-title">
          <div className="pdao-entry-download-copy">
            <span className="pdao-entry-download-eyebrow pdao-entry-store-eyebrow"><img src={`${import.meta.env.BASE_URL}assets/solana-dapp-store-icon.svg`} alt="" width="18" height="18" /> PDAO WALLET FOR SEEKER</span>
            <h2 id="pdao-entry-download-title">Take PDAO Wallet with you.</h2>
            <p>Get the Android app from the Solana dApp Store.</p>
          </div>
          <a className="pdao-entry-store-link pdao-entry-store-link--download" href={SOLANA_DAPP_STORE_URI}>
            <img src={`${import.meta.env.BASE_URL}assets/solana-dapp-store-badge-white.svg`} alt="Get it on the Solana dApp Store" />
          </a>
          <small className="pdao-entry-download-note">Opens in the Solana dApp Store on Seeker devices. Desktop visitors can continue using this web wallet.</small>
        </section>
      </div>
    </section>
    <footer className="pdao-entry-footer">
      <span><a href="#help?privacy" onClick={event => { event.preventDefault(); onOpenHelp('privacy') }}>Privacy</a><a href="#help?terms" onClick={event => { event.preventDefault(); onOpenHelp('terms') }}>Terms</a></span>
    </footer>
  </main>
}

function marketPriceText(coin: Market) {
  return coin.priceUsd === null ? '—' : formatUsdPrice(coin.priceUsd)
}
function changeText(change: number | null) {
  return change === null ? '—' : `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`
}
function marketTime(at: number) {
  return <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time>
}
function MarketPriceDetails({ coin }: { coin: Market }) {
  const latestObservation = coin.sources.reduce<number | null>((latest, source) =>
    source.observedAt === null ? latest : latest === null ? source.observedAt : Math.max(latest, source.observedAt), null)
  return <details className="market-price-evidence"><summary aria-label={`${coin.name} USD price details`}>
    <b>{marketPriceText(coin)}</b><small>{marketStatusLabel(coin.status)}</small>
  </summary><div>
    {latestObservation !== null && <p>Price updated · {marketTime(latestObservation)}</p>}
    {coin.status === 'divergent' && <p>Market quotes differ by more than 5%. Review the latest price before trading.</p>}
    {coin.statsAt !== null && <p>Market data updated · {marketTime(coin.statsAt)}<br />Market cap {coin.marketCap === null ? '—' : money(coin.marketCap, 0)} · 24h volume {coin.volume === null ? '—' : money(coin.volume, 0)}</p>}
  </div></details>
}
function MarketTicker({ prices, state, refresh }: { prices: Market[]; state: string; refresh: () => void }) {
  return <div className="market-ticker"><div className="ticker-status"><span className={`status-light ${state === 'live' ? 'live' : ''}`} />{state === 'loading' ? 'UPDATING PRICES' : 'USD MARKETS'}</div>
    {prices.slice(0, 4).map(coin => <div className="ticker-coin" key={coin.id}>
      {coin.image && <img src={coin.image} alt="" />}<b>{coin.symbol}</b><span>{marketPriceText(coin)}</span><small>{marketStatusLabel(coin.status)}</small>
    </div>)}<button className="ticker-refresh" onClick={refresh}><RefreshCw size={14} /> Refresh</button></div>
}

function Overview({ prices, priceState, connectedWallets, onNavigate, onOpenWallet, onSignIn, onBuy, refresh, marketWatchlist, refreshNonce }: { prices: Market[]; priceState: string; connectedWallets: ConnectedExternalWallet[]; onNavigate: (s: Section) => void; onOpenWallet: (action: PortfolioWalletAction) => void; onSignIn: () => void; onBuy?: (network?: 'solana' | 'ethereum') => void; refresh: () => void; marketWatchlist: MarketWatchlist; refreshNonce: number }) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const portfolioToken = useCallback(
    (options: { authorizationParams: { audience: string } }) => getAccessTokenSilently(options),
    [getAccessTokenSilently],
  )
  const noPortfolioToken = useCallback(async () => undefined, [])
  const view = usePortfolioAccounts(connectedWallets)
  const { solana: solanaAddresses, ethereum: ethereumAddresses } = view
  const snapshot = view.selected?.snapshot
  const [balances, setBalances] = useState<PortfolioBalance[]>([])
  const [tokenSnapshot, setTokenSnapshot] = useState<(TokenSnapshot & { owner: string }) | null>(null)
  const [loadingTokens, setLoadingTokens] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [pageError, setPageError] = useState(false)
  const [balanceState, setBalanceState] = useState<'empty' | 'loading' | 'live' | 'partial' | 'unavailable'>('loading')
  const [observed, setObserved] = useState('')
  const addressKey = [...solanaAddresses.map(address => `sol:${address}`), ...ethereumAddresses.map(address => `eth:${address}`)].sort().join('|')
  const balanceRead = useRef(0)
  const priceRead = useRef<AbortController | null>(null)
  const portfolioRefreshBusy = useRef(false)
  const portfolioRefreshStartedAt = useRef(0)
  const refreshPortfolioRef = useRef<() => void>(() => {})
  const [, updatePortfolioClock] = useState(0)
  useEffect(() => {
    if (!addressKey) return
    const timer = window.setInterval(() => updatePortfolioClock(t => t + 1), 10_000)
    return () => clearInterval(timer)
  }, [addressKey])
  const [observedOwner, setObservedOwner] = useState('')
  const refreshBalances = async () => {
    const request = ++balanceRead.current
    priceRead.current?.abort()
    const controller = new AbortController()
    priceRead.current = controller
    setLoadingMore(false); setPageError(false)
    if (!addressKey) {
      portfolioRefreshBusy.current = false
      setBalances([]); setTokenSnapshot(null); setBalanceState('empty'); setLoadingTokens(false); setObserved('')
      return
    }
    portfolioRefreshStartedAt.current = Date.now()
    portfolioRefreshBusy.current = true
    setBalanceState('loading')
    setLoadingTokens(true)
    const getMarketToken = isAuthenticated ? portfolioToken : noPortfolioToken
    try {
      let lastTokenSnapshot: TokenSnapshot | undefined
      await Promise.all([
      readPortfolioBalances({ solana: solanaAddresses, ethereum: ethereumAddresses }, getMarketToken, controller.signal).then(result => {
        if (request !== balanceRead.current) return
        setObservedOwner(addressKey)
        setBalances(result)
        setObserved(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
        setBalanceState(result.some(item => item.amount !== null) ? result.some(item => item.error) ? 'partial' : 'live' : 'unavailable')
      }).catch(() => {
        if (request !== balanceRead.current) return
        setBalances([]); setObserved(''); setBalanceState('unavailable')
      }),
      (async () => {
        let snapshot = await readPortfolioTokens(solanaAddresses, ethereumAddresses, controller.signal, getMarketToken)
        lastTokenSnapshot = snapshot
        let pages = 0
        if (request === balanceRead.current) setTokenSnapshot({ ...snapshot, owner: addressKey })
        while (snapshot.loadMore && pages < 100) {
          setLoadingMore(true)
          snapshot = await snapshot.loadMore()
          lastTokenSnapshot = snapshot
          pages++
          if (request !== balanceRead.current) return
          setTokenSnapshot({ ...snapshot, owner: addressKey })
        }
        if (request === balanceRead.current && snapshot.loadMore) {
          setTokenSnapshot({
            ...snapshot,
            owner: addressKey,
            notes: [...snapshot.notes, 'Automatic token paging reached its safety limit. Use Load more to continue reading the remaining pages.'],
          })
        }
      })().catch(() => {
        if (request === balanceRead.current) {
          setTokenSnapshot(lastTokenSnapshot
            ? { ...lastTokenSnapshot, owner: addressKey, notes: [...lastTokenSnapshot.notes, 'Some token pages could not be read. Balances already retrieved are still shown.'] }
            : { owner: addressKey, observedAt: Date.now(), tokens: [], notes: ['Token balances are unavailable.'], complete: false })
        }
      }).finally(() => {
        if (request === balanceRead.current) {
          setLoadingTokens(false)
          setLoadingMore(false)
        }
      }),
      ])
    } finally {
      if (request === balanceRead.current) portfolioRefreshBusy.current = false
    }
  }
  refreshPortfolioRef.current = () => { void refreshBalances() }
  useEffect(() => { void refreshBalances(); return () => { ++balanceRead.current; priceRead.current?.abort() } }, [addressKey, refreshNonce, isAuthenticated])
  useEffect(() => {
    if (!addressKey) return
    const refreshIfDue = () => {
      if (document.visibilityState !== 'visible' || portfolioRefreshBusy.current ||
          Date.now() - portfolioRefreshStartedAt.current < 60_000) return
      refreshPortfolioRef.current()
    }
    const timer = window.setInterval(refreshIfDue, 60_000)
    window.addEventListener('focus', refreshIfDue)
    window.addEventListener('online', refreshIfDue)
    document.addEventListener('visibilitychange', refreshIfDue)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshIfDue)
      window.removeEventListener('online', refreshIfDue)
      document.removeEventListener('visibilitychange', refreshIfDue)
    }
  }, [addressKey])
  const currentTokens = tokenSnapshot?.owner === addressKey ? tokenSnapshot : null
  const loadMoreTokens = async () => {
    if (!currentTokens?.loadMore || loadingMore || loadingTokens) return
    const request = balanceRead.current
    setLoadingMore(true); setPageError(false)
    try {
      const snapshot = await currentTokens.loadMore()
      if (request === balanceRead.current) setTokenSnapshot({ ...snapshot, owner: addressKey })
    } catch {
      if (request === balanceRead.current) setPageError(true)
    } finally {
      if (request === balanceRead.current) setLoadingMore(false)
    }
  }
  const markets = new Map(prices.map(quote => [quote.id, quote]))
  const assets = (observedOwner === addressKey ? balances : []).map(entry => {
    const quote = markets.get(entry.symbol === 'SOL' ? 'solana' : entry.symbol === 'USDC' ? 'usd-coin' : 'ethereum')
    const fresh = freshPortfolioObservation(Date.parse(entry.observedAt))
    const usd = fresh ? marketHoldingUsd(entry.amount, quote) : null
    return { ...entry, usd, fresh, quote }
  })
  const tokens = (currentTokens?.tokens ?? []).map(token => valuePortfolioToken(token))
  const values = [...assets, ...tokens].map(asset => asset.usd)
  const hasKnownValue = values.some(usd => usd !== null)
  const totalValue = values.reduce<number>((sum, usd) => sum + (usd ?? 0), 0)
  const pricedCount = values.filter(usd => usd !== null).length
  const unpricedCount = values.length - pricedCount
  const tokensStale = currentTokens !== null && !freshPortfolioObservation(currentTokens.observedAt)
  const incomplete = view.unsupportedWallet || !currentTokens || tokensStale || currentTokens.notes.length > 0 || balanceState !== 'live' || loadingTokens || values.some(usd => usd === null)
  const canDisplayTotal = hasKnownValue && Number.isFinite(totalValue) && (totalValue > 0 || !incomplete)
  const displayedValue = canDisplayTotal ? formatUsdPrice(totalValue) : '—'
  const valueLabel = addressKey ? 'Estimated total' : 'Portfolio total'
  const addressCount = solanaAddresses.length + ethereumAddresses.length
  const balanceMessage = snapshot ? 'This account snapshot has no USD valuation.'
    : !addressKey && !view.hasWallet ? view.accounts.length ? 'Choose a read-only account to see its holdings.' : 'Connect a wallet to see your balances.'
    : !addressKey ? 'Portfolio balances are unavailable for this network.'
    : balanceState === 'loading' || loadingTokens ? 'Updating balances…'
    : balanceState === 'unavailable' && !tokens.length ? 'Network balances are unavailable.'
    : tokensStale || assets.some(asset => !asset.fresh) ? 'Balances are stale. Refresh to update the estimate.'
    : !hasKnownValue ? 'No fresh USD valuation is available.'
    : unpricedCount > 0 ? `Estimated total includes ${pricedCount} priced balances; ${unpricedCount} unpriced or unavailable balances are excluded.`
    : incomplete ? 'Estimate excludes unpriced or unavailable holdings.'
    : 'Estimated from live prices.'

  return <div className="portfolio-overview portfolio-home spatial-overview">
    <div className="spatial-overview-top">
      <section className="home-balance spatial-balance" aria-labelledby="portfolio-value-label">
        <div className="spatial-balance-copy">
          <div className="home-account-bar">
            <PortfolioAccountPicker view={view} />
            <button type="button" className="portfolio-refresh" aria-label="Refresh portfolio balances and market prices" title="Refresh balances and prices" onClick={() => { void refreshBalances(); refresh() }}><RefreshCw size={17} aria-hidden="true" /></button>
          </div>
          {addressKey && !snapshot && <PortfolioAccountScope view={view} />}
          <div className="spatial-status-pills" aria-label="Portfolio scope">
            <span className="spatial-status-pill"><span className="spatial-status-mark" />MAINNET</span>
            <span className="spatial-status-pill">{addressCount ? `${addressCount} ${addressCount === 1 ? 'address' : 'addresses'}` : 'No wallet connected'}</span>
          </div>
          <h2 id="portfolio-value-label">{valueLabel} <span>USD</span></h2>
          <div className="portfolio-value" dir="ltr" aria-label={canDisplayTotal ? undefined : `${valueLabel} unavailable`}>{incomplete && displayedValue !== '—' && <span>≈ </span>}{displayedValue}</div>
          <p className="portfolio-status" role="status">{balanceMessage}</p>
          <nav className="spatial-balance-actions" aria-label="Portfolio actions">
            <button type="button" className="spatial-primary-action" onClick={() => onNavigate('trade')}><ArrowLeftRight aria-hidden="true" />Swap</button>
            <button type="button" onClick={() => onOpenWallet('send')}><ArrowUpRight aria-hidden="true" />Send</button>
            <button type="button" onClick={() => onOpenWallet('receive')}><ArrowDownLeft aria-hidden="true" />Receive</button>
          </nav>
        </div>
        <SpatialTesseract />
      </section>
      <nav className="spatial-action-grid" aria-label="Wallet workspace">
        <button type="button" className="spatial-action-card spatial-action-buy" onClick={() => onBuy ? onBuy(view.network) : onNavigate('trade')}>
          <span className="spatial-action-icon"><CreditCard aria-hidden="true" /></span><span><b>Buy</b><small>Choose a supported route</small></span>
        </button>
        <button type="button" className="spatial-action-card spatial-action-private" onClick={() => onNavigate('payments')}>
          <span className="spatial-action-icon"><LockKeyhole aria-hidden="true" /></span><span><b>PrivatePAY</b><small>Review a payment</small></span>
        </button>
        <button type="button" className="spatial-action-card spatial-action-alpha" onClick={() => onNavigate('alpha')}>
          <span className="spatial-action-icon"><Radar aria-hidden="true" /></span><span><b>Alpha</b><small>Explore market signals</small></span>
        </button>
        <button type="button" className="spatial-action-card spatial-action-bots" onClick={() => onNavigate('bots')}>
          <span className="spatial-action-icon"><Bot aria-hidden="true" /></span><span><b>Bots</b><small>Review automation</small></span>
        </button>
      </nav>
    </div>
    {view.selected?.group === 'Read-only accounts' && <p className="home-read-only">Read-only account. Choose a signing wallet in Buy, Swap or Send.</p>}
    <div className="spatial-signal-grid">
      <section className="portfolio-ledger spatial-market-watch" aria-labelledby="portfolio-market-title">
        <header className="portfolio-ledger-head"><div><span className="spatial-section-kicker">MARKET PULSE</span><h2 id="portfolio-market-title">Market watch</h2></div><button onClick={() => onNavigate('markets')}>All markets<ArrowRight size={14} aria-hidden="true" /></button></header>
        {prices.length > 0 ? <div className="spatial-market-cards">
          {prices.slice(0, 3).map(coin => {
            const statsFresh = freshMarketTime(coin.statsAt)
            const change = statsFresh ? coin.change : null
            return <article className="spatial-market-card" key={coin.id}>
              <div className="spatial-market-card-head">{coin.image && <img src={coin.image} alt="" />}<span><b>{coin.name}</b><small>{coin.symbol} · {marketStatusLabel(coin.status)}</small></span>
                <Sparkline data={statsFresh ? coin.sparkline : undefined} positive={(change ?? 0) >= 0} />
              </div>
              <div className="spatial-market-card-value"><bdi>{marketPriceText(coin)}</bdi><span className={change === null ? '' : change >= 0 ? 'positive' : 'negative'}>{changeText(change)}</span></div>
              <button type="button" className="portfolio-watch-toggle" aria-label={`${marketWatchlist.watchlist.includes(coin.id) ? 'Remove' : 'Add'} ${coin.name} ${marketWatchlist.watchlist.includes(coin.id) ? 'from' : 'to'} watchlist`}
                aria-pressed={marketWatchlist.watchlist.includes(coin.id)} onClick={() => marketWatchlist.toggleWatch(coin.id)}>
                {marketWatchlist.watchlist.includes(coin.id) ? <span aria-hidden="true">★</span> : <Star size={15} aria-hidden="true" />}
              </button>
            </article>
          })}
        </div> : <div className="portfolio-feed-status"><span>{priceState === 'loading' ? 'Fetching prices…' : 'Market prices are unavailable.'}</span>{priceState !== 'loading' && <button onClick={refresh}>Try again</button>}</div>}
        <p className="spatial-data-caption">Price sources and timestamps are available in Markets.</p>
      </section>
      <NetworkHealth />
    </div>
    <div className="portfolio-ledgers spatial-token-area">
      <section className="portfolio-ledger home-tokens" aria-label="Balances by network">
        <header className="portfolio-ledger-head"><h2>Tokens <span className="portfolio-token-count">{tokens.length ? `${tokens.length} found` : ''}</span></h2>{snapshot ? <small>As of <time dateTime={snapshot.asOf}>{new Date(snapshot.asOf).toLocaleDateString(undefined, { timeZone: 'UTC' })}</time></small> : addressKey && observedOwner === addressKey && observed && <small>Checked {observed}</small>}</header>
        {snapshot ? <PortfolioSnapshotRows snapshot={snapshot} /> : !addressKey && <p className="home-empty-tokens">{view.selected || view.hasWallet ? 'Token balances are unavailable for this network.' : view.accounts.length ? 'Select an account above to view tokens.' : 'Your tokens will appear here.'}</p>}
        {addressKey && !isAuthenticated && <div className="portfolio-auth-prompt" role="note">
          <p>Guest mode shows native balances. Sign in to load verified Solana and EVM token balances with their metadata.</p>
          <button type="button" onClick={onSignIn}>Sign in with Google to load token balances</button>
        </div>}
        {assets.map(asset => <article className="portfolio-asset" key={asset.network}>
          <div className="portfolio-token-identity"><TokenArtwork image={asset.quote?.image || getCatalogTradeToken(asset.symbol === 'SOL' ? 'solana' : 'ethereum', asset.symbol === 'SOL' ? SOL_MINT : NATIVE_ETH_ADDRESS)?.image} label={asset.symbol} address={asset.network} /><div><b>{portfolioNetworkLabel(asset.network)}</b><small>Mainnet · {asset.checked}/{asset.addresses} read</small></div></div>
          <div className="portfolio-quantity"><b dir="ltr">{asset.usd !== null ? formatUsdPrice(asset.usd) : asset.amount === null ? '—' : `${asset.amount} ${asset.symbol}`}</b><small>{asset.amount === null ? 'Balance unavailable' : !asset.fresh ? 'Balance is stale' : asset.usd !== null ? `${asset.amount} ${asset.symbol}` : marketStatusLabel(asset.quote?.status ?? 'unavailable')}</small></div>
        </article>)}
        {tokens.some(token => token.streamflow) && <p className="portfolio-read-note">Streamflow amounts are included in the estimate when priced. They remain in their streams and are not spendable until withdrawn; an amount may already be claimable.</p>}
        {tokens.some(token => token.usd === null) && <p className="portfolio-read-note">Token balances without a current supported price are shown below and excluded from the USD total.</p>}
        {[false, true].flatMap(streamed => [true, false].map(priced => {
          const group = tokens.filter(token => Boolean(token.streamflow) === streamed && (token.usd !== null) === priced)
          if (!group.length) return null
          return <section key={`${streamed}:${priced}`} className="portfolio-token-group" aria-label={streamed ? 'Streamflow balances' : priced ? 'Priced wallet tokens' : 'Unpriced wallet tokens'}>
            <h3>{streamed ? (priced ? 'Streamflow balances' : 'Unpriced Streamflow balances') : (priced ? 'Priced tokens' : 'Unpriced tokens')}</h3>
            {group.map(token => {
              const officialAsset = getOfficialAsset(token.network, token.contract)
              return <details className="portfolio-token" key={`${token.network}:${token.owner}:${token.contract}:${token.streamflow ? 'streamflow' : 'wallet'}`}>
              <summary><span className="portfolio-token-identity"><TokenArtwork image={token.image} label={token.symbol ?? token.name} address={token.contract} /><span>
                <span className="portfolio-token-name"><b dir="auto">{token.name ?? token.symbol ?? `${token.contract.slice(0, 6)}…${token.contract.slice(-5)}`}</b>
                  {token.symbol && token.name && <span className="portfolio-token-symbol">{token.symbol}</span>}
                  {officialAsset && <span className="portfolio-official-badge" title={`Official ${officialAsset.authority} ${officialAsset.symbol} address`} aria-label={`Official ${officialAsset.authority} ${officialAsset.symbol}`}><ShieldCheck size={13} aria-hidden="true" />Official</span>}
                </span><small>{token.network === 'solana-mainnet' ? 'Solana' : portfolioNetworkLabel(token.network)}</small>
              </span></span>
                <span className="portfolio-quantity"><b dir="ltr">{token.amount === null ? '—' : `${token.amount}${token.symbol ? ` ${token.symbol}` : ''}`}</b><small>{token.usd !== null ? formatUsdPrice(token.usd) : !token.fresh ? 'Balance is out of date' : token.amount === null ? 'Amount unavailable' : token.marketPrice && !freshPortfolioObservation(token.marketPrice.observedAt) ? 'Price is out of date' : 'Value unavailable'}</small></span><ChevronDown size={14} aria-hidden="true" /></summary>
              <dl>{token.name && <><dt>Name</dt><dd dir="auto">{token.name}</dd></>}{token.symbol && <><dt>Symbol</dt><dd>{token.symbol}</dd></>}
                {officialAsset && <><dt>Official asset</dt><dd>{officialAsset.authority} · {officialAsset.symbol}</dd></>}
                <dt>Wallet</dt><dd dir="ltr">{token.owner}</dd><dt>{token.network === 'solana-mainnet' ? 'Mint' : 'Contract'}</dt><dd dir="ltr">{token.contract}</dd>
                {token.streamflow && <><dt>Stream amount</dt><dd>Unclaimed amount in active recipient streams. It may include tokens already unlocked for claiming, and is not spendable until withdrawn.</dd><dt>Stream contracts</dt><dd>{token.streamIds?.map(id => <a key={id} href={`https://app.streamflow.finance/contract/solana/mainnet/${encodeURIComponent(id)}`} target="_blank" rel="noopener noreferrer">{id}</a>)}</dd></>}
                <dt>Balance updated</dt><dd><time dateTime={new Date(token.observedAt).toISOString()}>{new Date(token.observedAt).toLocaleString()}</time></dd>
                {token.marketPrice && <><dt>USD per token</dt><dd>{formatUsdPrice(token.marketPrice.priceUsd)} · Updated <time dateTime={new Date(token.marketPrice.observedAt).toISOString()}>{new Date(token.marketPrice.observedAt).toLocaleString()}</time></dd></>}
              </dl>
            </details>
            })}
          </section>
        }))}
        {addressKey && loadingTokens && <p className="portfolio-read-note">Reading token balances…</p>}
        {currentTokens?.notes.map(note => <p key={note} className="portfolio-read-note">{note}</p>)}
        {currentTokens?.loadMore && <button type="button" className="button-secondary" disabled={loadingTokens || loadingMore}
          onClick={() => { void loadMoreTokens() }}>{loadingMore ? 'Loading more…' : currentTokens.loadMoreLabel}</button>}
        {pageError && <p role="alert">Could not continue the token read. Refresh balances to start again.</p>}
        {view.importsUnavailable && <p role="status" className="portfolio-read-note">Saved read-only accounts could not be loaded.</p>}
        <div className="portfolio-wallet-actions">
          {view.hasWallet ? <button type="button" onClick={() => onNavigate('wallet')}><Wallet size={16} aria-hidden="true" />Manage wallets</button> : <>
            <button type="button" onClick={() => onOpenWallet('connect')}><Wallet size={16} aria-hidden="true" />Connect wallet</button>
            <button className="portfolio-create" type="button" onClick={() => onOpenWallet('create')}><Plus size={15} aria-hidden="true" />Create wallet</button>
          </>}
        </div>
      </section>
    </div>
  </div>
}

function Markets({ prices, state, refresh, marketWatchlist, onOpenRoutedSwap }: {
  prices: Market[]; state: string; refresh: () => void; marketWatchlist: MarketWatchlist; onOpenRoutedSwap: TokenSwapHandoff
}) {
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'Trending' | 'Top volume' | 'Watchlist'>('Trending')
  const { watchlist, toggleWatch } = marketWatchlist
  const filtered = prices.filter(coin => `${coin.name} ${coin.symbol}`.toLowerCase().includes(search.toLowerCase()))
  const sortValue = (coin: Market) => !freshMarketTime(coin.statsAt) ? -Infinity : mode === 'Top volume' ? coin.volume ?? -Infinity : coin.change === null ? -Infinity : Math.abs(coin.change)
  const visible = mode === 'Watchlist' ? filtered.filter(coin => watchlist.includes(coin.id)) : [...filtered].sort((a, b) => sortValue(b) - sortValue(a))
  return <><TokenDiscovery onOpenRoutedSwap={onOpenRoutedSwap} /><NetworkHealth /><section className="data-page card-surface">
    <div className="data-toolbar"><div className="market-tabs">{(['Trending','Top volume','Watchlist'] as const).map(tab => <button key={tab} className={mode === tab ? 'tab-active' : ''} onClick={() => setMode(tab)}>{tab}</button>)}</div><label className="search-field"><Search size={16} /><input value={search} onChange={e => setSearch(e.target.value)} aria-label="Filter market prices" placeholder="Filter market prices" /><kbd>/</kbd></label></div>
    <div className="data-table market-table" aria-busy={state === 'loading'}><div className="table-head"><span>ASSET</span><span>7D TREND</span><span>USD PRICE</span><span>24H</span><span>24H VOLUME</span><span /></div>
      {visible.map((coin, index) => {
        const statsFresh = freshMarketTime(coin.statsAt)
        const change = statsFresh ? coin.change : null
        return <div className="table-row" key={coin.id}><span className="asset-cell"><span className="rank">{String(index + 1).padStart(2, '0')}</span>{coin.image && <img src={coin.image} alt="" />}<span><b>{coin.name}</b><small>{coin.symbol}</small></span></span>
          <span className="table-spark"><Sparkline data={statsFresh ? coin.sparkline : undefined} positive={(change ?? 0) >= 0} /></span><MarketPriceDetails coin={coin} />
          <span className={change === null ? undefined : change >= 0 ? 'positive' : 'negative'}>{changeText(change)}</span><span className="mono-value muted-value">{statsFresh && coin.volume !== null ? money(coin.volume, 0) : '—'}</span>
          <button className="watch-toggle" onClick={() => toggleWatch(coin.id)} aria-label={`${watchlist.includes(coin.id) ? 'Remove' : 'Add'} ${coin.name} ${watchlist.includes(coin.id) ? 'from' : 'to'} watchlist`}><Star size={15} fill={watchlist.includes(coin.id) ? 'currentColor' : 'none'} /></button></div>
      })}
      {state !== 'live' && <div className="table-empty" role="status"><b>{state === 'loading' ? 'Updating market data' : 'No usable USD prices'}</b><button className="button-secondary" onClick={refresh}><RefreshCw size={14} /> Refresh prices</button></div>}
      {state !== 'loading' && !visible.length && <div className="table-empty" role="status">{mode === 'Watchlist' ? 'Star an asset to keep it here.' : 'No assets match this search.'}</div>}
    </div><div className="table-foot"><span>Market prices, changes and history are estimates.</span><span>Open a USD price to see its update time.</span></div>
  </section></>
}

function NetworkHealth() {
  const [items, setItems] = useState<NetworkStatus[]>([])
  const [state, setState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [observed, setObserved] = useState('')
  const refresh = async () => {
    setState('loading')
    try {
      const response = await fetch(`${PRIVATEPAY_ORIGIN}/api/network/health`, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`Network health returned ${response.status}`)
      const body = await response.json() as { results?: NetworkStatus[] }
      const rows = body.results ?? []
      setItems(rows)
      setObserved(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
      setState(rows.length ? 'live' : 'unavailable')
    } catch { setState('unavailable') }
  }
  useEffect(() => { void refresh() }, [])
  return <section className="network-health card-surface" aria-busy={state === 'loading'}><div className="network-health-head"><div><span className="small-label">NETWORK CONNECTIVITY</span><h2>Across the ecosystem.</h2></div><button className="refresh-inline" onClick={() => void refresh()}><RefreshCw size={13} /> Refresh</button></div>{state === 'live' ? <div className="network-health-grid">{items.map(item => <article key={item.network} className="network-health-item"><span className={`network-health-dot ${item.status === 'rpc_healthy' ? 'healthy' : ''}`} /><div><b>{item.label ?? item.network.replaceAll('-', ' ')}</b><small>{item.status === 'rpc_healthy' ? 'Available' : 'Unavailable'}{item.cluster ? ` · ${item.cluster}` : ''}</small></div><span className="network-latency">{typeof item.latency_ms === 'number' ? `${item.latency_ms} ms` : '—'}</span></article>)}</div> : <div className="network-health-empty" role="status" aria-live="polite">{state === 'loading' ? 'Checking network connections…' : 'Network health is unavailable.'} <button onClick={() => void refresh()}>Retry</button></div>}<div className="network-health-foot"><span>Read-only network checks</span><span>{observed ? `Updated ${observed}` : 'Status pending'}</span></div></section>
}

const spatialSurfaceSelector = '.workspace-stage :is(.spatial-balance, .spatial-action-card, .spatial-market-card, .spatial-market-watch, .network-health, .data-page, .trade-panel, .payment-form, .alpha-hero, .exchange-hero, .bots-intro, .ask-page)'

function trackSpatialPointer(event: ReactPointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const shell = event.currentTarget
  shell.style.setProperty('--water-x', `${Math.round(event.clientX / window.innerWidth * 100)}%`)
  shell.style.setProperty('--water-y', `${Math.round(event.clientY / window.innerHeight * 100)}%`)
  if (!(event.target instanceof Element)) return
  const surface = event.target.closest<HTMLElement>(spatialSurfaceSelector)
  if (!surface) return
  const bounds = surface.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return
  const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width))
  const y = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))
  surface.style.setProperty('--surface-x', `${Math.round(x * 100)}%`)
  surface.style.setProperty('--surface-y', `${Math.round(y * 100)}%`)
  surface.style.setProperty('--surface-tilt-x', `${((.5 - y) * 2.4).toFixed(2)}deg`)
  surface.style.setProperty('--surface-tilt-y', `${((x - .5) * 3.2).toFixed(2)}deg`)
}

function resetSpatialPointer(event: ReactPointerEvent<HTMLDivElement>) {
  if (!(event.target instanceof Element)) return
  const surface = event.target.closest<HTMLElement>(spatialSurfaceSelector)
  if (!surface || (event.relatedTarget instanceof Node && surface.contains(event.relatedTarget))) return
  surface.style.setProperty('--surface-x', '50%')
  surface.style.setProperty('--surface-y', '25%')
  surface.style.setProperty('--surface-tilt-x', '0deg')
  surface.style.setProperty('--surface-tilt-y', '0deg')
}

async function fetchPdaoReply(body: string, requireSources: boolean, signal?: AbortSignal) {
  const apiOrigin = window.PDAO_CONFIG.walletApi.origin
  const extensionRequest = isChromeAskPage()
  if (extensionRequest) {
    await checkChromeAskAccess(apiOrigin)
    signal?.throwIfAborted()
  }
  const response = await fetch(`${apiOrigin}/v1/ai/ask`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body, signal,
    ...(extensionRequest && { credentials: 'omit' as const, redirect: 'error' as const }),
  })
  const result = await response.json() as { answer?: string; error?: string; sources?: unknown }
  signal?.throwIfAborted()
  if (!response.ok || typeof result.answer !== 'string' || !result.answer.trim())
    throw new Error(result.error || 'PDAO Intelligence is temporarily unavailable. Please try again.')
  const sources = readResearchSources(result.sources)
  if (requireSources && !sources.length) throw new Error('No web sources returned. Retry search or continue with it turned off.')
  return { answer: result.answer, sources }
}

function reviewLaunchQuote(summary: string, signal: AbortSignal) {
  return fetchPdaoReply(JSON.stringify({ message: summary, context: 'trade_quote_review',
    responseLanguage: preferredResponseLanguage() }), false, signal)
}

type RoutedSwapToken = { mint: string; side: 'buy' | 'sell'; amount?: string; slippageMode?: 'auto' | 'manual'; slippageBps?: number }
type AlternateRouteRequest = Pick<JupiterIntent, 'platformFeeBps' | 'feeMint' | 'maxSignatureFee' | 'maxPriorityFee'> & { params: string }

let tradeWalletReturnDraft: {
  scope: string; routeMint: string; routeSide: string; pay: TradeToken; receive: TradeToken; amount: string
  slippageMode: 'auto' | 'manual'; slippageBps: number
} | undefined

function solanaTradeToken(address: string): TradeToken {
  return getCatalogTradeToken('solana', address) ?? pastedTradeToken(address) ??
    { chain: 'solana', address, symbol: 'SPL', name: 'Selected Solana token' }
}

export function Trade({ prices, priceState, connectedWallets, onNavigate, onToast, initialToken, initialPair, onSignInForVoice, onAuthorizeTrade, pickReceiveOnEntry, onPickerOpened, onMarketPair }: {
  prices: Market[]; priceState: 'loading' | 'live' | 'unavailable'
  connectedWallets: ConnectedExternalWallet[]; onNavigate: (section: Section) => void
  onToast?: (message: string) => void
  initialToken?: RoutedSwapToken
  initialPair?: MarketPair
  pickReceiveOnEntry?: boolean
  onPickerOpened?: () => void
  onMarketPair?: (pair: MarketPair) => void
  onSignInForVoice?: () => void
  onAuthorizeTrade?: () => void
}) {
  const { user, isAuthenticated, getAccessTokenSilently } = useAuth0()
  const tradeRpc = useMemo(
    () => createJupiterTradeRpc(isAuthenticated ? options => getAccessTokenSilently(options) : undefined,
      globalThis.window?.PDAO_CONFIG?.walletApi, true, !isAuthenticated),
    [isAuthenticated, getAccessTokenSilently],
  )
  const tradeApi = useMemo(
    () => createJupiterApi(isAuthenticated ? options => getAccessTokenSilently(options) : undefined,
      globalThis.window?.PDAO_CONFIG?.walletApi, !isAuthenticated),
    [isAuthenticated, getAccessTokenSilently],
  )
  const draftScope = user?.sub ?? 'guest'
  const routeMint = initialToken?.mint ?? ''
  const routeSide = initialToken?.side ?? ''
  const [draft] = useState(() => tradeWalletReturnDraft?.scope === draftScope &&
    tradeWalletReturnDraft.routeMint === routeMint && tradeWalletReturnDraft.routeSide === routeSide ? tradeWalletReturnDraft : undefined)
  const routedToken = initialToken ? solanaTradeToken(initialToken.mint) : undefined
  const startingPair = draft ? { pay: draft.pay, receive: draft.receive } : initialPair ??
    (routedToken ? initialToken?.side === 'sell'
      ? { pay: routedToken, receive: solanaTradeToken(SOL_MINT) }
      : { pay: solanaTradeToken(SOL_MINT), receive: routedToken }
      : { pay: solanaTradeToken(SOL_MINT), receive: solanaTradeToken(USDC_MINT) })
  const [payToken, setPayToken] = useState<TradeToken>(startingPair.pay)
  const [receiveToken, setReceiveToken] = useState<TradeToken>(startingPair.receive)
  const [pickLeg, setPickLeg] = useState<'pay' | 'receive' | null>(pickReceiveOnEntry ? 'receive' : null)
  useEffect(() => {
    if (pickReceiveOnEntry) onPickerOpened?.()
  }, [pickReceiveOnEntry, onPickerOpened])
  const [amount, setAmount] = useState(draft?.amount ?? initialToken?.amount ?? '')
  const [slippageMode, setSlippageMode] = useState<'auto' | 'manual'>(draft?.slippageMode ?? initialToken?.slippageMode ??
    (draft?.slippageBps !== undefined || initialToken?.slippageBps !== undefined ? 'manual' : 'auto'))
  const [slippageBps, setSlippageBps] = useState<number>(draft?.slippageBps ?? initialToken?.slippageBps ?? DEFAULT_SWAP_SLIPPAGE_BPS)
  const swapSettings = useRef<HTMLDetailsElement>(null)
  const priceTolerance = useRef<HTMLInputElement>(null)
  const inputToken = payToken
  const outputToken = receiveToken
  const inputMint = inputToken.address
  const outputMint = outputToken.address
  const from = inputToken.symbol
  const to = outputToken.symbol
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [payerId, setPayerId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [reviewedSwap, setReviewedSwap] = useState<{
    order: JupiterIntent; inspection: InspectedSwap; quote: ReviewedVoiceQuote
    price: ReturnType<typeof tradePriceSummary>
    slippageMode: 'auto' | 'manual'
    alternate?: AlternateRouteRequest
  } | null>(null)
  const order = reviewedSwap?.order, inspection = reviewedSwap?.inspection
  const [voiceLanguage, setVoiceLanguage] = useState('en-US')
  const [discussedQuote, setDiscussedQuote] = useState<string | null>(null)
  const [busy, setBusy] = useState<'quote' | 'reinspect' | 'execute' | null>(null)
  const confirming = busy === 'reinspect' || busy === 'execute'
  const [error, setError] = useState<string | JupiterSimulationError | JupiterInstructionReviewError>('')
  const quoteRejected = error instanceof JupiterSimulationError || error instanceof JupiterInstructionReviewError
  const priceFloorRejected = error instanceof JupiterSimulationError && error.kind === 'price-floor'
  const [awaitingToleranceReview, setAwaitingToleranceReview] = useState(false)
  const estimate = useJupiterEstimate(inputToken.address, outputToken.address, amount.trim(),
    Boolean(order || busy || quoteRejected || awaitingToleranceReview),
    slippageMode === 'manual' ? slippageBps : undefined, tradeRpc, tradeApi)
  const [alternateRequest, setAlternateRequest] = useState<AlternateRouteRequest>()
  const [execution, setExecution] = useState<JupiterReceipt | null>(readJupiterReceipt)
  const [chainState, setChainState] = useState<JupiterChainState>('pending')
  const [receiptCheck, setReceiptCheck] = useState(0)
  const [acknowledgedSignature, setAcknowledgedSignature] = useState<string>()
  const operation = useRef<AbortController | null>(null)
  const mounted = useRef(false)
  const payerRevision = useRef(0)
  const lastPayer = useRef<{ id: string; address: string; signer?: StandardWallet }>({ id: '', address: '' })
  const aiRequest = useRef<AbortController | null>(null)
  const [aiReview, setAiReview] = useState('')
  const [aiReviewBusy, setAiReviewBusy] = useState(false)
  const [aiReviewError, setAiReviewError] = useState('')

  useEffect(() => {
    tradeWalletReturnDraft = undefined
  }, [])
  useEffect(() => {
    let active = true
    void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(records => { if (active) {
        setLocalWallets(records)
        const solanaRecords = records.filter(record => record.solanaAddress)
        if (solanaRecords.length === 1) setPayerId(id => id || `local:${solanaRecords[0].id}`)
      } })
      .catch(() => { /* Connected wallets still work if the vault is unavailable. */ })
    return () => { active = false }
  }, [])
  const localSolanaWallets = localWallets.filter(wallet => wallet.solanaAddress)
  const connectedSolana = connectedWallets.filter(canSignMainnetSwap)
  const externalChoices = connectedSolana.filter(wallet => !localSolanaWallets.some(local => local.solanaAddress === wallet.address))
  const selectedExternal = connectedSolana.find(wallet => `external:${wallet.id}` === payerId)
  const selectedLocal = localSolanaWallets.find(wallet => `local:${wallet.id}` === payerId)
  const payerAddress = selectedExternal?.address ?? selectedLocal?.solanaAddress ?? ''
  const localWalletUnlocked = useWalletSessionUnlocked(selectedLocal?.id)
  const [balanceRefresh, setBalanceRefresh] = useState(0)
  const inputBalance = useSwapBalance(payerAddress, inputMint, inspection && {
    payer: payerAddress, mint: inputMint, maxNetworkFee: inspection.maxNetworkFee, maxAccountRent: inspection.maxAccountRent,
  }, balanceRefresh, outputMint, tradeRpc)
  useLayoutEffect(() => {
    function invalidatePayer() {
      payerRevision.current++
      operation.current?.abort()
      clearQuote()
      setPassphrase('')
    }
    invalidatePayer()
    const restored = selectedExternal && localWallets.find(record => record.solanaAddress === selectedExternal.address)
    if (restored) {
      setPayerId(`local:${restored.id}`)
      return
    }
    const signer = selectedExternal?.wallet
    const previous = lastPayer.current
    lastPayer.current = { id: payerId, address: payerAddress, signer }
    if (payerId && previous.id === payerId && (previous.address !== payerAddress || previous.signer !== signer)) {
      setPayerId('')
      return
    }
    const events = signer?.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents] | undefined
    return events?.on('change', ({ accounts, chains, features }) => {
      if (accounts || chains || features) {
        invalidatePayer()
        if (selectedExternal && (!canSignMainnetSwap(selectedExternal) ||
            (accounts && !accounts.some(account => account.address === payerAddress &&
              account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignTransaction))) ||
            (chains && !chains.includes('solana:mainnet')) || (features && !features[SolanaSignTransaction]))) setPayerId('')
      }
    })
  }, [payerId, payerAddress, selectedExternal?.wallet, selectedExternal?.account, selectedLocal, localWallets, tradeRpc])
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; operation.current?.abort(); aiRequest.current?.abort() }
  }, [])
  const inputDecimals = inputMint === SOL_MINT ? 9 : order ? jupiterSwapToken(order, inputMint).decimals : 9
  const pending = Boolean(execution && !['finalized', 'failed'].includes(chainState) &&
    !(chainState === 'expired' && acknowledgedSignature === execution.signature))
  useEffect(() => {
    const updateReceipt = (event: StorageEvent) => {
      if (event.key !== jupiterReceiptKey) return
      const saved = readJupiterReceipt()
      if (saved && saved.signature !== execution?.signature) {
        setChainState('pending')
        setExecution(saved)
      }
    }
    window.addEventListener('storage', updateReceipt)
    return () => window.removeEventListener('storage', updateReceipt)
  }, [execution?.signature])
  useEffect(() => {
    if (!execution) return
    const request = new AbortController()
    const connection = tradeRpc.connection(request.signal)
    let timer: number | undefined
    const observe = async () => {
      const state = await readJupiterChainStatus(connection, execution)
      if (request.signal.aborted) return
      setChainState(state)
      if (!['finalized', 'failed', 'expired'].includes(state)) timer = window.setTimeout(() => void observe(), 4_000)
    }
    void observe()
    return () => { request.abort(); window.clearTimeout(timer) }
  }, [execution, receiptCheck, tradeRpc])
  const marketId = inputMint === SOL_MINT ? 'solana' : inputMint === USDC_MINT ? 'usd-coin' : undefined
  const marketAsset = priceState === 'live' && marketId ? prices.find(coin => coin.id === marketId) : undefined
  const marketEstimate = marketHoldingUsd(amount, marketAsset)

  function clearQuote(deferEstimate = false) {
    aiRequest.current?.abort()
    aiRequest.current = null
    setDiscussedQuote(null)
    setAlternateRequest(undefined)
    setAwaitingToleranceReview(deferEstimate)
    setReviewedSwap(null); setPassphrase(''); setError('')
    setAiReview(''); setAiReviewError(''); setAiReviewBusy(false)
  }
  useEffect(() => {
    if (!reviewedSwap) return
    const expire = () => {
      if (Date.now() < reviewedSwap.quote.expiresAt) return
      clearQuote()
      setError('Your quote expired. Get a fresh quote for the current amount.')
    }
    const timer = window.setTimeout(expire, Math.max(0, reviewedSwap.quote.expiresAt - Date.now()))
    document.addEventListener('visibilitychange', expire)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', expire)
    }
  }, [reviewedSwap])
  function connectAnotherWallet() {
    const validAmount = /^\d{0,20}(\.\d{0,18})?$/.test(amount.trim()) ? amount.trim() : ''
    tradeWalletReturnDraft = { scope: draftScope, routeMint, routeSide, pay: payToken, receive: receiveToken,
      amount: validAmount, slippageMode, slippageBps }
    onNavigate('wallet')
  }
  const changeDirection = () => {
    setPayToken(receiveToken)
    setReceiveToken(payToken)
    setAmount('')
    clearQuote()
  }
  function selectTradeToken(token: TradeToken) {
    if (!pickLeg || confirming) return
    const next = selectMarketLeg({ pay: inputToken, receive: outputToken }, pickLeg, token)
    setPickLeg(null)
    if (localMarketRoute(next) !== 'jupiter') {
      if (onMarketPair) onMarketPair(next)
      else setError('This token pair needs its supported network trading desk.')
      return
    }
    if (next.pay.address === inputMint && next.receive.address === outputMint) return
    operation.current?.abort()
    operation.current = null
    setBusy(null)
    setPayToken(next.pay)
    setReceiveToken(next.receive)
    setAmount('')
    clearQuote()
  }
  const assertCurrentSigner = (revision: number, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!mounted.current || payerRevision.current !== revision || (selectedExternal && !canSignMainnetSwap(selectedExternal)))
      throw new Error('The selected signing wallet changed. Request a fresh quote.')
  }
  const reviewTradeWithAI = async () => {
    if (!reviewedSwap || !order || aiReviewBusy) return
    if (Date.now() >= order.expiresAt) {
      setAiReviewError('This quote has expired. Request a fresh quote before asking for a review.')
      return
    }
    const request = new AbortController()
    aiRequest.current = request
    setAiReviewBusy(true); setAiReviewError(''); setAiReview('')
    const message = quoteReviewQuestion(reviewedSwap.quote)
    try {
      const result = await reviewLaunchQuote(message, request.signal)
      if (aiRequest.current === request && !request.signal.aborted && Date.now() < order.expiresAt) setAiReview(result.answer)
    } catch (reason) {
      if (aiRequest.current === request && !request.signal.aborted) setAiReviewError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.')
    } finally {
      if (aiRequest.current === request && !request.signal.aborted) {
        aiRequest.current = null
        setAiReviewBusy(false)
      }
    }
  }
  const getQuote = async (alternate?: AlternateRouteRequest) => {
    if (operation.current || pending || !payerAddress || !amount.trim()) return
    const request = new AbortController()
    const revision = payerRevision.current
    operation.current = request; setBusy('quote'); clearQuote()
    let originalPumpRequest: AlternateRouteRequest | undefined
    try {
      if (!/^\d{1,20}(\.\d{0,18})?$/.test(amount.trim()) || !/[1-9]/.test(amount.trim())) throw new Error('Enter a valid positive amount.')
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)])
      const connection = tradeRpc.connection(signal)
      const [inputTokenMeta, outputTokenMeta] = await Promise.all([
        inputMint === SOL_MINT ? undefined : readJupiterSwapMint(connection, inputMint),
        outputMint === SOL_MINT ? undefined : readJupiterSwapMint(connection, outputMint),
      ])
      assertCurrentSigner(revision, signal)
      const inputDecimals = inputMint === SOL_MINT ? 9 : inputTokenMeta!.decimals
      const units = parseTokenAmount(amount, inputDecimals)
      const identityParams = new URLSearchParams({ inputMint, outputMint, amount: units, taker: payerAddress, slippageMode })
      if (slippageMode === 'manual') identityParams.set('slippageBps', String(slippageBps))
      const identity = identityParams.toString()
      if (alternate) {
        if (alternate.params !== identity) throw new Error('The swap changed. Review the new selection.')
      }
      const requestedAt = Date.now()
      const feeTokenProgram = outputTokenMeta?.program ?? CLASSIC_TOKEN_PROGRAM
      const platformFeeBps = pdaoJupiterSpotFeeBpsAt(requestedAt)
      const feeAccount = platformFeeBps > 0 ? await pdaoJupiterFeeAccount(outputMint, feeTokenProgram) : undefined
      const prepared = await prepareAdaptiveJupiterBuild({ api: tradeApi, signal, inputMint, outputMint, units,
        payer: payerAddress, feeAccount: feeAccount?.address, feeTokenProgram, requestedAt, christmasOffer: true,
        mode: slippageMode, manualSlippageBps: slippageBps, excludePumpAmm: Boolean(alternate), pumpAmmDexLabel: PUMP_AMM_DEX_LABEL })
      const effectiveSlippageBps = prepared.slippageBps
      const selection = { payer: payerAddress, inputMint, outputMint, inputAmount: BigInt(units), slippageBps: effectiveSlippageBps,
        inputToken: inputTokenMeta, outputToken: outputTokenMeta, inputLabel: from, outputLabel: to }
      const body = await buildJupiterSwapTransaction(prepared.providerBody, selection, connection, prepared.platformFeeBps)
      const quote = readJupiterIntent(body, selection, prepared.requestedAt, prepared.platformFeeBps)
      const usesPump = pumpAmmInRoutePlan(body)
      if (alternate && usesPump !== false) throw new Error('The swap route did not exclude Pump AMM.')
      if (alternate && (quote.platformFeeBps !== alternate.platformFeeBps ||
          quote.feeMint !== alternate.feeMint || quote.maxSignatureFee !== alternate.maxSignatureFee ||
          quote.maxPriorityFee !== alternate.maxPriorityFee))
        throw new Error('The alternate route has different fee terms.')
      const intent = alternate ? Object.freeze({ ...quote, excludePumpAmm: true as const }) : quote
      const transaction = decodeJupiterTransaction(intent.transactionBase64)
      if (!alternate && usesPump) originalPumpRequest = { params: identity,
        platformFeeBps: quote.platformFeeBps, feeMint: quote.feeMint,
        maxSignatureFee: quote.maxSignatureFee, maxPriorityFee: quote.maxPriorityFee }
      const checked = await inspectJupiterSwap({ connection, transaction, intent })
      assertCurrentSigner(revision, signal)
      assertJupiterReviewCurrent(intent, selection)
      setReviewedSwap({
        inspection: checked, order: intent, quote: describeInspectedQuote(intent, checked), slippageMode,
        price: tradePriceSummary(describeJupiterPriceReview(intent)), alternate,
      })
    } catch (reason) {
      if (operation.current === request && mounted.current && !request.signal.aborted) {
        const detail = reason instanceof AdaptiveSwapApiError && reason.status === 401 ? JUPITER_AUTH_REQUIRED :
          reason instanceof Error ? reason.message : 'Could not prepare the swap. Refresh the quote and try again.'
        if (reason instanceof JupiterSimulationError || reason instanceof JupiterInstructionReviewError) {
          setError(reason)
          setAlternateRequest(alternate)
        } else {
          setError(alternate ? `No supported alternate quote is ready. ${detail}` : detail)
          if (reason instanceof UnsupportedJupiterRouteShape && originalPumpRequest) setAlternateRequest(originalPumpRequest)
        }
      }
    } finally {
      if (operation.current === request) {
        operation.current = null
        if (mounted.current) setBusy(null)
      }
    }
  }

  const executeSwap = async () => {
    if (!order || !inspection || !payerAddress || pending || operation.current) return
    const request = new AbortController()
    const revision = payerRevision.current
    operation.current = request; setBusy('reinspect'); setError('')
    try {
      const selection = { payer: payerAddress, inputMint, outputMint,
        inputAmount: BigInt(parseTokenAmount(amount, inputDecimals)), slippageBps: order.slippageBps,
        inputToken: order.inputToken, outputToken: order.outputToken, inputLabel: order.inputLabel, outputLabel: order.outputLabel }
      const current = () => {
        assertCurrentSigner(revision, request.signal)
        assertJupiterReviewCurrent(order, selection)
      }
      const connection = tradeRpc.connection(request.signal)
      await executeJupiterSwap({
        order, inspection, connection, storage: localStorage, assertCurrent: current,
        acknowledgedSignature: acknowledgedSignature === execution?.signature ? acknowledgedSignature : undefined,
        reinspect: transaction => inspectJupiterSwap({ connection, transaction, intent: order }),
        async sign(prepared) {
          setBusy('execute')
          if (selectedExternal) return signWithExternalSolanaWallet(selectedExternal, prepared)
          if (!selectedLocal) throw new Error('Select a connected or local Solana signer.')
          const { listWallets, signPreparedSolanaTransaction, unlockWallet } = await import('./lib/walletVault')
          const latest = (await listWallets()).find(wallet => wallet.id === selectedLocal.id)
          current()
          if (!latest || latest.solanaAddress !== payerAddress || latest.ciphertext !== selectedLocal.ciphertext)
            throw new Error('The local wallet changed. Open Wallets and select it again.')
          if (passphrase) {
            await unlockWallet(latest, passphrase)
            setPassphrase('')
          }
          const signed = await signPreparedSolanaTransaction(latest, undefined, prepared, payerAddress)
          return signed
        },
        onReceipt(receipt) {
          if (!mounted.current) return
          setChainState('pending'); setExecution(receipt); setPassphrase(''); clearQuote()
        },
      })
    } catch (reason) {
      if (operation.current === request && mounted.current && !request.signal.aborted) {
        if (!(reason instanceof Error && reason.message === 'The passphrase did not unlock this wallet.' && Date.now() < order.expiresAt)) clearQuote()
        setPassphrase('')
        if (reason instanceof JupiterSimulationError || reason instanceof JupiterInstructionReviewError) {
          setError(reason)
          setAlternateRequest(reviewedSwap?.alternate)
        } else setError(reason instanceof Error ? reason.message : 'The swap could not be submitted.')
      }
    } finally {
      if (operation.current === request) {
        operation.current = null
        if (mounted.current) setBusy(null)
      }
    }
  }

  const receiptLabel: Record<JupiterChainState, string> = {
    pending: 'Waiting for confirmation', confirmed: 'Swap confirmed', finalized: 'Swap complete',
    failed: 'Swap failed. Network fees may still apply.', expired: 'Swap outcome is unconfirmed. Check activity before trying again.',
    unavailable: 'Could not check the swap yet',
  }
  function assetButton(leg: 'pay' | 'receive', token: TradeToken | undefined, symbol: string, address: string) {
    return <button type="button" className="swap-asset-button" disabled={confirming}
      aria-label={`Choose token to ${leg}, ${symbol}, address ${address}`} title={`Token address: ${address}`}
      onClick={() => setPickLeg(leg)}>
      <TokenArtwork address={address} label={symbol} image={token?.image} />
      <span>{symbol}</span><ChevronDown size={16} aria-hidden="true" />
    </button>
  }
  return <div className="trade-layout routed-trade"><section className="trade-panel swap-composer" aria-label="Swap assets">
    {pickLeg && <TradeTokenPicker title={pickLeg === 'pay' ? 'Select token to pay' : 'Select token to receive'}
      chains={onMarketPair ? ['solana', 'ethereum'] : ['solana']}
      onSelect={selectTradeToken} onClose={() => setPickLeg(null)} />}
    <div className="swap-leg">
      <span className="swap-leg-label">You pay</span>
      <div className="swap-leg-row">
        <input inputMode="decimal" autoComplete="off" maxLength={40} disabled={Boolean(busy)} value={amount} aria-label="Amount to trade" placeholder="0" name="trade-amount" onChange={event => { setAmount(event.target.value); clearQuote() }} />
        {assetButton('pay', inputToken, from, inputMint)}
      </div>
      <div className="swap-leg-meta">
        {marketEstimate !== null && Number(amount) > 0 && <span>≈ {formatUsdPrice(marketEstimate)} · {marketStatusLabel(marketAsset!.status)}</span>}
        {payerAddress && <span className="swap-available">{inputBalance.loading ? 'Reading balance…' : inputBalance.balance === null ? 'Balance unavailable' : `Balance ${inputBalance.balance} ${from}`}
          {inputBalance.max !== null && inputBalance.max !== '0' && <button type="button" disabled={Boolean(busy)} title={inputBalance.reserve ? `Keep ${inputBalance.reserve} SOL for fees and account rent` : 'Use the available token balance'}
            onClick={() => { setAmount(inputBalance.max!); clearQuote() }}>Max</button>}
        </span>}
      </div>
    </div>
    <button type="button" className="swap-flip" aria-label="Reverse assets" disabled={Boolean(busy)} onClick={changeDirection}><ArrowDownUp size={20} /></button>
    <div className="swap-leg">
      <span className="swap-leg-label">You receive{(order || estimate.value) && ' · Estimated'}</span>
      <div className="swap-leg-row"><output aria-label="Estimated amount">{reviewedSwap?.quote.estimatedOutput ?? estimate.value ?? '—'}</output>
        {assetButton('receive', outputToken, to, outputMint)}
      </div>
    </div>
    {estimate.unavailable && <div className="swap-preview-retry"><small role="status">Price preview unavailable.</small>
      <button type="button" className="button-secondary" onClick={estimate.refresh}>Refresh price</button></div>}
    {(inputToken.chain === 'solana' && inputMint !== SOL_MINT && !getCatalogTradeToken('solana', inputMint) ||
      outputToken.chain === 'solana' && outputMint !== SOL_MINT && !getCatalogTradeToken('solana', outputMint)) &&
      <p className="swap-mint">Review token mint addresses under Wallet and route details before approval.</p>}
    <details className="swap-settings" ref={swapSettings}><summary><SlidersHorizontal size={17} /><span>Price protection</span><small>{slippageMode === 'auto' ? 'Automatic · Recommended' : `${(slippageBps / 100).toFixed(2)}% custom`}</small><ChevronDown size={16}/></summary>
    <fieldset className="trade-slippage-mode" disabled={confirming}>
      <legend>Protect the price</legend>
      <label><input type="radio" name="trade-slippage-mode" value="auto" checked={slippageMode === 'auto'} onChange={() => {
        if (operation.current) { operation.current.abort(); operation.current = null; setBusy(null) }
        setSlippageMode('auto'); clearQuote()
      }} /> Automatic · Recommended</label>
      <label><input type="radio" name="trade-slippage-mode" value="manual" checked={slippageMode === 'manual'} onChange={() => {
        if (operation.current) { operation.current.abort(); operation.current = null; setBusy(null) }
        setSlippageMode('manual'); clearQuote(priceFloorRejected || awaitingToleranceReview)
      }} /> Custom</label>
    </fieldset>
    {slippageMode === 'auto' ? <p className="trade-slippage-guidance">Price protection adjusts to the current market. Choose custom only when you want to set your own limit.</p> : <label className="trade-payer-select trade-slippage-control">Maximum price movement · {(slippageBps / 100).toFixed(2)}%
      <input ref={priceTolerance} type="range" min="0" max="9990" step="1" aria-label="Price tolerance"
        aria-valuetext={`${(slippageBps / 100).toFixed(2)}%`} value={slippageBps} disabled={confirming} onChange={event => {
      const value = Number(event.target.value)
      if (!Number.isInteger(value) || value < 0 || value > 9990) return
      if (operation.current) { operation.current.abort(); operation.current = null; setBusy(null) }
      setSlippageBps(value)
      clearQuote(priceFloorRejected || awaitingToleranceReview)
    }} />
      <small>Set this limit per swap. The signed minimum appears in the review before approval.</small>
    </label>}</details>
    {(connectedSolana.length > 0 || localSolanaWallets.length > 0) && <label className="trade-payer-select">Pay from<select disabled={confirming} value={payerAddress ? payerId : ''} onChange={event => {
      operation.current?.abort(); setPayerId(event.target.value); clearQuote(); setPassphrase('')
    }}><option value="">Choose a wallet</option>{localSolanaWallets.map(wallet => <option value={`local:${wallet.id}`} key={wallet.id}>PDAO Wallet · {wallet.solanaAddress.slice(0, 6)}…{wallet.solanaAddress.slice(-5)}</option>)}{externalChoices.map(wallet => <option value={`external:${wallet.id}`} key={wallet.id}>{wallet.name} · {wallet.address.slice(0, 6)}…{wallet.address.slice(-5)}</option>)}</select></label>}
    {selectedLocal && !order && !pending && <details className="swap-settings swap-deposit" open={inputBalance.balance === '0' || undefined}>
      <summary>Receive {from} in your PDAO wallet</summary>
      <p>{inputBalance.balance === '0' && `This PDAO wallet has 0 ${from}. `}Send {from} on Solana to this address. {inputMint === SOL_MINT ? 'Keep a little SOL available for network fees.' : 'Keep SOL in the same account for network fees.'}</p>
      <PublicWalletAddress address={selectedLocal.solanaAddress} label="PDAO wallet Solana" onToast={onToast ?? (() => {})} />
      <button type="button" className="button-secondary" disabled={inputBalance.loading} onClick={() => setBalanceRefresh(key => key + 1)}>Refresh balance</button>
    </details>}
    {reviewedSwap && order && inspection && <div className="swap-review">
      <div><span className="status-light live" /><b>Review your swap</b><small>Price valid until <time dateTime={new Date(order.expiresAt).toISOString()}>{new Date(order.expiresAt).toLocaleTimeString()}</time></small></div>
      <dl>
        <dt>You pay</dt><dd>{reviewedSwap.quote.inputAmount} {from}</dd>
        <dt>Minimum received</dt><dd>{reviewedSwap.quote.minimumOutput} {to}</dd>
        <dt>PDAO platform fee</dt><dd>{order.platformFeeBps === 0 ? '0% · Christmas offer' : `${(order.platformFeeBps / 100).toFixed(2)}% · ${order.feeMint === SOL_MINT ? 'SOL' : order.feeMint === USDC_MINT ? 'USDC' : to}`}</dd>
        {Number(reviewedSwap.quote.rentCeilingSol) > 0 && <><dt>First-time account setup</dt><dd>Up to {reviewedSwap.quote.rentCeilingSol} SOL, paid by this wallet. This may include required token-account setup.</dd></>}
        <dt>Estimated network fee</dt><dd>Up to {reviewedSwap.quote.networkFeeCeilingSol} SOL</dd>
      </dl>
      <details className="routed-trade-help"><summary>Advanced details</summary>
        <dl>
          <dt>Account setup allowance</dt><dd>{reviewedSwap.quote.rentCeilingSol} SOL</dd>
          <dt>Signing wallet</dt><dd><bdi dir="ltr">{order.payer}</bdi></dd>
          {order.inputToken && <><dt>Input SPL mint</dt><dd><bdi dir="ltr">{order.inputToken.mint}</bdi></dd></>}
          {order.outputToken && <><dt>Output SPL mint</dt><dd><bdi dir="ltr">{order.outputToken.mint}</bdi></dd></>}
          {order.feeAccount && <><dt>PDAO fee recipient</dt><dd><bdi dir="ltr">{order.feeAccount}</bdi></dd></>}
          <dt>Expected execution rate</dt><dd><bdi dir="ltr">{reviewedSwap.price.quoted} {reviewedSwap.price.direction}</bdi></dd>
          <dt>Minimum execution rate</dt><dd><bdi dir="ltr">{reviewedSwap.price.minimum} {reviewedSwap.price.direction}</bdi></dd>
          <dt>Price protection</dt><dd>{reviewedSwap.slippageMode === 'auto' ? 'Automatic · ' : 'Custom · '}{(order.slippageBps / 100).toFixed(2)}%</dd>
        </dl>
        <p>Simulation passed. Solana checks the minimum when the swap executes. Network fees can apply if it fails.</p>
      </details>
      <details key={reviewedSwap.quote.reference} className="trade-ai-review"
        onToggle={event => setDiscussedQuote(event.currentTarget.open ? reviewedSwap.quote.reference : null)}>
        <summary>Ask PDAO AI about this swap</summary>
        {discussedQuote === reviewedSwap.quote.reference && <AssistantVoice role="ask" quote={reviewedSwap.quote} scopeKey={`${draftScope}-${payerId}-${reviewedSwap.quote.reference}`}
          language={voiceLanguage} onLanguageChange={setVoiceLanguage} researchActive={false} disabled={confirming} onSignIn={onSignInForVoice} />}
        <button type="button" className="button-secondary" onClick={() => void reviewTradeWithAI()} disabled={Boolean(busy || aiReviewBusy)}><AgentAvatar size={16} thinking={aiReviewBusy} /> {aiReviewBusy ? 'Reviewing quote…' : 'Ask PDAO AI to review this quote'}</button>
        {aiReviewError && <p className="form-error" role="alert">{aiReviewError}</p>}
        {aiReview && <p className="trade-ai-answer" dir="auto" aria-live="polite">{aiReview}</p>}
      </details>
    </div>}
    {error && <div className="form-error swap-user-error" role="alert">
      <p>{tradeUserMessage(error instanceof Error ? error.message : error)}</p>
    </div>}
    {isAuthenticated && error === JUPITER_AUTH_REQUIRED && onAuthorizeTrade && <button type="button" className="button-secondary"
      onClick={onAuthorizeTrade}>Sign in with Google to trade</button>}
    {priceFloorRejected && <button type="button" className="button-secondary" onClick={() => {
      setSlippageMode('manual')
      clearQuote(true)
      if (swapSettings.current) swapSettings.current.open = true
      window.setTimeout(() => priceTolerance.current?.focus(), 0)
    }}>Change price tolerance</button>}
    {alternateRequest && !quoteRejected && !pending && !order && <button type="button" className="button-secondary" disabled={Boolean(busy)}
      onClick={() => void getQuote(alternateRequest)}>Try another route</button>}
    {execution && <div role="status" className={`swap-result ${chainState === 'finalized' || chainState === 'confirmed' ? 'success' : chainState === 'failed' ? 'failed' : ''}`}><b>{receiptLabel[chainState]}</b><a href={`https://solscan.io/tx/${execution.signature}`} target="_blank" rel="noreferrer">View swap <ExternalLink size={13} /></a>
      {chainState === 'expired' && <UnresolvedSwapChoice acknowledged={acknowledgedSignature === execution.signature}
        onCheck={() => setReceiptCheck(value => value + 1)}
        onContinue={() => { clearQuote(); setAcknowledgedSignature(execution.signature) }} />}
      {(chainState === 'finalized' || chainState === 'failed') && <SwapReceiptDetails key={execution.signature} receipt={execution} tradeRpc={tradeRpc} />}</div>}
    {!order && !pending && !payerAddress && <div className="swap-wallet-required" role="status">
      <div className="swap-setup-copy">
        <b>Connect a wallet to swap</b>
        <p>Your wallet will show the quote and ask you to approve each swap.</p>
      </div>
      <div className="swap-setup-actions">
        <button type="button" className="button-primary trade-submit" onClick={connectAnotherWallet}>
          {connectedSolana.length || localSolanaWallets.length ? 'Choose wallet' : 'Connect wallet'}<Wallet size={16} />
        </button>
      </div>
    </div>}
    <SwapRecoveryHistory storageKey={jupiterReceiptKey} currentSignature={execution?.signature} tradeRpc={tradeRpc} />
    {!order && !pending && !selectedLocal && <LocalWalletSetup compact onSaved={record => {
      operation.current?.abort()
      clearQuote()
      setLocalWallets(records => [...records.filter(row => row.id !== record.id), record])
      if (record.solanaAddress) setPayerId(`local:${record.id}`)
    }} summary="Create, restore, or import a wallet" />}
    {!order && payerAddress && <button type="button" className="button-primary trade-submit"
      onClick={() => void getQuote(quoteRejected ? alternateRequest : undefined)} disabled={Boolean(busy || pending || !amount.trim())}>
      {busy === 'quote' ? 'Getting quote…' : quoteRejected ? 'Get a fresh quote' : 'Review swap'}<ArrowRight size={16} /></button>}
    {busy === 'quote' && <button type="button" className="button-secondary trade-cancel" onClick={() => {
      operation.current?.abort(); operation.current = null; setBusy(null); clearQuote()
    }}>Cancel quote</button>}
    {order && inspection && <div className="routed-trade-review-actions">
      {selectedLocal && <p>{localWalletUnlocked
        ? 'Your PDAO wallet is unlocked on this device. Review the amounts, then approve each swap here.'
        : 'Enter your current wallet passphrase once to unlock this device. You will still approve every swap here.'}</p>}
      {selectedLocal && !localWalletUnlocked && <label className="trade-passphrase">Current wallet passphrase<input type="password" autoComplete="current-password" disabled={Boolean(busy)} value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Current wallet passphrase" /></label>}
      <button type="button" className="button-primary trade-submit" onClick={() => void executeSwap()} disabled={Boolean(busy || pending || !payerAddress || (selectedLocal && !localWalletUnlocked && !passphrase))}>{busy === 'reinspect' ? 'Rechecking quote…' : busy === 'execute' ? (selectedLocal ? 'Signing reviewed swap…' : 'Waiting for wallet…') : selectedLocal ? 'Approve in PDAO Wallet' : `Review in ${selectedExternal?.name ?? 'wallet'}`}<ArrowLeftRight size={16} /></button>
      <button type="button" className="button-secondary" disabled={Boolean(busy)} onClick={() => { clearQuote(); setPassphrase('') }}>Discard quote</button>
    </div>}
    <details className="routed-trade-help"><summary>Swap details and help</summary>
      <p>The wallet prepares the Solana quote. Review the minimum received and fees before approving in your wallet.</p>
      <nav className="trade-shortcuts" aria-label="Wallet actions"><button onClick={() => { onNavigate('wallet'); window.setTimeout(() => document.getElementById('send-assets')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100) }}><ArrowUpRight size={15} /><b>Send</b></button><button onClick={() => { onNavigate('wallet'); window.setTimeout(() => document.getElementById('receive-assets')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100) }}><ArrowDownLeft size={15} /><b>Deposit</b></button><button onClick={() => onNavigate('payments')}><LockKeyhole size={15} /><b>Pay privately</b></button><button onClick={() => onNavigate('ask')}><AgentAvatar size={16} /><b>Ask PDAO</b></button></nav>
    </details>
  </section></div>
}

function Alpha({ prices, state, onNavigate }: { prices: Market[]; state: string; onNavigate: (s: Section) => void }) {
  const movers = prices.filter((coin): coin is Market & { change: number } => freshMarketTime(coin.statsAt) && coin.change !== null).sort((a,b) => Math.abs(b.change) - Math.abs(a.change)).slice(0,3)
  const lead = movers[0]
  return <div className="alpha-page"><section className="alpha-hero"><div className="alpha-text"><span className="alpha-badge"><Sparkles size={14} /> MARKET PULSE</span><h2>Follow the current.<br /><em>Keep your course.</em></h2><p>Use market movement as a starting point for research. Every signal is a snapshot, not a prediction.</p><button className="button-bright" onClick={() => onNavigate('markets')}>Explore markets <ArrowRight size={16} /></button></div><div className="alpha-visual">{lead ? <div className="alpha-live-card"><div className="alpha-live-head"><span><img src={lead.image} alt="" /><span><small>LARGEST 24H MOVE</small><b>{lead.name} <i>{lead.symbol}</i></b></span></span><span className={`alpha-live-state ${lead.change >= 0 ? 'positive' : 'negative'}`}>{lead.change >= 0 ? '+' : ''}{lead.change.toFixed(2)}%</span></div><div className="alpha-live-price">{marketPriceText(lead)} <small>{marketStatusLabel(lead.status)}</small></div><div className="alpha-live-chart"><Sparkline data={lead.sparkline} positive={lead.change >= 0} large /></div><div className="alpha-live-foot"><span>7-day price history</span><span>USD market data</span></div></div> : <div className="alpha-live-empty"><Activity size={22} /><b>{state === 'loading' ? 'Reading the live market' : 'Market data is unavailable'}</b><span>{state === 'loading' ? 'The chart appears when market data is available.' : 'Refresh prices to try again.'}</span></div>}</div></section><div className="alpha-metrics"><div><span>ASSETS TRACKED</span><b>{state === 'live' ? String(prices.length).padStart(2, '0') : '—'}</b></div><div><span>24H CHANGE</span><b>{state === 'live' ? 'AVAILABLE' : 'UNAVAILABLE'}</b></div><div><span>MOVE WINDOW</span><b>24 HOURS</b></div></div><section className="alpha-movers card-surface"><div className="section-card-heading"><div><span className="small-label">NOTABLE MOVEMENT</span><h2>Where attention is gathering.</h2></div><span className="muted-caption">Largest absolute changes · 24h</span></div>{movers.length ? movers.map((coin, index) => <div className="mover-row" key={coin.id}><span className="mover-index">0{index + 1}</span><img src={coin.image} alt="" /><b>{coin.name}</b><span className="mover-chart"><Sparkline data={coin.sparkline} positive={coin.change >= 0} /></span><b className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</b></div>) : <div className="table-empty">Live data is unavailable right now.</div>}</section></div>
}

function Exchange({ services, totals, state, query, setQuery, category, setCategory, refresh, onOpenPayments, onOpenWallets, connectedWallets, accountScope }: {
  services: Service[]; totals: ReturnType<typeof catalogCounts>; state: string; query: string; setQuery: (value: string) => void;
  category: string; setCategory: (value: string) => void; refresh: () => void; onOpenPayments: () => void; onOpenWallets: () => void;
  connectedWallets: readonly ConnectedExternalWallet[]; accountScope: string;
}) {
  const categories = ['All services','Verification','Intelligence','Risk','Agent Services','Transactions','Financial Services']
  const [selectedId, setSelectedId] = useState<string>()
  const [inputText, setInputText] = useState('{\n  "record": {}\n}')
  const selected = state === 'live' && selectedId ? services.find(service => service.id === selectedId) : undefined
  const terms = selected ? catalogPrice(selected) : undefined
  const sellerService = selected?.id?.startsWith('external.') === true
  const supportedSeller = sellerService && supportsSellerCheckout(selected)
  const canRun = (!sellerService || supportedSeller) && (terms?.kind === 'paid' || terms?.kind === 'free')
  const paid = canRun && terms?.kind === 'paid'

  function selectService(service: Service) {
    if (service.id === privatePayServiceId) { onOpenPayments(); return }
    setSelectedId(service.id)
    setInputText(serviceInputTemplate(service))
  }

  return <div className="exchange-page"><section className="exchange-hero"><div className="exchange-hero-copy">
    <span className="exchange-status"><i className={state === 'live' ? 'is-live' : ''} />{state === 'live' ? 'MARKETPLACES CONNECTED' : state === 'loading' ? 'CONNECTING TO MARKETPLACES' : 'MARKETPLACES UNAVAILABLE'}</span>
    <h2>Marketplace services</h2>
    <p>Choose a service, review its quote, and track payment and delivery. Providers can publish inspection, research, and information tools here.</p>
    <a className="button-secondary exchange-seller-link" href={`${PRIVATEPAY_ORIGIN}/sellers`} target="_blank" rel="noopener noreferrer">Open seller workspace <ExternalLink size={15} aria-hidden="true" /></a>
  </div><div className="exchange-orbit"><div className="exchange-orbit-ring ring1" /><div className="exchange-orbit-ring ring2" /><div className="exchange-core"><Mark size={42} /></div><div className="orbit-token token-a"><ShieldCheck size={15} /></div><div className="orbit-token token-b"><Command size={15} /></div><div className="orbit-token token-c"><Activity size={15} /></div></div></section><div className="catalog-toolbar"><div className="catalog-count"><span className="eyebrow-dot" /><b>{state === 'live' ? totals.capabilities : '—'}</b> capabilities {state === 'live' && <small>({totals.paid} paid · {totals.free} free){totals.paymentService && ' · PrivatePAY payment service'}</small>} <button className="refresh-inline" onClick={refresh}><RefreshCw size={13} /> Refresh</button></div><div className="catalog-search"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Describe what you need or filter services" /></div><div className="category-scroll">{categories.map(tab => <button key={tab} className={tab === category ? 'chosen' : ''} onClick={() => setCategory(tab)}>{tab}</button>)}</div></div>{selected && <section className="service-detail card-surface"><div className="service-detail-head"><div><span className="small-label">SELECTED LIVE CAPABILITY</span><h2>{selected.title ?? selected.name ?? selected.id}</h2><p>{selected.summary ?? selected.description ?? 'A live marketplace service.'}</p></div><button className="icon-button" onClick={() => setSelectedId(undefined)} aria-label="Close service details"><X size={16} /></button></div><details className="service-detail-advanced"><summary>Service and network details</summary><div className="service-detail-meta"><span><b>{selected.id}</b> · {selected.category ?? 'PDAO service'}</span><span>{terms?.label}</span><span>{selected.status}</span><span>Target networks: {catalogNetworks(selected).targets}</span><span>Payment network: {catalogNetworks(selected).payment}</span><span>{selected.input ?? 'Structured input'}</span></div></details><div className="service-run-grid"><div>{selected.id?.startsWith('verify.') ? <VerificationInputEditor service={selected} value={inputText} onChange={setInputText} /> : <ServiceInputEditor service={selected} value={inputText} onChange={setInputText} />}</div><div className="service-run-side"><div className="service-run-note"><ShieldCheck size={16} /><span><b>{sellerService ? 'Seller listing' : paid ? 'Quote first' : canRun ? 'Read-only execution' : 'Price unavailable'}</b><small>{sellerService ? supportedSeller ? 'Registered seller. Review the exact buyer total, Exchange fees, and seller proceeds before payment.' : 'This listing is outside the supported Solana Mainnet USDC checkout.' : paid ? 'Review the exact quote and selected payer before approving payment.' : canRun ? 'Run this capability without a payment.' : 'Refresh the catalog to check current pricing before running this capability.'}</small></span></div></div></div></section>}
    <ExchangePurchases key={accountScope} accountScope={accountScope} connectedWallets={connectedWallets} onOpenWallets={onOpenWallets} inputText={inputText}
      service={selected?.id && canRun ? { id: selected.id, title: selected.title ?? selected.name ?? selected.id, kind: paid ? 'paid' : 'free',
        inputSchema: selected.input_schema,
        ...(supportedSeller ? { seller: true as const, catalogPrice: terms?.label } : {}) } : undefined} />
    {state === 'live' ? <div className="service-grid">{services.map((service, index) => <ServiceCard key={service.id ?? index} service={service} onSelect={selectService} />)}{!services.length && <div className="table-empty">No catalog entries match this filter.</div>}</div> : <div className="service-empty card-surface"><Compass size={25} /><b>{state === 'loading' ? 'Loading live service catalog' : 'Could not reach the live catalog'}</b><p>Catalog details and prices come from the marketplace provider.</p><button className="button-secondary" onClick={refresh}><RefreshCw size={14} /> Try again</button></div>}</div>
}
function ServiceCard({ service, onSelect }: { service: Service; onSelect: (service: Service) => void }) {
  const paymentService = service.id === privatePayServiceId
  const title = paymentService ? 'PrivatePAY' : service.title ?? service.name ?? service.id ?? 'PDAO service'
  const terms = catalogPrice(service)
  const networks = catalogNetworks(service)
  const href = paymentService ? undefined : catalogPublicLink(service.public_url)
  return <article className="service-card card-surface"><button className="service-card-main" onClick={() => onSelect(service)}><div className="service-card-top"><span className="service-icon"><Command size={20} /></span><span className="service-category">{paymentService ? 'Payment service' : service.category ?? 'PDAO service'}</span></div><h3>{title}</h3><p>{paymentService ? 'Pay a merchant request with a protected payment.' : service.summary ?? service.description ?? 'A marketplace service.'}</p></button><details className="service-card-details"><summary>Service details</summary><div className="service-card-networks"><span>Service: {service.id ?? 'PDAO service'}</span><span>Target networks: {networks.targets}</span><span>Payment network: {networks.payment}</span>{service.status && <span>{service.status}</span>}</div></details><div className="service-card-footer"><span><b>{terms.label}</b></span><div className="service-card-actions"><button className="service-card-link" onClick={() => onSelect(service)} aria-label={paymentService ? 'Open PrivatePAY payments' : `Open ${title}`}><ArrowRight size={15} /></button>{href ? <a className="service-card-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={`View public ${title}`}><ArrowUpRight size={17} /></a> : null}</div></div></article>
}

function Wallets({ onToast, standardWallets, evmProviders, connectedWallets, onViewBalances, connectionAttempts, mobileWalletSetup, mobileWalletSetupError, extensionRuntime, accountScope, openOnDeviceTools, openPrivateBalance, initialSendDraft, onSignInForImport, onConnectSolana, onConnectEvm, onRemoteSession, onConnectEmbedded, onDisconnectExternal, onRescanWallets }: {
  initialSendDraft?: NativeSendDraft
  onToast: (message: string) => void
  standardWallets: readonly StandardWallet[]
  evmProviders: EvmProviderOption[]
  connectedWallets: ConnectedExternalWallet[]
  onViewBalances: () => void
  connectionAttempts: WalletConnectionAttempts
  mobileWalletSetup: MobileWalletAdapterSetup | null
  mobileWalletSetupError: string
  extensionRuntime: boolean
  accountScope: string
  openOnDeviceTools: boolean
  openPrivateBalance: boolean
  onSignInForImport?: () => void
  onConnectSolana: (wallet: StandardWallet) => void
  onConnectEvm: (provider: EvmProviderOption) => void
  onRemoteSession: (handle: WalletConnectSignerHandle) => Promise<void>
  onConnectEmbedded: () => void
  onDisconnectExternal: (id: string) => void
  onRescanWallets: () => void
}) {
  const [records, setRecords] = useState<WalletRecord[]>([])
  const [privacyToolsOpen, setPrivacyToolsOpen] = useState(false)
  const [action, setAction] = useState<VaultAction | null>(null)
  const [verifiedWalletId, setVerifiedWalletId] = useState<string | null>(null)
  const [storageError, setStorageError] = useState('')
  const [importMode, setImportMode] = useState<'file' | 'watch' | null>(null)
  const exchangeEntry = useRef<HTMLButtonElement>(null)
  const watchEntry = useRef<HTMLButtonElement>(null)
  const closeExchangeImport = () => {
    const trigger = importMode === 'watch' ? watchEntry : exchangeEntry
    setImportMode(null)
    window.requestAnimationFrame(() => trigger.current?.focus())
  }

  const reload = async () => {
    try { const { listWallets } = await import('./lib/walletVault'); setRecords(await listWallets()) }
    catch { setStorageError('This browser does not provide secure local wallet storage.') }
  }
  useEffect(() => { void reload() }, [])

  return <div className="wallets-layout">
    {storageError && <p className="form-error" role="alert">{storageError}</p>}
    <section className="wallet-quick-start card-surface" aria-labelledby="wallet-quick-start-title">
      <div className="wallet-quick-start-copy">
        <span className="wallet-quick-start-mark"><KeyRound size={20} aria-hidden="true" /></span>
        <div>
          <h2 id="wallet-quick-start-title">Set up a wallet</h2>
          <p>Create a wallet or restore one you already own. Wallet secrets are encrypted on this device.</p>
        </div>
      </div>
      <div className="wallet-quick-start-actions">
        <button id="portfolio-wallet-create" type="button" className="button-primary" onClick={event => setAction({ mode: 'create', launcher: event.currentTarget })}><Plus size={16} aria-hidden="true" /> Create wallet</button>
        <button id="on-device-wallet-restore" type="button" className="button-secondary" onClick={event => setAction({ mode: 'import', launcher: event.currentTarget })}><Wallet size={16} aria-hidden="true" /> Restore with recovery phrase</button>
        <button id="on-device-wallet-import-key" type="button" className="button-secondary" onClick={event => setAction({ mode: 'import-key', launcher: event.currentTarget })}><KeyRound size={16} aria-hidden="true" /> Import private key</button>
      </div>
    </section>
    <WalletConnections accountScope={accountScope} walletRecords={records} standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets} onViewBalances={onViewBalances} connectionAttempts={connectionAttempts} mobileWalletSetup={mobileWalletSetup} mobileWalletSetupError={mobileWalletSetupError} extensionRuntime={extensionRuntime} onConnectSolana={onConnectSolana} onConnectEvm={onConnectEvm} onRemoteSession={onRemoteSession} onConnectEmbedded={onConnectEmbedded} onDisconnect={onDisconnectExternal} onRescan={onRescanWallets} onToast={onToast} />
    <details className="wallet-exchange-entry wallet-disclosure card-surface">
      <summary><ArrowDownLeft size={17} aria-hidden="true" /> Import and watch <ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="wallet-exchange-entry-summary">
        <div>
          <p>Import a Coinbase balance statement or follow a public address without signing access.</p>
        </div>
        <div className="wallet-exchange-entry-actions">
          <button type="button" ref={exchangeEntry} className="button-secondary" aria-expanded={importMode === 'file'} aria-controls="wallet-exchange-panel" onClick={() => setImportMode('file')}>Import Coinbase statement</button>
          <button type="button" ref={watchEntry} className="button-secondary" aria-expanded={importMode === 'watch'} aria-controls="wallet-exchange-panel" onClick={() => setImportMode('watch')}>Watch a public address</button>
        </div>
      </div>
      <div id="wallet-exchange-panel" hidden={!importMode}>
        {importMode && <Suspense fallback={<p role="status">Opening import tools…</p>}>
          <WalletExchangePanel key={`${accountScope}:${importMode}`} accountScope={accountScope} mode={importMode} onClose={closeExchangeImport} onSignIn={onSignInForImport} />
        </Suspense>}
      </div>
    </details>
    {records.length > 0 && <details className="wallet-local-tools wallet-disclosure card-surface" open={openOnDeviceTools || records.length > 0 ? true : undefined}>
      <summary><KeyRound size={17} aria-hidden="true" /> Saved wallets <ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="wallet-records">{records.map(record => <article className="wallet-record" key={record.id}>
        <div className="record-heading"><span className="record-chain"><Mark size={24} /></span><div><b>PDAO Wallet</b><small>Created {new Date(record.createdAt).toLocaleDateString()}</small></div><button className="record-unlock" onClick={event => setAction({ mode: 'unlock', launcher: event.currentTarget, record })}>Unlock wallet</button></div>
        {record.solanaAddress && <div className="wallet-record-address"><span><i className="solana-dot" /> Solana</span><PublicWalletAddress address={record.solanaAddress} label="Solana" copyLabel="Copy Solana address" onToast={onToast} /></div>}
        {record.evmAddress && <div className="wallet-record-address"><span><i className="evm-dot" /> EVM</span><PublicWalletAddress address={record.evmAddress} label="EVM" copyLabel="Copy EVM address" onToast={onToast} /></div>}
        <div className="record-actions"><span>{verifiedWalletId === record.id ? <><i className="status-light live" /> Wallet unlocked locally</> : 'Encrypted on this device'}</span><button onClick={() => {
          if (!window.confirm('Remove this encrypted wallet from this device? Make sure you have its recovery phrase or private key backed up first.')) return
          void import('./lib/walletVault').then(({ removeWallet }) => removeWallet(record.id)).then(() => {
            setRecords(items => items.filter(item => item.id !== record.id))
            if (verifiedWalletId === record.id) setVerifiedWalletId(null)
          })
        }}>Remove</button></div>
        <div className="wallet-key-export-actions">
          {(!record.keyKind || record.keyKind === 'mnemonic') && <button type="button" className="text-action" onClick={event => setAction({ mode: 'export-phrase', launcher: event.currentTarget, record })}>Export recovery phrase</button>}
          {record.solanaAddress && <button type="button" className="text-action" onClick={event => setAction({ mode: 'export-key', launcher: event.currentTarget, record, chain: 'solana' })}>Export Solana private key</button>}
          {record.evmAddress && <button type="button" className="text-action" onClick={event => setAction({ mode: 'export-key', launcher: event.currentTarget, record, chain: 'evm' })}>Export EVM private key</button>}
        </div>
      </article>)}</div>
    </details>}
    <PrivateBalanceDisclosure key={accountScope} records={records} accountScope={accountScope} onAuthorize={onSignInForImport} initiallyOpen={openPrivateBalance} />
    <details className="wallet-disclosure card-surface" onToggle={event => setPrivacyToolsOpen(event.currentTarget.open)}>
      <summary>
        <LockKeyhole size={20} aria-hidden="true" />
        <span>Privacy tools</span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {privacyToolsOpen && <Suspense fallback={<p role="status">Opening privacy transactions…</p>}>
        <div key={accountScope}>
          <SprRegistration records={records} />
          <SprDeposit records={records} />
          <SprSpend records={records} />
        </div>
      </Suspense>}
    </details>
    <SendNative key={initialSendDraft ? `${initialSendDraft.network}:${initialSendDraft.to}:${initialSendDraft.amount}` : 'manual'} records={records} connectedWallets={connectedWallets} initialDraft={initialSendDraft} />
    <ReceiveAddresses records={records} connectedWallets={connectedWallets} onToast={onToast} />
    {action && <LocalWalletDialog action={action} onClose={() => setAction(null)} onSaved={record => {
      setRecords(existing => [...existing, record])
      onToast('Wallet encrypted and saved on this device.')
    }} onUnlocked={record => {
      setVerifiedWalletId(record.id)
      onToast('Passphrase verified. You can approve a transaction on this device after reviewing it.')
    }} />}
  </div>
}

function WalletExchangePanel({ accountScope, mode, onClose, onSignIn }: {
  accountScope: string
  mode: 'file' | 'watch'
  onClose: () => void
  onSignIn?: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    panel.current?.querySelector<HTMLElement>('#exchange-import-heading')?.focus()
  }, [])
  return <div ref={panel}><ExchangeAccountImport accountScope={accountScope} initialMode={mode} onClose={onClose} onSignIn={onSignIn} /></div>
}

function ReceiveAddresses({ records, connectedWallets, onToast }: { records: WalletRecord[]; connectedWallets: ConnectedExternalWallet[]; onToast: (message: string) => void }) {
  useLayoutEffect(() => {
    // Loading the local vault expands the on-device tools above this heading.
    const heading = document.activeElement
    if (records.length && heading?.id === 'portfolio-wallet-receive') {
      heading.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
  }, [records.length])
  const addresses = [
    ...records.flatMap(record => [
      ...(record.solanaAddress ? [{ id: `local-sol-${record.id}`, name: 'PDAO Wallet', network: 'Solana', address: record.solanaAddress }] : []),
      ...(record.evmAddress ? [{ id: `local-evm-${record.id}`, name: 'PDAO Wallet', network: 'Ethereum · Base · Arbitrum', address: record.evmAddress }] : []),
    ]),
    ...connectedWallets.map(wallet => ({ id: wallet.id, name: wallet.name, network: externalWalletNetwork(wallet), address: wallet.address })),
  ]
  return <section id="receive-assets" className="receive-addresses card-surface"><div className="section-card-heading"><div><span className="small-label">RECEIVE</span><h2 id="portfolio-wallet-receive" tabIndex={-1}>Receive assets</h2></div><span className="heading-icon"><ArrowDownLeft size={17} /></span></div><p>Choose the matching network when sending. Your EVM address works on Ethereum, Base, and Arbitrum. Never share your recovery phrase or private key.</p>{addresses.length ? <div className="receive-address-list">{addresses.map(item => <article key={item.id}><span><b>{item.name}</b><small>{item.network}</small></span><PublicWalletAddress address={item.address} label={`${item.name} ${item.network}`} onToast={onToast} /></article>)}</div> : <div className="holdings-message">Create or connect a wallet to display a receive address.</div>}</section>
}

function externalWalletNetwork(wallet: ConnectedExternalWallet) {
  if (wallet.chain === 'evm') return ({ '0x1': 'Ethereum Mainnet', '0x2105': 'Base Mainnet', '0xa4b1': 'Arbitrum One' } as Record<string, string>)[wallet.chainId.toLowerCase()] ?? `EVM · ${wallet.chainId}`
  const network = wallet.solanaChain?.split(':')[1] ?? 'mainnet'
  return network === 'mainnet' ? 'Solana' : `Solana · ${network}`
}

function copyFromSelection(address: string) {
  const field = document.createElement('textarea')
  const previousFocus = document.activeElement
  field.value = address
  field.readOnly = true
  field.tabIndex = -1
  field.dir = 'ltr'
  field.className = 'wallet-copy-buffer'
  field.setAttribute('aria-hidden', 'true')
  document.body.append(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    field.setSelectionRange(0, address.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true })
  }
}

async function writePublicAddress(address: string) {
  // The synchronous path keeps Android WebView’s copy inside the user's tap.
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  if (nativeAndroid && copyFromSelection(address)) return true
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(address)
      return true
    }
  } catch {
    // A permission-restricted context can still support selection-based copy.
  }
  return !nativeAndroid && copyFromSelection(address)
}

function PublicWalletAddress({ address, label, addressType = 'public address', copyLabel, onToast }: { address: string; label: string; addressType?: 'public address' | 'mint address'; copyLabel?: string; onToast: (message: string) => void }) {
  const addressNode = useRef<HTMLElement>(null)
  const copy = async () => {
    if (await writePublicAddress(address)) {
      onToast(addressType === 'mint address' ? 'Mint address copied.' : 'Public address copied.')
      return
    }
    if (addressNode.current) {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(addressNode.current)
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
    onToast(`Clipboard access is unavailable. Select and copy the ${addressType} manually.`)
  }
  return <div className="public-wallet-address">
    <code dir="ltr" ref={addressNode}>{address}</code>
    <button type="button" className="button-secondary public-address-copy" aria-label={copyLabel ?? `Copy ${label} ${addressType}`} onClick={() => void copy()}><Copy size={14} /> Copy</button>
  </div>
}

const ecosystemAgentLinks = [
  { label: 'Marketplace', href: `${PRIVATEPAY_ORIGIN}/marketplace`, icon: Store },
  { label: 'Connect', href: `${PRIVATEPAY_ORIGIN}/connect`, icon: Link2 },
  { label: 'A2A discovery', href: `${PRIVATEPAY_ORIGIN}/a2a`, icon: Network },
]
function EcosystemResources({ detailsRef }: {
  detailsRef: React.Ref<HTMLDetailsElement>
}) {
  return <details className="ecosystem-resources" id="ecosystem-resources" ref={detailsRef}>
    <summary><Mark size={22} /> Community &amp; support <ChevronDown size={16} aria-hidden="true" /></summary>
    <nav className="ecosystem-links ecosystem-primary-links" aria-label="Community and support">
      <a href={`${import.meta.env.BASE_URL}community.html`}><UsersRound size={16} aria-hidden="true" /> Community</a>
      <a href="#help?support"><LifeBuoy size={16} aria-hidden="true" /> Support center</a>
    </nav>
    <nav className="ecosystem-links" aria-label="PDAO Wallet resources">
      <a href={`${import.meta.env.BASE_URL}llms.txt`} target="_blank" rel="noopener noreferrer"><BookOpen size={16} aria-hidden="true" /> Wallet guide</a>
      <a href="#help?privacy"><ShieldCheck size={16} aria-hidden="true" /> Privacy</a>
      <a href="#help?terms"><BookOpen size={16} aria-hidden="true" /> Terms</a>
    </nav>
    <nav className="ecosystem-links" aria-label="Agent Exchange">
      {ecosystemAgentLinks.map(({ label, href, icon: Icon }) => <a key={href} href={href} target="_blank" rel="noopener noreferrer"><Icon size={16} aria-hidden="true" /> {label}</a>)}
    </nav>
  </details>
}

function WalletProviderButton({ id, name, icon, connected, mobileChooser = false, nativeWallet = false, busy = false, attempt, onConnect }: { id: string; name: string; icon: string; connected: boolean; mobileChooser?: boolean; nativeWallet?: boolean; busy?: boolean; attempt?: WalletConnectionAttempt; onConnect: () => void }) {
  const pending = attempt?.state === 'pending'
  const error = attempt?.state === 'failed' ? attempt.message : undefined
  const label = connected ? 'Connected' : pending ? 'Connecting…' : mobileChooser ? 'Open wallet chooser' : 'Connect'
  return <div className="wallet-provider-entry">
    <button type="button" className="wallet-provider-option" onClick={onConnect} disabled={connected || pending || busy} aria-describedby={error ? `${id}-error` : undefined}>
      {icon ? <img src={icon} alt="" /> : <Wallet size={24} aria-hidden="true" />}
      <span><b>{name}</b><small>{connected ? 'Connected to this app' : pending ? 'Waiting for wallet approval' : nativeWallet ? 'Installed on this device' : mobileChooser ? 'Choose a compatible Solana wallet on your device' : 'Detected in this browser'}</small></span>
      <span className={connected ? 'provider-state connected' : 'provider-state'}>{label}</span>
    </button>
    {error && <p id={`${id}-error`} className="wallet-provider-error" role="alert" dir="auto">{error}</p>}
  </div>
}

function WalletConnections({ accountScope, walletRecords, standardWallets, evmProviders, connectedWallets, onViewBalances, connectionAttempts, mobileWalletSetup, mobileWalletSetupError, extensionRuntime, onConnectSolana, onConnectEvm, onRemoteSession, onConnectEmbedded, onDisconnect, onRescan, onToast }: {
  accountScope: string
  walletRecords: WalletRecord[]
  standardWallets: readonly StandardWallet[]
  evmProviders: EvmProviderOption[]
  connectedWallets: ConnectedExternalWallet[]
  onViewBalances: () => void
  connectionAttempts: WalletConnectionAttempts
  mobileWalletSetup: MobileWalletAdapterSetup | null
  mobileWalletSetupError: string
  extensionRuntime: boolean
  onConnectSolana: (wallet: StandardWallet) => void
  onConnectEvm: (provider: EvmProviderOption) => void
  onRemoteSession: (handle: WalletConnectSignerHandle) => Promise<void>
  onConnectEmbedded: () => void
  onDisconnect: (id: string) => void
  onRescan: () => void
  onToast: (message: string) => void
}) {
  const compatibleSolana = standardWallets.filter(wallet => wallet.chains.includes('solana:mainnet') && Boolean(wallet.features['standard:connect']))
  const embeddedAttempt = connectionAttempts.embedded
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  const browserWalletImportIntent = isBrowserWalletImportIntent(window.location.search)
  const browserWalletImport = extensionRuntime && !nativeAndroid &&
    typeof globalThis.chrome?.permissions?.request === 'function' &&
    typeof globalThis.chrome?.tabs?.getCurrent === 'function'
  const walletConnectProject = window.PDAO_CONFIG.walletConnect?.projectId
  const nativeWallets = nativeAndroid ? compatibleSolana.filter(isRegisteredNativeMobileWallet) : []
  const nativePending = nativeWallets.some(wallet => connectionAttempts[getWalletProviderId(wallet)]?.state === 'pending')
  const [scanVersion, setScanVersion] = useState(0)
  const methods = useRef<HTMLDetailsElement>(null)
  const openMethods = () => {
    const panel = methods.current
    if (!panel) return
    panel.open = true
    panel.querySelector('summary')?.focus()
  }
  return <section className="wallet-connect-hub card-surface">
    <div className="wallet-hub-heading">
      <div className="wallet-hub-title"><span className="wallet-hub-mark"><Mark size={31} /></span><div><h2 id="portfolio-wallet-connect" tabIndex={-1}>{connectedWallets.length ? 'Connected accounts' : 'Connect a wallet'}</h2><p>{connectedWallets.length ? 'Review and copy your public addresses.' : 'Approve the connection in your wallet.'}</p></div></div>
      <button type="button" className="button-primary wallet-primary-connect" onClick={openMethods}><Wallet size={16} aria-hidden="true" /> {connectedWallets.length ? 'Connect another wallet' : nativeAndroid ? 'Choose a wallet' : 'Choose a connection'}</button>
    </div>
    {connectedWallets.length > 0 && <div className="external-wallet-grid">{connectedWallets.map(item => <article className="external-wallet-card" key={item.id}>
      <div className="external-wallet-brand">{item.icon ? <img src={item.icon} alt="" /> : <Wallet size={22} />}<span><b>{item.name}</b><small>{externalWalletNetwork(item)} · connected</small></span><i className="external-connected-dot" /></div>
      <PublicWalletAddress address={item.address} label={`${item.name} ${externalWalletNetwork(item)}`} onToast={onToast} />
      <button className="wallet-disconnect" onClick={() => onDisconnect(item.id)}>Disconnect from this app</button>
    </article>)}</div>}
    {connectedWallets.length > 0 && <div className="wallet-portfolio-link">
      <p>View on-chain balances for connected Mainnet accounts in your portfolio.</p>
      <button type="button" className="button-secondary" onClick={onViewBalances}>View Mainnet balances <ArrowRight size={15} aria-hidden="true" /></button>
    </div>}
    <details className="wallet-disclosure wallet-connection-options" ref={methods}
      open={browserWalletImportIntent || extensionRuntime}>
      <summary><Link2 size={17} aria-hidden="true" /> Connection options <ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="wallet-hub-actions"><button type="button" className="refresh-inline" onClick={() => { onRescan(); if (nativeAndroid) setScanVersion(current => current + 1) }} aria-label="Scan for wallets again"><RefreshCw size={13} /> Scan again</button></div>
    {nativeAndroid && <div className="wallet-provider-group" role="group" aria-label="Connect a Solana wallet">
      <div className="wallet-provider-title"><span className="wallet-chain-icon solana-chain" aria-hidden="true">S</span><div><b>Connect a Solana wallet</b><small>Approve the connection in the app you choose. Signing requires a separate approval.</small></div></div>
      {!nativeWallets.length && !mobileWalletSetupError && <p className="wallet-provider-context" role="status">{mobileWalletSetup === 'unavailable'
        ? 'No compatible Solana wallet detected. Open PDAO in the same phone profile as your wallets, then scan again.'
        : 'Checking for installed Solana wallets…'}</p>}
      {mobileWalletSetupError && <p className="wallet-provider-error" role="alert" dir="auto">{mobileWalletSetupError}</p>}
      {nativeWallets.map(wallet => {
        const id = getWalletProviderId(wallet)
        const connected = connectedWallets.some(item => item.chain === 'solana' && item.wallet === wallet)
        return <WalletProviderButton key={id} id={id} name={wallet.name} icon={wallet.icon} connected={connected}
          nativeWallet busy={nativePending} attempt={connectionAttempts[id]} onConnect={() => onConnectSolana(wallet)} />
      })}
    </div>}
    {browserWalletImport && <Suspense fallback={<p className="wallet-provider-context" role="status">Loading browser wallet import…</p>}>
      <ChromeWalletAccountImport accountScope={accountScope} onToast={onToast} />
    </Suspense>}
    {!nativeAndroid && /android/i.test(navigator.userAgent) && mobileWalletSetup === 'unsupported-browser' &&
      <p className="wallet-provider-context" role="status">Open PDAO Wallet in Chrome for Android to connect a Solana wallet from this browser.</p>}
    {!nativeAndroid && /android/i.test(navigator.userAgent) && mobileWalletSetup === 'unavailable' &&
      <p className="wallet-provider-context" role="status">No compatible Solana wallet was detected. Install a supported wallet in this browser profile, then scan again.</p>}
    {!nativeAndroid && mobileWalletSetupError && <p className="wallet-provider-error" role="alert" dir="auto">{mobileWalletSetupError}</p>}
    {walletConnectProject && /^[a-f0-9]{32}$/i.test(walletConnectProject) &&
      <Suspense fallback={<p role="status">Loading app connections…</p>}>
        <WalletConnectSigning key={`${accountScope}:${walletConnectProject}`} accountScope={accountScope} projectId={walletConnectProject} walletRecords={walletRecords} onSession={onRemoteSession} />
      </Suspense>}
    <div className={nativeAndroid ? 'wallet-provider-group native-wallet-import' : undefined}>
      {nativeAndroid && <div className="wallet-provider-title"><span className="wallet-chain-icon evm-chain" aria-hidden="true"><Link2 size={16} /></span><div><b>Import a public address</b></div></div>}
      {walletConnectProject && /^[a-f0-9]{32}$/i.test(walletConnectProject)
        ? <Suspense fallback={<p className="wallet-provider-context" role="status">Loading public address import…</p>}>
          <WalletConnectAccountImport key={`${accountScope}:${walletConnectProject}`} projectId={walletConnectProject} accountScope={accountScope} onToast={onToast} scanVersion={scanVersion} />
        </Suspense>
        : <p className="wallet-provider-context">{nativeAndroid
          ? 'Public address import is unavailable in this version. Use “Watch a public address” under Import and watch.'
          : 'Public address import is unavailable right now. You can still watch a public address.'}</p>}
    </div>
    {window.PDAO_CONFIG.web3auth.enabled && <>
    <div className="wallet-embedded-option"><div><b>PDAO embedded wallet</b><small>Create or connect a separate wallet. This is independent from signing in to your account.</small></div><button className="button-secondary" onClick={onConnectEmbedded} disabled={embeddedAttempt?.state === 'pending'} aria-describedby={embeddedAttempt?.state === 'failed' ? 'embedded-wallet-error' : undefined}>{embeddedAttempt?.state === 'pending' ? 'Connecting…' : 'Create or connect'}</button></div>
      {embeddedAttempt?.state === 'failed' && <p id="embedded-wallet-error" className="wallet-provider-error" role="alert" dir="auto">{embeddedAttempt.message}</p>}
    </>}
    {!nativeAndroid && (compatibleSolana.length > 0 || evmProviders.length > 0 ? <div className="wallet-provider-columns">
      {compatibleSolana.length > 0 && <div className="wallet-provider-group">
        <div className="wallet-provider-title"><span className="wallet-chain-icon solana-chain" aria-hidden="true">S</span><div><b>Solana wallets</b></div></div>
        {compatibleSolana.map(wallet => {
          const id = getWalletProviderId(wallet)
          const connected = connectedWallets.some(item => item.chain === 'solana' && item.wallet === wallet)
          return <WalletProviderButton key={id} id={id} name={wallet.name} icon={wallet.icon} connected={connected} mobileChooser={wallet.name === 'Mobile Wallet Adapter'} attempt={connectionAttempts[id]} onConnect={() => onConnectSolana(wallet)} />
        })}
      </div>}
      {evmProviders.length > 0 && <div className="wallet-provider-group">
        <div className="wallet-provider-title"><span className="wallet-chain-icon evm-chain" aria-hidden="true">Ξ</span><div><b>EVM wallets</b></div></div>
        {evmProviders.map(option => {
          const id = getWalletProviderId(option.provider)
          const connected = connectedWallets.some(item => item.chain === 'evm' && item.provider === option.provider)
          return <WalletProviderButton key={id} id={id} name={option.info.name} icon={option.info.icon} connected={connected} attempt={connectionAttempts[id]} onConnect={() => onConnectEvm(option)} />
        })}
      </div>}
    </div> : !browserWalletImport && <p className="wallet-provider-context">No compatible wallet was detected in this browser. Use “Watch a public address” under Import and watch.</p>)}
    </details>
  </section>
}

const botTabs = ['Trade', 'Policy', 'Vault', 'Team Bots'] as const
type BotTab = typeof botTabs[number]
function BotsWorkspace({ accountScope, connectedWallets, prices, catalog, onToast, onNavigate, onOpenTradeDesk, onOpenPrivateBalance, onAuthorizePlans }: { accountScope: string; connectedWallets: ConnectedExternalWallet[]; prices: Market[]; catalog: BotStatusRead<BotCatalogService[]>; onToast: (message: string) => void; onNavigate: (section: Section) => void; onOpenTradeDesk: (venue: TradeVenue) => void; onOpenPrivateBalance: () => void; onAuthorizePlans?: () => void }) {
  const [tab, setTab] = useState<BotTab>('Trade')
  const [savedPolicy, setSavedPolicy] = useState(() => readBotPolicyState(accountScope))
  const [draft, setDraft] = useState<Partial<BotPolicy>>({})
  const [attemptedSave, setAttemptedSave] = useState(false)
  const policy = { ...savedPolicy.value, ...draft }
  const limitErrors = botLimitErrors(policy)
  const showLimitErrors = attemptedSave || Object.keys(botLimitErrors(savedPolicy.value)).length > 0
  const savedPrivacyMode = savedPolicy.value.privacyMode
  const policySaved = savedPolicy.saved && (Object.keys(draft) as (keyof BotPolicy)[]).every(key => policy[key] === savedPolicy.value[key])
  const solanaPolicy = policy.network === 'Solana Mainnet'
  const publicDesksAllowed = solanaPolicy && policy.privacyMode !== 'private_only' && savedPrivacyMode !== 'private_only'
  useEffect(() => {
    const syncPolicy = (event: StorageEvent) => {
      if (event.key !== botPolicyKey(accountScope) && event.key !== null) return
      setSavedPolicy(readBotPolicyState(accountScope))
    }
    window.addEventListener('storage', syncPolicy)
    return () => window.removeEventListener('storage', syncPolicy)
  }, [accountScope])
  const [team, setTeam] = useState<TeamBot[]>(() => readTeamBots(accountScope))
  const [selectedBotId, setSelectedBotId] = useState(() => {
    try { return localStorage.getItem(`pdao-selected-bot-v1:${encodeURIComponent(accountScope)}`) ?? 'lead' }
    catch { return 'lead' }
  })
  const [secrets, setSecrets] = useState<import('./lib/walletVault').BotSecretRecord[]>([])
  const [secretLabel, setSecretLabel] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [vaultPassphrase, setVaultPassphrase] = useState('')
  const [unlockPassphrase, setUnlockPassphrase] = useState('')
  const [unlockError, setUnlockError] = useState('')
  const [revealed, setRevealed] = useState<{ id: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [autopilot, setAutopilot] = useState<BotStatusRead<PrivatePayAutopilotStatus>>({ state: 'loading' })
  const autopilotRequest = useRef(0)
  const [botHistory, setBotHistory] = useState<(AskHistoryMessage & { sources?: ResearchSource[] })[]>([])
  const botRequest = useRef<AbortController | null>(null)
  const [botAiBusy, setBotAiBusy] = useState(false)
  const [talking, setTalking] = useState(false)
  const [botAiError, setBotAiError] = useState('')
  const [botNotice, setBotNotice] = useState('')
  const [botQuestion, setBotQuestion] = useState('')
  const [botLanguage, setBotLanguage] = useState<string>(DIRECT_VOICE_LANGUAGES[0][0])
  const [researchTopic, setResearchTopic] = useState<string | null>(null)

  const refreshVault = async () => {
    try { const { listBotSecrets } = await import('./lib/walletVault'); setSecrets(await listBotSecrets()) }
    catch { setError('Encrypted local storage is unavailable in this browser.') }
  }
  const refreshAutopilot = async () => {
    const request = ++autopilotRequest.current
    setAutopilot({ state: 'loading' })
    const status = await readPrivatePayAutopilot()
    if (request === autopilotRequest.current) setAutopilot(status)
  }
  useEffect(() => { void refreshVault(); void refreshAutopilot() }, [])

  const updatePolicy = <K extends keyof BotPolicy>(key: K, value: BotPolicy[K]) => setDraft(current => {
    const next = { ...current }
    if (value === savedPolicy.value[key]) delete next[key]
    else next[key] = value
    return next
  })
  const savePolicy = () => {
    const firstInvalid = botLimitFields.find(({ key }) => limitErrors[key])
    if (firstInvalid) {
      setAttemptedSave(true)
      setError('')
      document.getElementById(`bot-limit-${firstInvalid.key}`)?.focus()
      return
    }
    try { saveBotPolicy(accountScope, policy); setSavedPolicy({ value: policy, saved: true }); setAttemptedSave(false); setDraft({}); setError(''); onToast('Strategy policy saved on this device.') }
    catch { setError('Could not save the policy in this browser.') }
  }
  const saveLeadName = () => {
    try {
      const stored = readBotPolicyState(accountScope)
      if (policy.name === stored.value.name) return
      if ((!stored.saved && localStorage.getItem(botPolicyKey(accountScope)) !== null) || Object.keys(botLimitErrors(stored.value)).length) {
        onToast('Review the draft in Policy and use Save policy to save the new name.')
        return
      }
      const updated = { ...stored.value, name: policy.name }
      saveBotPolicy(accountScope, updated)
      setSavedPolicy({ value: updated, saved: true })
      setDraft(current => { const next = { ...current }; delete next.name; return next })
      setError('')
    } catch { setError('Could not save the bot name in this browser.') }
  }
  const saveTeam = (next: TeamBot[]) => {
    try { saveTeamBots(accountScope, next); setTeam(next); setError('') }
    catch { setError('Could not save team bots in this browser.') }
  }
  const addSecret = async () => {
    setBusy(true); setError('')
    try {
      const { saveBotSecret } = await import('./lib/walletVault')
      await saveBotSecret(secretLabel, secretValue, vaultPassphrase)
      setSecretLabel(''); setSecretValue(''); setVaultPassphrase(''); setRevealed(null)
      await refreshVault(); onToast('Secret encrypted and saved locally.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not encrypt this secret.') }
    finally { setBusy(false) }
  }
  const revealSecret = async (record: import('./lib/walletVault').BotSecretRecord) => {
    setError(''); setUnlockError(''); setRevealed(null)
    try {
      const { unlockBotSecret } = await import('./lib/walletVault')
      try {
        const value = await unlockBotSecret(record, unlockPassphrase)
        setRevealed({ id: record.id, value }); setUnlockPassphrase('')
      } catch (reason) { setUnlockError(reason instanceof Error ? reason.message : 'Could not unlock this secret.') }
    } catch { setError('Could not load the encrypted vault in this browser.') }
  }
  const routes = projectBotRoutes(catalog, policy.network)
  const agentRoutes = routes.state === 'ready' ? routes.value : []
  const relatedServices = agentRoutes.slice(0, 4)
  const routeTitle = (route: BotCatalogService) => route.title || route.name || route.id
  const routeSummary = routes.state === 'ready'
    ? `${agentRoutes.length} catalog routes for this network`
    : routes.state === 'loading' ? 'Checking marketplace services…' : botStatusFailureLabel(routes)
  const trading = projectBotTradingStatus(policy.network)
  const activeTeamBot = team.find(bot => bot.id === selectedBotId && bot.enabled)
  const activeBot = activeTeamBot ?? {
    id: 'lead', name: policy.name || 'Lead bot', role: 'Lead trader', strategy: policy.strategy,
    scope: 'Policy review and public evidence',
  }
  const countLabel = (count: BotStatusRead<number>) => count.state === 'ready'
    ? String(count.value)
    : count.state === 'loading' ? 'Checking…' : botStatusFailureLabel(count)
  const updateTeamBot = (id: string, update: Partial<TeamBot>) => saveTeam(team.map(item => item.id === id ? { ...item, ...update } : item))
  useEffect(() => {
    if (selectedBotId !== 'lead' && !team.some(bot => bot.id === selectedBotId && bot.enabled)) {
      setSelectedBotId('lead')
      return
    }
    try { localStorage.setItem(`pdao-selected-bot-v1:${encodeURIComponent(accountScope)}`, selectedBotId) }
    catch { /* The lead assistant remains available if local preference storage is unavailable. */ }
  }, [accountScope, selectedBotId, team])
  const removeTeamBot = (bot: TeamBot) => {
    const index = team.indexOf(bot)
    const neighbour = team[index + 1] ?? team[index - 1]
    document.getElementById(neighbour ? `team-toggle-${neighbour.id}` : 'team-add-bot')?.focus()
    saveTeam(team.filter(item => item.id !== bot.id))
  }
  const selectTab = (next: BotTab, focus = false) => {
    setTab(next); setError(''); setUnlockError('')
    if (focus) document.getElementById(`bot-tab-${botTabs.indexOf(next)}`)?.focus()
  }
  const toggleTeamBot = (bot: TeamBot) => {
    if (!bot.enabled && !agentRoutes.some(route => route.id === bot.routeId)) {
      onToast('Choose a current catalog route for this network before enabling this local profile.')
      return
    }
    saveTeam(team.map(item => item.id === bot.id ? { ...item, enabled: !item.enabled } : item))
  }
  const strategies = ['Momentum', 'DCA', 'Mean reversion', 'Launch scout', 'Copy-trade research', 'Custom']
  const networks = ['Solana Mainnet', 'Base', 'Ethereum']
  function planningFields(value: BotPolicy): Record<string, string> {
    const number = (raw: string, max: number) => {
      return parseBotLimit(raw, max)?.toString() ?? 'not configured'
    }
    const symbols = value.tokens.split(/[\s,]+/).filter(s => /^\$?[A-Za-z][A-Za-z0-9.-]{0,11}$/.test(s))
    return {
      Network: networks.includes(value.network) ? value.network : 'not configured',
      Strategy: strategies.includes(value.strategy) ? value.strategy : 'not configured',
      'Watch symbols': [...new Set(symbols)].join(', ') || 'none supplied',
      'Maximum order USD': number(value.maxOrder, 1_000_000), 'Daily budget USD': number(value.dailyBudget, 1_000_000),
      'Slippage bps': number(value.slippage, 10_000), 'Stop-loss %': number(value.stopLoss, 1_000),
      'Take-profit %': number(value.takeProfit, 1_000),
      'Execution privacy': value.network === 'Solana Mainnet' ? privacyChoices[value.privacyMode].label : 'not applicable',
    }
  }
  const fields = planningFields(policy)
  const describeFields = (entries: [string, string][]) => entries.map(([label, value]) => `${label}: ${value}`).join('; ')
  const previous = savedPolicy.saved && !policySaved
    ? Object.entries(planningFields(savedPolicy.value)).filter(([key, value]) => fields[key] !== value) : []
  const policyContext = `Selected assistant: ${activeBot.name}; role: ${activeBot.role}; strategy: ${activeBot.strategy}; scope: ${activeBot.scope}. This assistant provides suggestions only. It cannot place trades or sign, submit, or settle transactions. ${policySaved ? 'Saved policy' : 'Unsaved draft'} (planning only). ${describeFields(Object.entries(fields))}`
    + (previous.length ? `\nPreviously saved values for changed fields: ${describeFields(previous)}` : '')
  const questionPrefix = `${policyContext}\nUser question: `
  const questionLimit = Math.min(960, 1200 - questionPrefix.length)
  const reviewLanguage = DIRECT_VOICE_LANGUAGES.find(([locale]) => locale === botLanguage) ?? DIRECT_VOICE_LANGUAGES[0]
  const reviewQuestion = `Review my strategy, limits and risks. What should I verify before trading? Answer in ${reviewLanguage[1]}.`
  const question = botQuestion.trim()
  const watchListTooLong = questionLimit < 1 || (!question && questionLimit < reviewQuestion.length)
  const lengthError = watchListTooLong
    ? 'Shorten the watch list to include this policy in a review.'
    : question.length > questionLimit ? `Shorten your question to ${questionLimit} characters for this policy.` : ''

  // Replies and follow-ups belong to one customer's policy snapshot. Policy edits retire that context.
  useLayoutEffect(() => { setBotHistory([]); setBotAiError(''); setBotNotice('') }, [accountScope, policyContext, botLanguage])
  useLayoutEffect(() => {
    setBotAiBusy(false)
    return () => { botRequest.current?.abort(); botRequest.current = null }
  }, [accountScope, policyContext, botLanguage, tab])
  useLayoutEffect(() => { setBotQuestion(''); setResearchTopic(null) }, [accountScope, policy.network])

  const reviewPolicyWithAI = async () => {
    if (botRequest.current || talking || lengthError || (researchTopic !== null && researchTopic.trim().length < 2)) return
    const controller = new AbortController()
    botRequest.current = controller
    setBotAiBusy(true); setBotAiError(''); setBotNotice('')
    const prompt = question || reviewQuestion
    let message = questionPrefix + prompt
    if (!question) {
      const hints = marketChangeHints(prices)
      const marketContext = `\n24h USD market changes: ${hints}`
      if (hints && message.length + marketContext.length <= 1200) message = `${policyContext}${marketContext}\nUser question: ${prompt}`
    }
    try {
      const language = question ? typedLanguageFallback(question) : reviewLanguage[0]
      const body = buildAskBody(message, botHistory, [], language, researchTopic?.trim(), { context: 'bot_policy_review', interaction: 'conversation' })
      const result = await fetchPdaoReply(body, researchTopic !== null, controller.signal)
      if (controller.signal.aborted) return
      setBotHistory(current => [...current, { role: 'user', content: prompt }, { role: 'assistant', content: result.answer, sources: result.sources }])
      setBotQuestion('')
    } catch (reason) {
      if (!controller.signal.aborted) setBotAiError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.')
    } finally {
      if (botRequest.current === controller) { botRequest.current = null; setBotAiBusy(false) }
    }
  }
  const cancelBotReview = () => {
    botRequest.current?.abort()
    botRequest.current = null
    setBotAiBusy(false)
    setBotNotice('Request cancelled. You can try again when ready.')
  }

  return <section className="bots-workspace">
    <div className="bots-tabs" role="tablist" aria-label="Bot workspace">
      {botTabs.map((item, index) => <button type="button" key={item} role="tab" id={`bot-tab-${index}`}
        aria-controls={`bot-panel-${index}`} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1}
        className={tab === item ? 'active' : ''} onClick={() => selectTab(item)}
        onKeyDown={event => {
          const forward = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1
          let next: number
          switch (event.key) {
            case 'Home': next = 0; break
            case 'End': next = botTabs.length - 1; break
            case 'ArrowRight': next = index + forward; break
            case 'ArrowLeft': next = index - forward; break
            default: return
          }
          event.preventDefault()
          selectTab(botTabs[(next + botTabs.length) % botTabs.length], true)
        }}>{item}</button>)}
    </div>
    {botTabs.map((item, index) => item !== tab && <div key={item} role="tabpanel" id={`bot-panel-${index}`} aria-labelledby={`bot-tab-${index}`} hidden />)}
    <div role="tabpanel" id={`bot-panel-${botTabs.indexOf(tab)}`} aria-labelledby={`bot-tab-${botTabs.indexOf(tab)}`} tabIndex={0}>
    {tab === 'Policy' && <div className="bot-policy-layout">
      <div className="bot-policy-main">
        <section className="bot-research bot-panel card-surface" aria-labelledby="bot-assistant-title">
          <h2 id="bot-assistant-title">Trading assistant</h2>
          <label className="send-field">Assistant profile<select value={activeTeamBot?.id ?? 'lead'} onChange={event => setSelectedBotId(event.target.value)}>
            <option value="lead">{policy.name || 'Lead bot'} · lead</option>
            {team.filter(bot => bot.enabled).map(bot => <option key={bot.id} value={bot.id}>{bot.name} · {bot.role}</option>)}
          </select></label>
          <p id="bot-question-policy">{policySaved ? 'Using your saved policy.' : 'Using your unsaved draft.'} {activeBot.name} can suggest a strategy, review a limit, or assess a trade you’re considering.</p>
          {botHistory.length > 0 && <div className="bot-ai-answer" role="log" aria-label="Trading conversation" aria-live="polite">
            {botHistory.map((turn, i) => <div key={i}><b>{turn.role === 'user' ? 'You' : 'Trading assistant'}</b>
              <p dir="auto">{turn.content}</p>{turn.sources && <SourceLinks sources={turn.sources} />}</div>)}
          </div>}
          <label htmlFor="bot-research-question">Bot research question</label>
          <textarea id="bot-research-question" aria-describedby={lengthError && !watchListTooLong ? 'bot-question-policy bot-question-error' : 'bot-question-policy'}
            aria-invalid={lengthError && !watchListTooLong ? true : undefined} dir="auto"
            value={botQuestion} onChange={event => { setBotQuestion(event.target.value); setBotAiError(''); setBotNotice('') }} rows={2} disabled={botAiBusy}
            placeholder="How would my daily budget affect this strategy?" />
          <button type="button" className="button-primary" onClick={() => void reviewPolicyWithAI()}
            disabled={botAiBusy || talking || Boolean(lengthError) || (researchTopic !== null && researchTopic.trim().length < 2)}>
            <AgentAvatar size={16} thinking={botAiBusy} /> {botAiBusy ? 'Reviewing…' : botAiError ? (question ? 'Retry question' : 'Retry policy review') : question ? 'Send question' : 'Review policy'}
          </button>
          {botAiBusy && <button type="button" className="text-action" onClick={cancelBotReview}>Cancel request</button>}
          {(botAiBusy || botNotice) && <p role="status">{botAiBusy ? 'Waiting for the trading assistant…' : botNotice}</p>}
          {(lengthError || botAiError) && <p id="bot-question-error" className="form-error" role="alert">{lengthError || botAiError}</p>}
          <div className="assistant-tools">
            <AssistantVoice role="bot" researchActive={researchTopic !== null} policy={buildBotVoicePolicy({ ...policy, strategy: activeBot.strategy }, policySaved)}
              scopeKey={JSON.stringify([accountScope, policyContext])} language={botLanguage} onLanguageChange={setBotLanguage}
              disabled={botAiBusy} onActiveChange={setTalking} onSignIn={onAuthorizePlans} />
            <ResearchControls topic={researchTopic} onChange={setResearchTopic} disabled={botAiBusy || talking} />
          </div>
          <div className="primary-key-note" role="note"><ShieldCheck size={16} /><span>Suggestions are not orders. Review a fresh quote in the trading desk and approve each transaction in your wallet.</span></div>
          {policy.network === 'Solana Mainnet' && publicDesksAllowed && <div className="trade-venue-options" aria-label="Review a suggested Solana trade">
            <button type="button" onClick={() => onOpenTradeDesk('jupiter')}>Review a SOL or USDC trade</button>
            <button type="button" onClick={() => onOpenTradeDesk('pump')}>Review a Pump.fun trade</button>
          </div>}
          {(policy.network === 'Ethereum' || policy.network === 'Base') && <div className="trade-venue-options" aria-label="Review a suggested EVM trade">
            <button type="button" onClick={() => onOpenTradeDesk('evm-multichain')}>Review an EVM swap or bridge</button>
          </div>}
          <AssistantPlans onAuthorize={onAuthorizePlans} />
        </section>
        <section className="bot-panel card-surface"><div className="bot-panel-heading"><div><span className="small-label">STRATEGY & SPENDING POLICY</span><h3>Set your bot’s playbook.</h3></div><span className="manual-badge"><ShieldCheck size={13} /> Manual approval</span></div>
          {solanaPolicy && <BotPrivacyPolicy mode={policy.privacyMode} onChange={mode => updatePolicy('privacyMode', mode)} />}
          <div className="bot-form-grid"><label>Bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} /></label><label>Network<select aria-label="Network" value={policy.network} onChange={event => updatePolicy('network', event.target.value)}><option>Solana Mainnet</option><option>Base</option><option>Ethereum</option></select></label><label>Strategy<select aria-label="Strategy" value={policy.strategy} onChange={event => updatePolicy('strategy', event.target.value)}>{strategies.map(option => <option key={option}>{option}</option>)}</select></label><label>Tokens to watch<input value={policy.tokens} aria-invalid={watchListTooLong || undefined} aria-describedby={watchListTooLong ? 'bot-question-error' : undefined} onChange={event => updatePolicy('tokens', event.target.value)} placeholder="SOL, USDC" /></label>
            {botLimitFields.map(({ key, label }) => {
              const fieldError = showLimitErrors && limitErrors[key]
              const id = `bot-limit-${key}`
              return <div className="bot-limit-field" key={key}>
                <label htmlFor={id}>{label}</label>
                <input id={id} inputMode="decimal" value={policy[key]} onChange={event => updatePolicy(key, event.target.value)}
                  aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? `${id}-error` : undefined} />
                {fieldError && <p id={`${id}-error`} className="form-error" role="alert">{fieldError}</p>}
              </div>
            })}
          </div>
          <div className="bot-policy-actions"><span><LockKeyhole size={14} /> {policy.privacyMode !== savedPrivacyMode ? 'Unsaved privacy choice' : policySaved ? 'Saved policy · spending needs separate approval' : 'Unsaved draft · spending needs separate approval'}</span><button className="button-primary" onClick={savePolicy}><ShieldCheck size={15} /> Save policy</button></div>
          {error && <p className="form-error" role="alert">{error}</p>}
        </section>
        <section className="bot-panel bot-delegation card-surface" aria-labelledby="bot-delegation-title">
          <h3 id="bot-delegation-title">Trade approval</h3>
          <p>Bot suggestions need individual wallet approval. For automated Solana swaps, use a separate signed mandate with clear trading limits.</p>
          <div className="bots-intro card-surface">
            <div className="bots-intro-icon" aria-hidden="true"><Bot size={22} /></div>
            <div className="bots-landing-summary">
              <h2>Bot execution</h2>
              <div aria-live="polite">
                <p>Solana automation needs a separate signed mandate and an unlocked dedicated wallet. Check availability and manage the mandate in Trade.</p>
                <p>Remote positions: {countLabel(trading.positions)} · Remote fills: {countLabel(trading.fills)}</p>
              </div>
            </div>
            <div className="bots-live-state">{trading.network?.label ?? 'Unknown policy network'}</div>
          </div>
          {(policy.network === 'Ethereum' || policy.network === 'Base' || publicDesksAllowed) && <button
            type="button"
            className="button-secondary"
            onClick={() => onOpenTradeDesk(policy.network === 'Ethereum' || policy.network === 'Base' ? 'evm-multichain' : 'jupiter')}
          >
            Open wallet-signed trading desk
          </button>}
          {solanaPolicy && <button type="button" className="button-primary" onClick={() => selectTab('Trade', true)}>
            Set up automated Solana trading
          </button>}
          <p>Orders run only after the owner signs a limited mandate and starts the local executor. It stops when this workspace closes or the dedicated wallet locks.</p>
          {solanaPolicy && <details className="assistant-plans">
            <summary>Private balance &amp; bot permissions</summary>
            <div className="assistant-plans-content">
              <button type="button" className="text-action" onClick={onOpenPrivateBalance}>View my private balance <ArrowRight size={14} /></button>
              <p>Saved bot preferences do not authorize trades. Solana automation requires a separate signed mandate with order, daily and lifetime limits. Manage it in Trade; without an active mandate, suggestions need individual wallet approval.</p>
            </div>
          </details>}
        </section>
      </div>
      <aside className="bot-side-stack">
        <section className="bot-panel card-surface agent-access-panel">
          <div className="bot-panel-heading"><div><span className="small-label">LOCAL TRADING</span><h3>Automated trading</h3></div><span className="agent-access-state"><i /> ON DEVICE</span></div>
          <p>A signed mandate can authorize capped SOL/USDC swaps. Check current availability and manage the mandate in Trade. Execution stays on this device while the dedicated wallet is unlocked and the workspace remains open.</p>
          <button type="button" className="button-secondary" onClick={() => selectTab('Trade', true)}>Manage trading mandate <ArrowRight size={14} /></button>
        </section>
        <section className="bot-panel card-surface autopilot-panel">
          <div className="bot-panel-heading"><div><span className="small-label">PRIVATEPAY AUTOPILOT</span><h3>Configuration status</h3></div><button className="refresh-inline" onClick={() => void refreshAutopilot()}><RefreshCw size={13} /> Refresh</button></div>
          <div className="autopilot-status" aria-live="polite"><span className={`network-health-dot ${autopilot.state === 'ready' && autopilot.value.enabled ? 'healthy' : ''}`} /><div><b>{privatePaySetupLabel(autopilot)}</b><small>{autopilot.state === 'ready' ? (autopilot.value.configured ? 'Setup configured' : 'Setup incomplete') : 'Status is read-only'}</small></div></div>
          <p>Setup status only. A successful private balance read or new payment has not been verified here.</p>
          <p>Review the service, network, asset and recipient before authorizing a payment. Your wallet keys are not shared with automated services.</p>
          <button className="button-secondary" onClick={() => onNavigate('payments')}>Open PrivatePAY <ArrowRight size={14} /></button>
        </section>
        <section className="bot-panel card-surface">
          <div className="bot-panel-heading"><div><span className="small-label">MARKETPLACES</span><h3>Inspection &amp; research services</h3></div></div>
          <p role="status">{routeSummary}</p>
          {relatedServices.length > 0 && <div className="bot-service-list">{relatedServices.map(service => <div key={service.id}><span><Bot size={15} /></span><div><b>{routeTitle(service)}</b><small>{service.status}</small></div><button aria-label="Explore this service" onClick={() => onNavigate('exchange')}><ArrowUpRight size={15} /></button></div>)}</div>}
          <button className="text-action" onClick={() => onNavigate('exchange')}>View service catalog <ArrowRight size={14} /></button>
        </section>
        <AgentClientConnections />
      </aside>
    </div>}
    {tab === 'Vault' && <section className="bot-panel card-surface bot-vault-panel"><div className="bot-panel-heading"><div><span className="small-label">ENCRYPTED BOT VAULT</span><h3>Secrets remain on this device.</h3></div><span className="vault-seal"><LockKeyhole size={17} /> Encrypted</span></div><p className="bot-vault-copy">Secrets are encrypted on this device with your passphrase. Plaintext stays in memory only while you enter or reveal it.</p><div className="vault-add-grid"><label>Secret label<input value={secretLabel} onChange={event => setSecretLabel(event.target.value)} placeholder="COPY_SOURCE, API token…" /></label><label>Secret value<input type="password" autoComplete="off" value={secretValue} onChange={event => setSecretValue(event.target.value)} placeholder="Enter a secret" /></label><label>Vault passphrase<input type="password" autoComplete="new-password" value={vaultPassphrase} onChange={event => setVaultPassphrase(event.target.value)} placeholder="At least 12 characters" /></label><button className="button-primary" onClick={() => void addSecret()} disabled={busy || !secretLabel.trim() || !secretValue.trim() || vaultPassphrase.length < 12}>{busy ? 'Encrypting…' : <><Plus size={15} /> Encrypt & save</>}</button></div><div className="vault-unlock-row"><label>Passphrase to reveal a stored value<input type="password" autoComplete="current-password" value={unlockPassphrase} aria-invalid={unlockError ? true : undefined} aria-describedby={unlockError ? 'bot-unlock-error' : undefined} onChange={event => { setUnlockPassphrase(event.target.value); setUnlockError('') }} placeholder="Entered only when you choose Reveal" /></label><span>{secrets.length} encrypted {secrets.length === 1 ? 'item' : 'items'}</span></div>{unlockError && <div id="bot-unlock-error" className="form-error" role="alert">{unlockError}</div>}{error && <div className="form-error" role="alert">{error}</div>}<div className="secret-list">{secrets.length ? secrets.map(record => <article key={record.id}><span className="secret-lock"><LockKeyhole size={15} /></span><div><b>{record.label}</b><small>Encrypted on this device · {new Date(record.createdAt).toLocaleDateString()}</small>{revealed?.id === record.id && <code>{revealed.value}</code>}</div><button className="icon-button" aria-label={revealed?.id === record.id ? 'Hide secret' : 'Reveal secret'} onClick={() => revealed?.id === record.id ? setRevealed(null) : void revealSecret(record)}>{revealed?.id === record.id ? <EyeOff size={16} /> : <Eye size={16} />}</button><button className="icon-button danger-icon" aria-label="Delete secret" onClick={() => { void import('./lib/walletVault').then(({ removeBotSecret }) => removeBotSecret(record.id)).then(() => { setSecrets(items => items.filter(item => item.id !== record.id)); if (revealed?.id === record.id) setRevealed(null) }).catch(() => setError('Could not delete this encrypted secret.')) }}><Trash2 size={15} /></button></article>) : <div className="vault-empty"><LockKeyhole size={20} /><span>No bot secrets saved yet.</span></div>}</div><div className="primary-key-note"><ShieldCheck size={16} /><span>Your wallet recovery phrase stays in your Wallet vault and is never shared with automated services.</span></div></section>}
    {tab === 'Team Bots' && <section className="bot-panel card-surface team-panel"><div className="bot-panel-heading"><div><span className="small-label">TEAM BOT ROSTER</span><h3>One lead. Focused specialists.</h3></div><button id="team-add-bot" className="button-secondary" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={15} /> Add team bot</button></div><div className="agent-route-discovery"><div><span className="small-label">CATALOG ROUTES</span><h4>{routeSummary}</h4><p>Link inspection and research services to a local profile. Use Trade for swaps; each trade is reviewed and signed in your wallet.</p></div></div><label className="lead-bot-field">Lead bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} onBlur={saveLeadName} /></label><div className="team-bot-grid">{team.map(bot => { const assignedRoute = agentRoutes.find(service => service.id === bot.routeId); return <article className="team-bot-card" key={bot.id}><div className="team-bot-top"><span className="team-bot-icon"><Bot size={18} /></span><button id={`team-toggle-${bot.id}`} className={`bot-toggle ${bot.enabled ? 'on' : ''}`} aria-label={`${bot.enabled ? 'Pause' : 'Enable'} ${bot.name}`} aria-pressed={bot.enabled} onClick={() => toggleTeamBot(bot)}><i /></button></div><label>Bot name<input value={bot.name} onChange={event => updateTeamBot(bot.id, { name: event.target.value })} /></label><div className="team-bot-fields"><label>Role<input value={bot.role} onChange={event => updateTeamBot(bot.id, { role: event.target.value })} /></label><label>Strategy<input value={bot.strategy} onChange={event => updateTeamBot(bot.id, { strategy: event.target.value })} /></label><label>Scope<input value={bot.scope} onChange={event => updateTeamBot(bot.id, { scope: event.target.value })} /></label></div><label className="team-route-field">Marketplace service<select value={bot.routeId ?? ''} onChange={event => updateTeamBot(bot.id, { routeId: event.target.value || undefined, enabled: event.target.value ? bot.enabled : false })}><option value="">Choose a catalog route</option>{bot.routeId && !assignedRoute && <option value={bot.routeId} disabled>{bot.routeId} · unavailable</option>}{agentRoutes.map(route => <option value={route.id} key={route.id}>{routeTitle(route)} · {route.status}</option>)}</select></label><div className="team-route-status"><span><i className={assignedRoute ? 'enabled-dot' : ''} />{assignedRoute ? `Catalog status · ${assignedRoute.status}` : bot.routeId ? 'Saved route unavailable for this policy' : 'No provider route assigned'}</span>{assignedRoute && <button onClick={() => onNavigate('exchange')}>Review route <ArrowUpRight size={13} /></button>}</div><footer><span><i className={bot.enabled ? 'enabled-dot' : ''} />{bot.enabled ? 'Local preference enabled' : 'Local preference paused'}</span><button aria-label={`Remove ${bot.name || 'specialist'}`} onClick={() => removeTeamBot(bot)}><Trash2 size={14} /> Remove</button></footer></article>})}<button className="team-add-card" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={20} /><b>Add a specialist</b><span>Configure its role and assign a catalog route</span></button></div><div className="primary-key-note"><ShieldCheck size={16} /><span>Catalog routes only provide service access. A profile never receives wallet keys or submits trades; use the trading desk and approve each transaction in your wallet.</span></div></section>}
    {tab === 'Trade' && <section className="bot-panel bot-trade-start card-surface" aria-label="Trade">
      <div className="bot-trade-heading"><span className="small-label">WALLET-APPROVED TRADING</span><h3>What would you like to do?</h3><p>Choose a route. Review the assets, price, route and fees in the trading screen, then approve the transaction in your wallet.</p></div>
      <div className="bot-trade-steps" aria-label="Trade steps"><span><b>1</b>Choose</span><i aria-hidden="true" /><span><b>2</b>Review</span><i aria-hidden="true" /><span><b>3</b>Approve</span></div>
      {(policy.network === 'Ethereum' || policy.network === 'Base') ? <>
        <div className="trade-venue-options">
          <button type="button" onClick={() => onOpenTradeDesk('evm-multichain')}>Swap or bridge EVM assets <ArrowRight size={15} /></button>
        </div>
      </> : publicDesksAllowed ? <>
        <div className="trade-venue-options">
          <button type="button" onClick={() => onOpenTradeDesk('jupiter')}>Swap tokens <ArrowRight size={15} /></button>
          <button type="button" onClick={() => onOpenTradeDesk('pump')}>Trade Pump.fun tokens <ArrowRight size={15} /></button>
        </div>
      </> : <>
        <div className="bot-trade-unavailable"><ShieldCheck size={17} /><p>{solanaPolicy ? 'Public swaps are turned off by your private-only setting.' : 'Choose Solana, Ethereum or Base in your policy to see the matching trade routes.'}</p><button type="button" className="button-secondary" onClick={() => selectTab('Policy', true)}>Review settings <ArrowRight size={14} /></button></div>
      </>}
    </section>}
    {tab === 'Trade' && <section className="bot-panel card-surface" aria-label="Local trade mandate controls">
      <Suspense fallback={<p role="status">Preparing local trading controls…</p>}>
        <DelegatedTrading key={`${accountScope}:${policy.strategy}`} accountScope={accountScope}
          connectedWallets={connectedWallets} activationAllowed={policySaved && publicDesksAllowed} strategy={policy.strategy} />
      </Suspense>
    </section>}
    </div>
  </section>
}

function AskPublicBalance({ disabled, onShare }: { disabled: boolean; onShare: (balance: AgentPublicBalance, signal: AbortSignal) => Promise<void> }) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0()
  const [chain, setChain] = useState<PublicChain>('solana')
  const [target, setTarget] = useState('')
  const [addressError, setAddressError] = useState('')
  const addressErrorId = useId()
  const [result, setResult] = useState<AgentPublicBalance | null>(null)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [])
  const reset = () => {
    operation.current?.abort()
    operation.current = null
    setReading(false)
    setError('')
    setAddressError('')
    setResult(null)
  }
  const read = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled || operation.current || !target.trim()) return
    try { parseWatchedWalletAddress(chain, target) }
    catch (reason) {
      setAddressError(reason instanceof Error ? reason.message : 'Enter a valid public address.')
      return
    }
    const controller = new AbortController()
    operation.current = controller
    setResult(null); setError(''); setReading(true)
    try {
      const balance = await readAgentPublicBalance(chain, target, controller.signal, fetch, Date.now,
        isAuthenticated ? options => getAccessTokenSilently(options) : undefined)
      if (!controller.signal.aborted) setResult(balance)
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Public balance unavailable.')
    } finally {
      if (operation.current === controller) { operation.current = null; setReading(false) }
    }
  }
  const share = async () => {
    if (!result || disabled || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setError('')
    try { await onShare(result, controller.signal) }
    catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Analysis unavailable.')
    } finally { if (operation.current === controller) operation.current = null }
  }
  return <details className="research-sources" onToggle={e => { if (!e.currentTarget.open) { reset(); setTarget('') } }}>
    <summary>Look up a public balance</summary>
    <form className="research-controls" onSubmit={event => void read(event)}>
      <label>Network<select value={chain} onChange={e => { reset(); setTarget(''); setChain(e.target.value === 'evm' ? 'evm' : 'solana') }}>
        <option value="solana">Solana mainnet</option><option value="evm">Ethereum mainnet</option>
      </select></label>
      <label>Public address<input value={target} dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false}
        aria-invalid={addressError ? true : undefined} aria-describedby={addressError ? addressErrorId : undefined}
        maxLength={64} onChange={e => { reset(); setTarget(e.target.value) }} /></label>
      <small>This read-only check sends the public address to a network service. It never needs your private key.</small>
      <button type="submit" disabled={!target.trim() || reading || disabled}>{reading ? 'Reading balance…' : 'Read public balance'}</button>
    </form>
    {result && <div className="research-controls">
      <p role="status" style={{ overflowWrap: 'anywhere' }}><strong>Verified balance</strong><br />{publicBalanceFact(result)}</p>
      <small>Finalized block time {new Date(result.blockTime).toISOString()}
        <br />Read {new Date(result.observedAt).toISOString()}</small>
      <button type="button" disabled={disabled} onClick={() => void share()}>Share balance for analysis</button>
      <small>Shares only the native balance, chain and finalized {result.chain === 'solana' ? 'slot' : 'block'} with PDAO Agent.</small>
    </div>}
    {addressError && <p id={addressErrorId} role="alert" className="ask-error">{addressError}</p>}
    {error && <p role="alert" className="ask-error">{error}</p>}
  </details>
}

function Ask({ accountScope, sectionLabel, services, compact, open, onOpenTradeDesk, onAuthorizePlans }: { accountScope: string; sectionLabel: string; services: Service[]; compact: boolean; open: boolean; onOpenTradeDesk: () => void; onAuthorizePlans?: () => void }) {
  const [question, setQuestion] = useState('')
  const [voiceLanguage, setVoiceLanguage] = useState<string>(DIRECT_VOICE_LANGUAGES[0][0])
  const [researchTopic, setResearchTopic] = useState<string | null>(null)
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string; sources?: ResearchSource[]; balanceLabel?: string }[]>([])
  const [talking, setTalking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (open) composer.current?.focus() }, [open])
  const starters = [
    { emoji: '🧭', label: 'Guide me here', prompt: compact
      ? `What can I do in the ${sectionLabel} section of PDAO Wallet? Walk me through the available controls.`
      : 'Help me find the right section in PDAO Wallet. Ask me what I want to do.' },
    { emoji: '😄', label: 'Make me laugh', prompt: 'Tell me a dry joke about crypto.' },
    { emoji: '🧠', label: 'Think with me', prompt: 'Help me think through a decision. Ask what I’m weighing up.' },
    { emoji: '🪙', label: 'PDAO utility', prompt: 'What can I use the PDAO token for in the wallet today?' },
  ]
  const shareBalance = async (balance: AgentPublicBalance, signal: AbortSignal) => {
    signal.throwIfAborted()
    const prompt = publicBalanceAnalysisPrompt(balance)
    const shared = { role: 'user' as const, content: publicBalanceFact(balance), balanceLabel: 'Verified balance' }
    setBusy(true); setError('')
    setMessages(current => [...current, shared])
    try {
      const reply = await fetchPdaoReply(buildAskBody(prompt, [], [], voiceLanguage), false, signal).catch(() => null)
      signal.throwIfAborted()
      const explanation = explainPublicBalance(balance, reply?.answer)
      setMessages(current => [...current, { role: 'assistant', content: explanation.content, balanceLabel: explanation.label }])
    } catch (reason) {
      setMessages(current => current.filter(item => item !== shared))
      throw reason
    } finally { setBusy(false) }
  }
  const sendTurn = async (message: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (!message.trim() || message.length > 1200) throw new Error('Ask a question of up to 1,200 characters.')
    const pendingMessage = { role: 'user' as const, content: message }
    setBusy(true); setError('')
    setMessages(current => [...current, pendingMessage])
    try {
      const { answer, sources } = await fetchPdaoReply(
        buildAskBody(message, messages.filter(item => !item.balanceLabel), services, typedLanguageFallback(message), researchTopic?.trim(), signal ? { interaction: 'conversation' } : undefined),
        researchTopic !== null, signal,
      )
      signal?.throwIfAborted()
      setMessages(current => [...current, { role: 'assistant', content: answer, sources }])
      return answer
    } catch (reason) {
      setMessages(current => current.filter(item => item !== pendingMessage))
      throw reason
    } finally { setBusy(false) }
  }
  const ask = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const message = question.trim()
    if (!message || busy || talking || (researchTopic !== null && researchTopic.trim().length < 2)) return
    setQuestion('')
    try { await sendTurn(message) }
    catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.')
      setQuestion(message)
    }
  }
  return <section className="ask-page card-surface" aria-label="PDAO Agent conversation">
    {!compact && messages.length === 0 && <div className="ask-heading">
      <div className="ask-avatar"><AgentAvatar size={48} /></div>
      <h2>What’s on your mind?</h2>
    </div>}
    {messages.length > 0 && <div className="ask-thread" role="log" aria-label="Conversation" aria-live="polite">
      {messages.map((item, index) => <article className={`ask-message ${item.role}`} key={index}>
        <span>{item.balanceLabel ?? (item.role === 'assistant' ? 'PDAO Agent' : 'YOU')}</span><p dir="auto" style={item.balanceLabel ? { overflowWrap: 'anywhere' } : undefined}>{item.content}</p>
        <SourceLinks sources={item.sources} />
      </article>)}
      {busy && <div className="ask-thinking"><AgentAvatar size={24} thinking /> Reading your question…</div>}
    </div>}
    {(!compact || open) && <AssistantVoice role="ask" researchActive={researchTopic !== null}
      scopeKey={`${accountScope}-${compact ? 'popover' : 'ask'}`} language={voiceLanguage} onLanguageChange={setVoiceLanguage}
      disabled={busy} onActiveChange={setTalking} onSignIn={onAuthorizePlans} />}
    {(!compact || open) && !messages.length && !question && !talking && <div role="group" aria-label="Conversation starters" className="ask-starters">
      {starters.map(({ emoji, label, prompt }) => <button type="button" key={label} onClick={() => {
        setQuestion(prompt); setError(''); composer.current?.focus()
      }}><span aria-hidden="true">{emoji}</span>{label}</button>)}
    </div>}
    <form className="ask-compose" onSubmit={event => void ask(event)}>
      <textarea ref={composer} name="pdao-agent-question" aria-label="Your question" dir="auto" value={question} onChange={event => setQuestion(event.target.value)}
        placeholder="Ask a question…" rows={compact ? 2 : 3} maxLength={1200} disabled={busy} />
      <div><span><ShieldCheck size={14} /> Keep wallet secrets out of your message.</span>
        <button className="button-primary" type="submit" disabled={!question.trim() || busy || talking || (researchTopic !== null && researchTopic.trim().length < 2)}>
          {busy ? 'Thinking…' : 'Send question'} <ArrowUpRight size={15} />
        </button>
      </div>
      {error && <p className="ask-error" role="alert">{error}</p>}
    </form>
    <ResearchControls topic={researchTopic} onChange={setResearchTopic} disabled={busy || talking} />
    {(!compact || open) && <AskPublicBalance disabled={busy || talking} onShare={shareBalance} />}
    {(!compact || open) && <button type="button" className="text-action" onClick={onOpenTradeDesk} disabled={busy || talking}>Prepare a launch-token trade <ArrowRight size={14} aria-hidden="true" /></button>}
    {!compact && <AssistantPlans onAuthorize={onAuthorizePlans} />}

  </section>
}

export default App
