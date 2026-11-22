import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import { Connection } from '@solana/web3.js'
import { SendNative } from './SendNative'
import type { Wallet as StandardWallet } from '@wallet-standard/base'
import { checkRecoveryPhrase, createRecoveryPhrase } from './lib/mnemonic'
import type { PreparedSolanaTransaction, WalletRecord } from './lib/walletVault'
import { readPortfolioBalances, readSolanaTokenBalances, type PortfolioBalance, type SolanaTokenBalance } from './lib/portfolio'
import { connectEvmWallet, connectSolanaWallet, discoverEvmWallets, discoverSolanaWallets, disconnectSolanaWallet, createExternalWalletSessions, getExternalWalletProvider, getWalletProviderId, onSolanaWalletsChanged, signWithExternalSolanaWallet, type ConnectedExternalWallet, type EvmProviderOption, type EvmWalletDiscovery } from './lib/externalWallets'
import {
  Activity, ArrowDownLeft, ArrowLeftRight, ArrowRight, ArrowUpRight,
  BookOpen, Bot, ChevronDown, CircleHelp, Coins, Command, Compass, Copy, CreditCard, ExternalLink,
  Eye, EyeOff, FileJson, Fingerprint, KeyRound, LayoutDashboard, LockKeyhole, Mail, Menu,
  Layers, Link2, MessageCircle, Network, PanelLeftClose, Plus, Radar, RefreshCw, RotateCcw, Search, ShieldCheck, Store,
  Sparkles, Star, Trash2, Wallet, X,
  type LucideIcon,
} from 'lucide-react'
import { formatUsdPrice } from './lib/formatPrice'
import { connectEmbeddedWallet, disconnectEmbeddedWallet, subscribeToEmbeddedWalletChanges } from './lib/embeddedWallet'
import { inspectJupiterSwap, type InspectedSwap } from './lib/solanaTransactionSecurity'
import {
  assertJupiterReviewCurrent, decodeJupiterTransaction, JUPITER_REVIEW_MS, MAX_JUPITER_PRIORITY_LAMPORTS,
  normalizeJupiterExecution, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt, saveJupiterReceipt,
  SOL_MINT, USDC_MINT, verifySignedJupiterOrder,
  type JupiterChainState, type JupiterIntent, type JupiterProviderResult, type JupiterReceipt,
} from './lib/jupiterOrder'
import { chromeAuthRedirectUri, isChromeExtensionRuntime, openChromeAuthUrl } from './lib/chromeAuth'
import {
  botStatusFailureLabel, projectBotRoutes, projectBotTradingStatus, readExchangeCatalog, readPrivatePayAutopilot,
  type BotCatalogService, type BotStatusRead, type PrivatePayAutopilotStatus,
} from './lib/botStatus'
import { openNativeAuthUrl } from './authNativeRuntime'
import { appendDictation, buildAskBody, preferredResponseLanguage, prepareAskHistory, type AskHistoryMessage } from './aiHistory'
import VoiceControls from './VoiceControls'
import AssistantVoice from './AssistantVoice'
import AssistantPlans from './AssistantPlans'
import AgentClientConnections from './AgentClientConnections'
import { voicePolicy } from './lib/liveVoice'
import { ResearchControls, SourceLinks, readResearchSources, type ResearchSource } from './ResearchControls'
import { DEFAULT_VOICE_LANGUAGE } from './lib/voiceInteraction'
import { sectionFromHash, type Section } from './lib/sections'
import { finishManualSignIn, type SignInSection } from './lib/signInDestination'
import { hostedWalletConnectionsUrl, initializeMobileWalletAdapter, mobileWalletBrowserLinks, type MobileWalletAdapterSetup } from './lib/walletConnectionModes'
import { CardEarlyAccess, CARD_API_AUDIENCE } from './CardEarlyAccess'
import { catalogCounts, catalogNetworks, catalogPrice, catalogTargetNetworks, privatePayServiceId } from './lib/exchangeCatalog'
import Payments from './Payments'
import './App.css'
import './AppRefinements.css'
import './Ask.css'
import './WalletPresentation.css'
import './PortfolioPresentation.css'

const PersonaReact = lazy(() => import('persona-react'))
const ExchangeAccountImport = lazy(() => import('./ExchangeAccountImport'))
const ChromeWalletAccountImport = lazy(() => import('./platform/ChromeWalletAccountImport').then(module => ({ default: module.ChromeWalletAccountImport })))
const WalletConnectAccountImport = lazy(() => import('./WalletConnectAccountImport'))

type Market = { id: string; symbol: string; name: string; image: string; price: number; change: number; volume: number; observedAt?: number; sparkline?: number[] }
type NetworkStatus = { network: string; label?: string; status: string; latency_ms?: number; provider?: string; cluster?: string; block_number?: string }
type Service = { id?: string; name?: string; title?: string; description?: string; summary?: string; category?: string; price?: number | string | null; currency?: string; pricing?: unknown; public_url?: string; input?: string; input_schema?: Record<string, unknown>; input_requirements?: Record<string, unknown>; free?: boolean; status?: string; execution?: string; payment_network?: string; supported_target_networks?: string[] }
type AgentJob = { id?: string; job_id?: string; status?: string; state?: string; receipt_id?: string; payment_intent?: unknown; result?: unknown; error?: string; [key: string]: unknown }
type WalletConnectionAttempt = { state: 'pending' } | { state: 'failed'; message: string }
type WalletConnectionAttempts = Partial<Record<string, WalletConnectionAttempt>>

const marketUrl = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h'
const navItems: { id: Section; label: string; icon: LucideIcon; group?: string }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'Workspace' },
  { id: 'markets', label: 'Markets', icon: Activity },
  { id: 'trade', label: 'Trade', icon: ArrowLeftRight },
  { id: 'alpha', label: 'Alpha', icon: Radar, group: 'Discover' },
  { id: 'exchange', label: 'Agent exchange', icon: Compass },
  { id: 'bots', label: 'Bots', icon: Bot, group: 'Automate' },
  { id: 'wallet', label: 'Wallets', icon: Wallet, group: 'Manage' },
  { id: 'payments', label: 'PrivatePAY', icon: LockKeyhole },
  { id: 'cards', label: 'Cards', icon: CreditCard },
  { id: 'identity', label: 'Identity', icon: Fingerprint, group: 'Account' },
  { id: 'ask', label: 'Ask PDAO', icon: MessageCircle },
]
const sectionMeta: Record<Section, { eyebrow: string; title: string; subtitle: string }> = {
  overview: { eyebrow: '', title: 'Portfolio', subtitle: '' },
  markets: { eyebrow: 'MARKET INTELLIGENCE', title: 'The market, in focus.', subtitle: 'Live prices and movement, with the signal in view.' },
  trade: { eyebrow: 'EXECUTION DESK', title: 'Trade with intention.', subtitle: 'Review live quotes before you approve a transaction.' },
  alpha: { eyebrow: 'DISCOVERY', title: 'Find the signal.', subtitle: 'Explore momentum, liquidity and emerging on-chain activity.' },
  exchange: { eyebrow: 'PDAO AGENT EXCHANGE', title: 'Intelligence at your service.', subtitle: 'Discover live capabilities and their published prices.' },
  bots: { eyebrow: '', title: 'Bot workspace', subtitle: 'Manage trading policies and review execution status.' },
  wallet: { eyebrow: '', title: 'Your wallets', subtitle: 'Connect a wallet, receive funds, or import a public address.' },
  payments: { eyebrow: 'PRIVATEPAY', title: 'Payments, thoughtfully private.', subtitle: 'Prepare a payment from an exact provider quote.' },
  cards: { eyebrow: 'EARLY ACCESS', title: 'The PrivateDAO card', subtitle: 'Explore the concept and register your interest.' },
  identity: { eyebrow: 'IDENTITY & TRUST', title: 'Your identity, on your terms.', subtitle: 'Choose a verification or sign-in method when a service needs it.' },
  ask: { eyebrow: 'PDAO INTELLIGENCE', title: 'What would you like to know?', subtitle: 'Ask about markets, your wallet or the PDAO ecosystem.' },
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
  return <img className="brand-mark" src={`${import.meta.env.BASE_URL}assets/private-dao-mark.png`} width={size} height={size} alt="" />
}

function BrandLockup({ detail, size }: { detail: string; size: number }) {
  return <><Mark size={size} /><span className="brand-wordmark"><b>Private<span>DAO</span></b><small>{detail}</small></span></>
}

function Sparkline({ data, positive = true, large = false }: { data?: number[]; positive?: boolean; large?: boolean }) {
  if (!data?.length) return <span className={`trend-unavailable ${large ? 'trend-unavailable-large' : ''}`}>—</span>
  const points = data
  const min = Math.min(...points), max = Math.max(...points), range = max - min || 1
  const path = points.map((value, index) => `${index ? 'L' : 'M'} ${(index / (points.length - 1)) * 100} ${36 - ((value - min) / range) * 30}`).join(' ')
  return <svg className={`sparkline ${large ? 'sparkline-large' : ''} ${positive ? 'is-up' : 'is-down'}`} viewBox="0 0 100 40" preserveAspectRatio="none" aria-label={`Price trend ${positive ? 'up' : 'down'}`} role="img"><path className="spark-fill" d={`${path} L 100 40 L 0 40 Z`} /><path className="spark-path" d={path} /></svg>
}

function App() {
  const { loginWithRedirect, handleRedirectCallback, logout, isAuthenticated, user, isLoading: authLoading } = useAuth0()
  const nativeAuth = Capacitor.isNativePlatform()
  const authConfig = window.PDAO_CONFIG.auth0
  const authEnvironmentMismatch = authConfig.environment === 'development' && (nativeAuth || window.location.hostname === authConfig.productionHostname || window.location.protocol === 'chrome-extension:')
  const extensionRuntime = isChromeExtensionRuntime()
  const authEnabled = authConfig.enabled && !authEnvironmentMismatch
  const nativeRedirectUri = window.PDAO_CONFIG.auth0.nativeRedirectUri
  const [section, setSection] = useState(() => sectionFromHash(window.location.hash))
  const [welcome, setWelcome] = useState(!sessionStorage.getItem('pdao-entered'))
  const [openOnDeviceTools, setOpenOnDeviceTools] = useState(false)
  const [mobileNav, setMobileNav] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('pdao-sidebar-collapsed') === 'true')
  const [prices, setPrices] = useState<Market[]>([])
  const [priceState, setPriceState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [services, setServices] = useState<Service[]>([])
  const [botCatalog, setBotCatalog] = useState<BotStatusRead<BotCatalogService[]>>({ state: 'loading' })
  const catalogRequest = useRef(0)
  const [serviceState, setServiceState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('All services')
  const [amount, setAmount] = useState('0.10')
  const [menuOpen, setMenuOpen] = useState(false)
  const [askOpen, setAskOpen] = useState(false)
  const askTrigger = useRef<HTMLButtonElement>(null)
  const navigationTrigger = useRef<HTMLButtonElement>(null)
  const navigationClose = useRef<HTMLButtonElement>(null)
  const ecosystemResources = useRef<HTMLDetailsElement>(null)
  const [toast, setToast] = useState('')
  const [embeddedWalletBusy, setEmbeddedWalletBusy] = useState(false)
  const authRequestInFlight = useRef(false)
  useEffect(() => {
    if (isAuthenticated) authRequestInFlight.current = false
  }, [isAuthenticated])
  useEffect(() => {
    if (!isAuthenticated) return
    sessionStorage.setItem('pdao-entered', '1')
    setWelcome(false)
  }, [isAuthenticated])
  useEffect(() => {
    const reportAuthError = (event: Event) => {
      authRequestInFlight.current = false
      const detail = (event as CustomEvent<{ code?: string; description?: string }>).detail
      const description = `${detail?.code ?? ''} ${detail?.description ?? ''}`.toLowerCase()
      if (description.includes('mfa') || description.includes('multifactor') || description.includes('otp')) {
        setToast('Auth0 requires an additional verification step for this account. Complete it in the browser, or ask the workspace admin to adjust the production MFA policy.')
      } else if (description.includes('unauthorized') || description.includes('access_denied')) {
        setToast('Auth0 did not authorize this sign-in. Choose one method and try again.')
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
    connect: () => Promise<ConnectedExternalWallet>,
  ) => {
    const sessions = walletSessions.current
    if (!sessions || pendingWallets.current.has(provider)) return
    const providerId = getWalletProviderId(provider)
    pendingWallets.current.add(provider)
    setConnectionAttempts(current => ({ ...current, [providerId]: { state: 'pending' } }))
    let failure: string | undefined
    try {
      const wallet = await connect()
      if (walletSessions.current !== sessions) return
      if (wallet.chain === 'solana' && !discoverSolanaWallets().includes(wallet.wallet)) {
        failure = `${name} is no longer available. Rescan and reconnect.`
        setToast(failure)
        return
      }
      sessions.add(wallet)
      setToast(wallet.chain === 'solana' ? `${name} connected. Signing stays inside its wallet approval.` : `${name} connected.`)
    } catch (reason) {
      if (walletSessions.current === sessions) {
        failure = walletConnectionError(reason, `Could not connect ${name}.`)
      }
    } finally {
      pendingWallets.current.delete(provider)
      if (walletSessions.current === sessions) {
        setConnectionAttempts(current => ({ ...current, [providerId]: failure ? { state: 'failed', message: failure } : undefined }))
      }
    }
  }
  const connectStandard = (wallet: StandardWallet) => connectExternal(wallet, wallet.name, () => connectSolanaWallet(wallet))
  const connectEvm = (option: EvmProviderOption) => connectExternal(option.provider, option.info.name, () => connectEvmWallet(option))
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
    setPriceState('loading')
    try {
      const response = await fetch(marketUrl, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`Market provider returned ${response.status}`)
      const rows = await response.json() as Array<Record<string, unknown>>
      setPrices(rows.map(row => ({
        id: String(row.id), symbol: String(row.symbol).toUpperCase(), name: String(row.name), image: String(row.image),
        observedAt: Date.parse(String(row.last_updated ?? '')), price: typeof row.current_price === 'number' && row.current_price > 0 ? row.current_price : NaN, change: Number(row.price_change_percentage_24h),
        volume: Number(row.total_volume), sparkline: (row.sparkline_in_7d as { price?: number[] } | undefined)?.price,
      })))
      setPriceState('live')
    } catch { setPriceState('unavailable') }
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
    return () => { window.clearInterval(marketRefresh); window.clearInterval(serviceRefresh) }
  }, [])
  useEffect(() => {
    const followLocation = () => {
      setSection(sectionFromHash(window.location.hash))
      setAskOpen(false)
      setMenuOpen(false)
      setMobileNav(false)
    }
    window.addEventListener('hashchange', followLocation)
    followLocation()
    return () => window.removeEventListener('hashchange', followLocation)
  }, [])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer) }, [toast])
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
    const drawerLayout = window.matchMedia('(max-width: 850px)')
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
    if (window.location.hash !== `#${id}`) window.location.hash = id
    setSection(id)
    setAskOpen(false)
    setMenuOpen(false)
    setMobileNav(false)
  }
  const enter = (destination: Section = section) => {
    sessionStorage.setItem('pdao-entered', '1')
    changeSection(destination)
    setWelcome(false)
  }
  const startHumanSignIn = (connection?: string, destination: SignInSection = 'overview') => {
    const cardAccess = destination === 'cards'
    if (authRequestInFlight.current || authLoading || (isAuthenticated && !cardAccess)) return
    if (authEnvironmentMismatch) { setToast('Secure sign-in is not configured for this release environment.'); return }
    if (!authEnabled) { setToast('Sign-in is unavailable in this release. You can continue with a wallet directly.'); return }
    authRequestInFlight.current = true
    void loginWithRedirect({
      authorizationParams: {
        ...(connection ? { connection } : {}),
        ...(cardAccess ? { audience: CARD_API_AUDIENCE } : {}),
        ...(extensionRuntime ? { redirect_uri: chromeAuthRedirectUri() } : {}),
      },
      appState: { walletSection: destination },
      ...(nativeAuth ? { openUrl: openNativeAuthUrl } : {}),
      ...(extensionRuntime ? { openUrl: async (url: string) => { await finishManualSignIn(await openChromeAuthUrl(url), handleRedirectCallback) } } : {}),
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
        failure = walletConnectionError(error, 'Embedded wallet connection could not be completed.')
      }
    } finally {
      embeddedPending.current = false
      if (walletSessions.current === sessions) {
        setEmbeddedWalletBusy(false)
        setConnectionAttempts(current => ({ ...current, embedded: failure ? { state: 'failed', message: failure } : undefined }))
      }
    }
  }
  const canFloatAsk = ['overview', 'markets', 'alpha', 'cards'].includes(section)

  if (welcome) {
    const enterOnDeviceWallets = () => { setOpenOnDeviceTools(true); enter('wallet') }
    return <Welcome onEnter={() => enter()} onGoogle={() => startHumanSignIn('google-oauth2')} onEmail={() => startHumanSignIn('email')} onCreateWallet={enterOnDeviceWallets} onRestoreWallet={enterOnDeviceWallets} onConnectWeb3={() => enter('wallet')} />
  }

  const toggleSidebar = () => setSidebarCollapsed(current => {
    const next = !current
    localStorage.setItem('pdao-sidebar-collapsed', String(next))
    return next
  })

  return <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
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
      <div className="sidebar-brand"><BrandLockup size={39} detail="WALLET · MAINNET" /><button ref={navigationClose} className="icon-button sidebar-close" aria-label="Close navigation" onClick={closeNavigation}><X size={18} /></button></div>
      <div className="workspace-select"><span className="workspace-avatar">P</span><span className="workspace-label"><b>Personal workspace</b><small>Self-custody account</small></span><ChevronDown size={15} /></div>
      <nav className="primary-nav" aria-label="Main navigation">
        {navItems.map((item, index) => <div key={item.id}>
          {item.group && <span className="nav-group">{item.group}</span>}
          <button className={`nav-link ${section === item.id ? 'active' : ''}`} aria-label={item.label} aria-current={section === item.id ? 'page' : undefined} title={sidebarCollapsed ? item.label : undefined} onClick={() => {
            changeSection(item.id)
            if (mobileNav) window.requestAnimationFrame(() => document.getElementById('main-content')?.focus())
          }}><span className="nav-glyph"><item.icon size={18} strokeWidth={1.75} /></span><span>{item.label}</span></button>
          {index === 0 && <div className="nav-divider" />}
        </div>)}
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
        <div className="topbar-actions"><button className="network-pill"><i /> MAINNET</button><button className="account-button" onClick={() => {
          if (isAuthenticated) void logout({
            logoutParams: { returnTo: nativeAuth ? nativeRedirectUri : extensionRuntime ? chromeAuthRedirectUri('') : `${window.location.origin}${import.meta.env.BASE_URL}` },
            ...(nativeAuth ? { openUrl: async (url: string) => { await Browser.open({ url, windowName: '_self' }) } } : {}),
            ...(extensionRuntime ? { openUrl: async (url: string) => { await openChromeAuthUrl(url, '') } } : {}),
          })
          else if (authEnabled) setWelcome(true)
          else if (authEnvironmentMismatch) setToast('Secure sign-in is not configured for this release environment. You can still connect a wallet directly.')
          else { changeSection('wallet'); setToast('Connect any available wallet directly. An account sign-in is not required.') }
        }}><span className="account-dot">{isAuthenticated ? (user?.name?.slice(0, 1) ?? 'P') : 'P'}</span><span>{authLoading ? 'Loading…' : isAuthenticated ? (user?.name ?? 'Account') : 'Sign in'}</span><ChevronDown size={14} /></button></div>
      </header>
      {section !== 'overview' && <MarketTicker prices={prices} state={priceState} refresh={refreshPrices} />}
      <div className="content-wrap">
        <div className="page-heading"><div>{currentMeta.eyebrow && <div className="eyebrow"><span className="eyebrow-dot" />{currentMeta.eyebrow}</div>}<h1>{currentMeta.title}</h1>{currentMeta.subtitle && <p>{currentMeta.subtitle}</p>}</div><div className="heading-utilities"><button className="icon-button quiet-button" aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} onClick={toggleSidebar}><PanelLeftClose className={sidebarCollapsed ? 'sidebar-icon-collapsed' : ''} size={18} /></button></div></div>
        {section === 'overview' && <Overview prices={prices} priceState={priceState} connectedWallets={connectedWallets} onNavigate={changeSection} refresh={refreshPrices} />}
        {section === 'markets' && <Markets prices={prices} state={priceState} refresh={refreshPrices} />}
        {section === 'trade' && <Trade prices={prices} priceState={priceState} amount={amount} setAmount={setAmount} connectedWallets={connectedWallets} onNavigate={changeSection} />}
        {section === 'alpha' && <Alpha prices={prices} state={priceState} onNavigate={changeSection} />}
        {section === 'exchange' && <Exchange services={filteredServices} totals={catalogCounts(services)} state={serviceState} query={query} setQuery={setQuery} category={category} setCategory={setCategory} refresh={refreshServices} onOpenPayments={() => changeSection('payments')} />}
        {section === 'wallet' && <Wallets
          onToast={setToast} standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets}
          connectionAttempts={connectionAttempts} mobileWalletSetup={mobileWalletSetup} mobileWalletSetupError={mobileWalletSetupError} extensionRuntime={extensionRuntime}
          accountScope={isAuthenticated ? user?.sub ?? 'guest' : 'guest'}
          openOnDeviceTools={openOnDeviceTools}
          onSignInForImport={!isAuthenticated && authEnabled ? () => startHumanSignIn(undefined, 'wallet') : undefined}
          onConnectSolana={connectStandard} onConnectEvm={connectEvm} onConnectEmbedded={() => void startEmbeddedWallet()}
          onDisconnectExternal={disconnectExternal} onRescanWallets={rescanWalletProviders}
        />}
        {section === 'bots' && <BotsWorkspace key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'} prices={prices} catalog={botCatalog} onToast={setToast} onNavigate={changeSection} />}
        {section === 'payments' && <Payments amount={amount} setAmount={setAmount} onToast={setToast} onNavigate={changeSection} connectedWallets={connectedWallets} />}
        {section === 'cards' && <CardEarlyAccess key={user?.sub ?? 'guest'} signIn={() => startHumanSignIn(undefined, 'cards')} authEnabled={authEnabled} />}
        {section === 'identity' && <Identity dockConfigured={authEnabled && Boolean(authConfig.dockConnection)} onDockLogin={() => {
          if (authEnvironmentMismatch) { setToast('Dock sign-in is unavailable until production identity is configured.'); return }
          if (authEnabled && authConfig.dockConnection) startHumanSignIn(authConfig.dockConnection, 'identity')
        }} />}
        <div hidden={section !== 'ask' && !(canFloatAsk && askOpen)}
          className={section === 'ask' ? 'ask-full' : 'ask-popover'}
          id="pdao-assistant" aria-label="Ask PDAO">
          {section !== 'ask' && <div className="ask-popover-bar">
            <button onClick={() => changeSection('ask')}>Open full chat <ArrowUpRight size={15}/></button>
            <button aria-label="Close Ask PDAO" onClick={() => { setAskOpen(false); askTrigger.current?.focus() }}><X size={16}/></button>
          </div>}
          <Ask key={user?.sub ?? 'guest'} accountScope={user?.sub ?? 'guest'} services={services} compact={section !== 'ask'} open={askOpen && canFloatAsk} />
        </div>
        <EcosystemResources detailsRef={ecosystemResources} onToast={setToast} />
        <footer className="page-footer"><span>PrivateDAO Wallet <span className="footer-dot">·</span> Private by design <span className="footer-dot">·</span> <a href={`${import.meta.env.BASE_URL}terms.html`}>Terms</a> <span className="footer-dot">·</span> <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy</a>{authEnabled && <span className="auth0-attribution"><img src={`${import.meta.env.BASE_URL}assets/auth0-logo.png`} alt="" /> Powered by Auth0</span>}</span><span>Prices from CoinGecko <span className="footer-dot">·</span> {priceState === 'live' ? 'Updated just now' : 'Market feed status shown above'}</span></footer>
      </div>
    </main>
    <nav className="mobile-tabs" aria-label="Quick navigation" inert={mobileNav}>{(['overview','markets','trade','wallet'] as Section[]).map(id => { const item = navItems.find(nav => nav.id === id)!; return <button key={id} className={section === id ? 'selected' : ''} aria-current={section === id ? 'page' : undefined} onClick={() => changeSection(id)}><item.icon size={19} strokeWidth={1.75} /><span>{item.label}</span></button> })}</nav>
    {menuOpen && <nav className="floating-menu" aria-label="Quick navigation"><div className="floating-menu-heading"><b>Go to</b><kbd>ESC</kbd></div>{navItems.map(item => <button key={item.id} onClick={() => { changeSection(item.id); setMenuOpen(false) }}><item.icon size={15} /><span>{item.label}</span></button>)}</nav>}
    {toast && <div className="toast" role="status" aria-live="polite"><span className="toast-mark"><Mark size={20} /></span>{toast}<button aria-label="Dismiss" inert={mobileNav} onClick={() => setToast('')}><X size={15} /></button></div>}
    {canFloatAsk && <button ref={askTrigger} className="ask-trigger" aria-expanded={askOpen} aria-controls="pdao-assistant" inert={mobileNav} onClick={() => { setMenuOpen(false); setAskOpen(!askOpen) }}><MessageCircle size={16} /> Ask PDAO</button>}
    <button className="shortcut-trigger" aria-label="Open quick navigation" aria-expanded={menuOpen} inert={mobileNav} title="Quick navigation · Ctrl/⌘ K" onClick={() => setMenuOpen(open => !open)}><Command size={15} /></button>
    {featured && <span className="sr-only">Solana {formatUsdPrice(featured.price)} {featured.change.toFixed(2)} percent 24 hour change</span>}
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
        <h3>Dock Web3 ID</h3><p>Sign in with a DID from Dock Wallet through the Auth0 connection configured for this application.</p>
        <div className="dock-flow"><span>01</span><div><b>Choose Dock in sign-in</b><small>Auth0 opens its Universal Login and returns to this wallet.</small></div><ArrowRight size={15} /><span>02</span><div><b>Approve with your Dock Wallet</b><small>Scan the QR and approve the DID credential in Dock.</small></div></div>
        <button className="button-primary identity-action" disabled={!dockConfigured} onClick={onDockLogin}><Fingerprint size={16} /> Continue with Dock Web3 ID <ArrowUpRight size={15} /></button>
        <div className="identity-provider-foot"><ShieldCheck size={14} /> DID sign-in shares a verifiable credential; it does not expose the wallet recovery phrase.</div>
      </section>
    </div>
  </div>
}

function Welcome({ onEnter, onGoogle, onEmail, onCreateWallet, onRestoreWallet, onConnectWeb3 }: { onEnter: () => void; onGoogle: () => void; onEmail: () => void; onCreateWallet: () => void; onRestoreWallet: () => void; onConnectWeb3: () => void }) {
  return <main className="welcome-screen portfolio-welcome">
    <header className="welcome-top"><div className="welcome-brand"><BrandLockup size={36} detail="WALLET" /></div></header>
    <section className="wallet-entry" aria-labelledby="wallet-entry-title">
      <div className="wallet-entry-heading">
        <h1 id="wallet-entry-title">Open your wallet.</h1>
        <p>Connect a wallet you own or sign in to your PrivateDAO workspace.</p>
      </div>
      <div className="wallet-entry-art" aria-hidden="true"><div className="welcome-seal wallet-entry-emblem"><Mark size={128} /></div></div>
      <div className="wallet-entry-controls">
        <button className="wallet-entry-connect" type="button" onClick={onConnectWeb3}><Wallet size={19} aria-hidden="true" />Connect a Web3 wallet<ArrowRight size={17} aria-hidden="true" /></button>
        <div className="wallet-entry-local" role="group" aria-label="On-device wallets">
          <button type="button" onClick={onCreateWallet}><KeyRound size={16} aria-hidden="true" />Create a wallet</button>
          <button type="button" onClick={onRestoreWallet}><RotateCcw size={16} aria-hidden="true" />Restore a wallet</button>
        </div>
        <div className="wallet-entry-account" role="group" aria-label="Workspace sign-in">
          <button type="button" onClick={onGoogle}><span className="wallet-google-initial" aria-hidden="true">G</span>Continue with Google</button>
          <button type="button" onClick={onEmail}><Mail size={16} aria-hidden="true" />Continue with email</button>
        </div>
        <button className="wallet-entry-guest" type="button" onClick={onEnter}>Explore privately without sign-in<ArrowRight size={15} aria-hidden="true" /></button>
      </div>
    </section>
  </main>
}

function MarketTicker({ prices, state, refresh }: { prices: Market[]; state: string; refresh: () => void }) {
  return <div className="market-ticker"><div className="ticker-status"><span className={`status-light ${state === 'live' ? 'live' : ''}`} />{state === 'live' ? 'LIVE MARKET DATA' : state === 'loading' ? 'CONNECTING TO MARKET' : 'MARKET FEED UNAVAILABLE'}</div>{(prices.length ? prices.slice(0, 4) : []).map(coin => <div className="ticker-coin" key={coin.id}><img src={coin.image} alt="" /><b>{coin.symbol}</b><span>{formatUsdPrice(coin.price)}</span><small className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</small></div>)}{state !== 'live' && <span className="ticker-note">{state === 'unavailable' ? 'Prices will appear when the provider responds.' : 'Fetching latest prices…'}</span>}<button className="ticker-refresh" onClick={refresh}><RefreshCw size={14} /> Refresh</button></div>
}

function Overview({ prices, priceState, connectedWallets, onNavigate, refresh }: { prices: Market[]; priceState: string; connectedWallets: ConnectedExternalWallet[]; onNavigate: (s: Section) => void; refresh: () => void }) {
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [balances, setBalances] = useState<PortfolioBalance[]>([])
  const [tokenBalances, setTokenBalances] = useState<SolanaTokenBalance[]>([])
  const [tokenReadState, setTokenReadState] = useState<'idle' | 'loading' | 'live' | 'partial' | 'unavailable'>('idle')
  const [balanceState, setBalanceState] = useState<'empty' | 'loading' | 'live' | 'partial' | 'unavailable'>('loading')
  const [observed, setObserved] = useState('')
  useEffect(() => { void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(setLocalWallets).catch(() => setLocalWallets([])) }, [])
  const solanaAddresses = [...localWallets.map(wallet => wallet.solanaAddress), ...connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> => wallet.chain === 'solana').map(wallet => wallet.address)]
  const ethereumAddresses = [...localWallets.map(wallet => wallet.evmAddress), ...connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'evm' }> => wallet.chain === 'evm' && wallet.chainId.toLowerCase() === '0x1').map(wallet => wallet.address)]
  const addressKey = [...new Set([...solanaAddresses.map(address => `sol:${address}`), ...ethereumAddresses.map(address => `eth:${address}`)])].sort().join('|')
  const balanceRead = useRef(0)
  const [observedOwner, setObservedOwner] = useState('')
  const refreshBalances = async () => {
    const request = ++balanceRead.current
    if (!addressKey) { setBalances([]); setTokenBalances([]); setBalanceState('empty'); setTokenReadState('idle'); setObserved(''); return }
    setBalanceState('loading')
    setTokenReadState(solanaAddresses.length ? 'loading' : 'idle')
    try {
      const [result, tokenResult] = await Promise.all([
        readPortfolioBalances({ solana: solanaAddresses, ethereum: ethereumAddresses }),
        readSolanaTokenBalances(solanaAddresses),
      ])
      if (request !== balanceRead.current) return
      setObservedOwner(addressKey)
      setBalances(result)
      setTokenBalances(tokenResult.tokens)
      setTokenReadState(tokenResult.successfulReads ? tokenResult.failed ? 'partial' : 'live' : solanaAddresses.length ? 'unavailable' : 'idle')
      setObserved(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
      setBalanceState(result.length && result.some(item => item.amount !== null) ? result.some(item => item.error) ? 'partial' : 'live' : 'unavailable')
    } catch {
      if (request !== balanceRead.current) return
      setBalances([]); setTokenBalances([]); setObserved(''); setBalanceState('unavailable')
      setTokenReadState(solanaAddresses.length ? 'unavailable' : 'idle')
    }
  }
  useEffect(() => { void refreshBalances(); return () => { ++balanceRead.current } }, [addressKey])
  const visibleTokens = observedOwner === addressKey ? tokenBalances : []
  const assets = (['SOL', 'ETH'] as const).map(symbol => {
    const network = symbol === 'SOL' ? 'solana-mainnet' : 'ethereum-mainnet'
    const entries = (observedOwner === addressKey ? balances : []).filter(item => item.network === network)
    const market = prices.find(item => item.id === (symbol === 'SOL' ? 'solana' : 'ethereum'))
    const ageMs = Date.now() - (market?.observedAt ?? NaN)
    const price = priceState === 'live' && ageMs >= -60_000 && ageMs <= 300_000 && Number.isFinite(market?.price) ? market?.price : undefined
    const amount = entries[0]?.amount ?? null
    return { symbol, network: symbol === 'SOL' ? 'Solana · Mainnet' : 'Ethereum · Mainnet', entries, amount, price, usd: amount !== null && price !== undefined ? Number(amount) * price : null }
  }).filter(asset => asset.entries.length)
  const totalValue = assets.reduce((sum, asset) => sum + (asset.usd ?? 0), 0)
  const hasKnownValue = assets.some(asset => asset.usd !== null)
  const missingPrice = assets.some(asset => asset.amount !== null && asset.price === undefined)
  const incomplete = visibleTokens.length > 0 || tokenReadState === 'partial' || tokenReadState === 'unavailable' || balanceState === 'partial' || assets.some(asset => asset.amount === null) || (hasKnownValue && missingPrice)
  const displayedValue = hasKnownValue ? new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(totalValue) : '—'
  const balanceMessage = !addressKey ? 'Connect a wallet to see your balances.'
    : balanceState === 'loading' ? 'Updating balances…'
    : balanceState === 'unavailable' ? 'Network balances are unavailable.'
    : !hasKnownValue && missingPrice && balanceState !== 'partial' ? 'Balances confirmed. Live prices are unavailable.'
    : incomplete ? 'Estimate excludes unpriced or unavailable holdings.'
    : `Estimated from live prices · ${assets.length} network${assets.length === 1 ? '' : 's'}`

  return <div className="portfolio-overview">
    <section className="portfolio-summary" aria-labelledby="portfolio-value-label">
      <div className="portfolio-watermark" aria-hidden="true"><Mark size={144} /></div>
      <div className="portfolio-summary-head">
        <h2 id="portfolio-value-label">{hasKnownValue && incomplete ? 'Known portfolio value' : 'Portfolio value'} <span>USD</span></h2>
        <button type="button" className="portfolio-refresh" aria-label="Refresh portfolio balances and market prices" title="Refresh balances and prices" onClick={() => { void refreshBalances(); refresh() }}><RefreshCw size={16} aria-hidden="true" /></button>
      </div>
      <div className="portfolio-value" dir="ltr" aria-label={hasKnownValue ? undefined : 'Portfolio value unavailable'}>{hasKnownValue ? <>{incomplete && <span>≈ </span>}${displayedValue}</> : '—'}</div>
      <p className="portfolio-status" role="status">{balanceMessage}</p>
      <div className="portfolio-wallet-actions">
        <button type="button" onClick={() => onNavigate('wallet')}><Wallet size={16} aria-hidden="true" />{addressKey ? 'Manage wallets' : 'Connect wallet'}</button>
        {!addressKey && <button className="portfolio-create" type="button" onClick={() => onNavigate('wallet')}><Plus size={15} aria-hidden="true" />Create wallet</button>}
      </div>
    </section>
    <nav className="portfolio-shortcuts" aria-label="Portfolio actions">
      <button onClick={() => onNavigate('trade')}><ArrowLeftRight size={17} />Trade</button>
      <button onClick={() => onNavigate('payments')}><ArrowUpRight size={17} />Pay privately</button>
      <button onClick={() => onNavigate('exchange')}><Compass size={17} />Explore services</button>
    </nav>
    <div className="portfolio-ledgers">
      {addressKey && <section className="portfolio-ledger" aria-labelledby="portfolio-holdings-title">
        <header className="portfolio-ledger-head"><h2 id="portfolio-holdings-title">Balances by network</h2>{observed && <small>Checked {observed}</small>}</header>
        {assets.map(asset => {
          const addressCount = asset.entries.reduce((count, entry) => count + entry.addresses, 0)
          const partial = asset.entries.some(entry => entry.error)
          return <article className="portfolio-asset" key={asset.symbol}>
            <div><b>{asset.symbol === 'SOL' ? 'Solana' : 'Ethereum'}</b><small>{addressCount} address{addressCount === 1 ? '' : 'es'}{partial ? ' · Partial read' : ''}</small></div>
            <div className="portfolio-quantity"><b dir="ltr">{asset.amount === null ? '—' : `${asset.amount} ${asset.symbol}`}</b><small>{asset.usd === null ? asset.amount === null ? 'Balance unavailable' : 'Price unavailable' : money(asset.usd, 2)}</small></div>
          </article>
        })}
        {visibleTokens.map(token => <article className="portfolio-asset" key={token.mint}>
          <div><b title={token.mint} dir="ltr">{token.mint.slice(0, 5)}…{token.mint.slice(-5)}</b><small>Solana token · {token.owners} wallet{token.owners === 1 ? '' : 's'} · {token.accounts} account{token.accounts === 1 ? '' : 's'}</small></div>
          <div className="portfolio-quantity"><b dir="ltr">{token.amount}</b><small>Price unavailable</small></div>
        </article>)}
        {tokenReadState === 'loading' && <p className="portfolio-read-note">Reading Solana token balances…</p>}
        {tokenReadState === 'partial' && <p className="portfolio-read-note">Some Solana token balances are unavailable.</p>}
        {tokenReadState === 'unavailable' && <p className="portfolio-read-note">Solana token balances are unavailable.</p>}
        {!assets.length && !visibleTokens.length && <p className="portfolio-read-note">{balanceState === 'loading' ? 'Loading wallet balances…' : 'Network balances could not be loaded.'}</p>}
      </section>}
      <section className="portfolio-ledger" aria-labelledby="portfolio-market-title">
        <header className="portfolio-ledger-head"><h2 id="portfolio-market-title">Market watch</h2><button onClick={() => onNavigate('markets')}>All markets<ArrowRight size={14} aria-hidden="true" /></button></header>
        {priceState === 'live' && prices.length > 0 ? <table className="portfolio-quotes">
          <thead><tr><th scope="col">Asset</th><th scope="col">Price</th><th scope="col">24h</th></tr></thead>
          <tbody>{prices.slice(0, 4).map(coin => <tr key={coin.id}>
            <th scope="row"><span className="portfolio-coin">{coin.image && <img src={coin.image} alt="" />}<span><b>{coin.name}</b><small>{coin.symbol}</small></span></span></th>
            <td><bdi>{formatUsdPrice(coin.price)}</bdi></td><td className={Number.isFinite(coin.change) ? coin.change >= 0 ? 'positive' : 'negative' : undefined}><bdi>{Number.isFinite(coin.change) ? `${coin.change >= 0 ? '+' : ''}${coin.change.toFixed(2)}%` : '—'}</bdi></td>
          </tr>)}</tbody>
        </table> : <div className="portfolio-feed-status"><span>{priceState === 'loading' ? 'Fetching prices…' : 'Market prices are unavailable.'}</span>{priceState !== 'loading' && <button onClick={refresh}>Try again</button>}</div>}
        <button className="portfolio-alpha-link" onClick={() => onNavigate('alpha')}>Explore alpha<ArrowUpRight size={14} aria-hidden="true" /></button>
      </section>
    </div>
  </div>
}

function Markets({ prices, state, refresh }: { prices: Market[]; state: string; refresh: () => void }) {
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'Trending' | 'Top volume' | 'Watchlist'>('Trending')
  const [watchlist, setWatchlist] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem('pdao-market-watchlist') ?? '[]') as string[] } catch { return [] } })
  const toggleWatch = (id: string) => setWatchlist(current => { const next = current.includes(id) ? current.filter(item => item !== id) : [...current, id]; localStorage.setItem('pdao-market-watchlist', JSON.stringify(next)); return next })
  const filtered = prices.filter(coin => `${coin.name} ${coin.symbol}`.toLowerCase().includes(search.toLowerCase()))
  const visible = (mode === 'Watchlist' ? filtered.filter(coin => watchlist.includes(coin.id)) : [...filtered].sort(mode === 'Top volume' ? (a, b) => b.volume - a.volume : (a, b) => Math.abs(b.change) - Math.abs(a.change)))
  return <><NetworkHealth /><section className="data-page card-surface"><div className="data-toolbar"><div className="market-tabs">{(['Trending','Top volume','Watchlist'] as const).map(tab => <button key={tab} className={mode === tab ? 'tab-active' : ''} onClick={() => setMode(tab)}>{tab}</button>)}</div><label className="search-field"><Search size={16} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search assets" /><kbd>/</kbd></label></div><div className="data-table market-table" aria-busy={state === 'loading'}><div className="table-head"><span>ASSET</span><span>7D TREND</span><span>PRICE</span><span>24H</span><span>24H VOLUME</span><span /></div>{visible.map((coin, index) => <div className="table-row" key={coin.id}><span className="asset-cell"><span className="rank">{String(index + 1).padStart(2, '0')}</span><img src={coin.image} alt="" /><span><b>{coin.name}</b><small>{coin.symbol}</small></span></span><span className="table-spark"><Sparkline data={coin.sparkline} positive={coin.change >= 0} /></span><b className="mono-value">{formatUsdPrice(coin.price)}</b><span className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</span><span className="mono-value muted-value">{money(coin.volume, 0)}</span><button className="watch-toggle" onClick={() => toggleWatch(coin.id)} aria-label={`${watchlist.includes(coin.id) ? 'Remove' : 'Add'} ${coin.name} ${watchlist.includes(coin.id) ? 'from' : 'to'} watchlist`}><Star size={15} fill={watchlist.includes(coin.id) ? 'currentColor' : 'none'} /></button></div>)}{state !== 'live' && <div className="table-empty" role="status" aria-live="polite"><Activity size={19} /><b>{state === 'loading' ? 'Loading live market data' : 'Live market feed is unavailable'}</b><p>Prices are never replaced with sample values.</p><button className="button-secondary" onClick={refresh}><RefreshCw size={14} /> Refresh prices</button></div>}{state === 'live' && visible.length === 0 && <div className="table-empty" role="status" aria-live="polite">{mode === 'Watchlist' ? 'Your watchlist is ready. Star an asset to keep it here.' : 'No assets match this search.'}</div>}</div><div className="table-foot"><span><i className={`status-light ${state === 'live' ? 'live' : ''}`} />{state === 'live' ? 'Live market data' : 'Waiting for provider'}</span><span>Source: CoinGecko <span className="footer-dot">·</span> Market prices are informational</span></div></section></>
}

function NetworkHealth() {
  const [items, setItems] = useState<NetworkStatus[]>([])
  const [state, setState] = useState<'loading' | 'live' | 'unavailable'>('loading')
  const [observed, setObserved] = useState('')
  const refresh = async () => {
    setState('loading')
    try {
      const response = await fetch('https://agents.privatedao.org/api/network/health', { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`Network health returned ${response.status}`)
      const body = await response.json() as { results?: NetworkStatus[] }
      const rows = body.results ?? []
      setItems(rows)
      setObserved(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
      setState(rows.length ? 'live' : 'unavailable')
    } catch { setState('unavailable') }
  }
  useEffect(() => { void refresh() }, [])
  return <section className="network-health card-surface" aria-busy={state === 'loading'}><div className="network-health-head"><div><span className="small-label">NETWORK CONNECTIVITY</span><h2>Across the ecosystem.</h2></div><button className="refresh-inline" onClick={() => void refresh()}><RefreshCw size={13} /> Refresh</button></div>{state === 'live' ? <div className="network-health-grid">{items.map(item => <article key={item.network} className="network-health-item"><span className={`network-health-dot ${item.status === 'rpc_healthy' ? 'healthy' : ''}`} /><div><b>{item.label ?? item.network.replaceAll('-', ' ')}</b><small>{item.status.replaceAll('_', ' ')}{item.cluster ? ` · ${item.cluster}` : ''}</small></div><span className="network-latency">{typeof item.latency_ms === 'number' ? `${item.latency_ms} ms` : '—'}</span></article>)}</div> : <div className="network-health-empty" role="status" aria-live="polite">{state === 'loading' ? 'Checking live network endpoints…' : 'Network health is unavailable.'} <button onClick={() => void refresh()}>Retry</button></div>}<div className="network-health-foot"><span>Read-only RPC checks</span><span>{observed ? `Updated ${observed}` : 'Status pending'}</span></div></section>
}

const swapAssets = {
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
} as const

function parseTokenAmount(value: string, decimals: number): string {
  if (!/^\d+(\.\d*)?$/.test(value.trim())) throw new Error('Enter a valid positive amount.')
  const [whole, fraction = ''] = value.trim().split('.')
  if (fraction.length > decimals) throw new Error(`This asset supports up to ${decimals} decimal places.`)
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals) || '0')
  if (units <= 0n) throw new Error('Enter a positive amount.')
  return units.toString()
}

function formatTokenAmount(value: string | undefined, decimals: number): string {
  if (!value || !/^\d+$/.test(value)) return '—'
  const units = BigInt(value), scale = 10n ** BigInt(decimals)
  const whole = units / scale, fraction = (units % scale).toString().padStart(decimals, '0').slice(0, 6).replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

async function fetchPdaoReply(body: string, requireSources: boolean, signal?: AbortSignal) {
  const response = await fetch(`${window.PDAO_CONFIG.walletApi.origin}/v1/ai/ask`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body, signal,
  })
  const result = await response.json() as { answer?: string; error?: string; sources?: unknown }
  signal?.throwIfAborted()
  if (!response.ok || typeof result.answer !== 'string' || !result.answer.trim())
    throw new Error(result.error || 'PDAO Intelligence is temporarily unavailable. Please try again.')
  const sources = readResearchSources(result.sources)
  if (requireSources && !sources.length) throw new Error('No web sources returned. Retry search or continue with it turned off.')
  return { answer: result.answer, sources }
}

function requestPdaoInsight(message: string, context: 'bot_policy_review' | 'trade_quote_review', responseLanguage = preferredResponseLanguage(), researchQuery?: string) {
  return fetchPdaoReply(JSON.stringify({ message, context, responseLanguage, ...(researchQuery && { research: true, researchQuery }) }), Boolean(researchQuery))
}

function Trade({ prices, priceState, amount, setAmount, connectedWallets, onNavigate }: { prices: Market[]; priceState: 'loading' | 'live' | 'unavailable'; amount: string; setAmount: (s: string) => void; connectedWallets: ConnectedExternalWallet[]; onNavigate: (section: Section) => void }) {
  const [from, setFrom] = useState<'SOL' | 'USDC'>('SOL')
  const [to, setTo] = useState<'SOL' | 'USDC'>('USDC')
  const [localWallets, setLocalWallets] = useState<WalletRecord[]>([])
  const [payerId, setPayerId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [order, setOrder] = useState<JupiterIntent | null>(null)
  const [inspection, setInspection] = useState<InspectedSwap | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [execution, setExecution] = useState<JupiterReceipt | null>(() => readJupiterReceipt(localStorage))
  const [providerResult, setProviderResult] = useState<JupiterProviderResult | null>(null)
  const [chainState, setChainState] = useState<JupiterChainState>('pending')
  const operation = useRef(false)
  const mounted = useRef(false)
  const activePayer = useRef('')
  const [aiReview, setAiReview] = useState('')
  const [aiReviewBusy, setAiReviewBusy] = useState(false)
  const [aiReviewError, setAiReviewError] = useState('')

  useEffect(() => { void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(setLocalWallets).catch(() => setLocalWallets([])) }, [])
  const connectedSolana = connectedWallets.filter((wallet): wallet is Extract<ConnectedExternalWallet, { chain: 'solana' }> => wallet.chain === 'solana')
  const selectedExternal = connectedSolana.find(wallet => `external:${wallet.id}` === payerId)
  const selectedLocal = localWallets.find(wallet => `local:${wallet.id}` === payerId)
  const payerAddress = selectedExternal?.address ?? selectedLocal?.solanaAddress ?? ''
  useEffect(() => { activePayer.current = payerAddress }, [payerAddress])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const outputAsset = order ? (order.outputMint === SOL_MINT ? 'SOL' : 'USDC') : to
  const outputDecimals = swapAssets[outputAsset].decimals
  const showUnits = (value: bigint, decimals: number) => {
    const digits = value.toString().padStart(decimals + 1, '0')
    const fraction = digits.slice(-decimals).replace(/0+$/, '')
    return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : '')
  }
  const pending = Boolean(execution && !['finalized', 'failed', 'expired'].includes(chainState))
  useEffect(() => {
    if (!execution) return
    const connection = new Connection('https://api.mainnet-beta.solana.com', 'confirmed')
    let active = true
    let timer: number | undefined
    const observe = async () => {
      const state = await readJupiterChainStatus(connection, execution)
      if (!active) return
      setChainState(state)
      if (!['finalized', 'failed', 'expired'].includes(state)) timer = window.setTimeout(() => void observe(), 4_000)
    }
    void observe()
    return () => { active = false; window.clearTimeout(timer) }
  }, [execution])
  const marketAsset = priceState === 'live' ? prices.find(coin => coin.symbol === from) : undefined

  useEffect(() => {
    if (!payerId) {
      const preferred = connectedSolana[0] ? `external:${connectedSolana[0].id}` : localWallets[0] ? `local:${localWallets[0].id}` : ''
      if (preferred) setPayerId(preferred)
    }
  }, [payerId, connectedSolana, localWallets])

  const clearQuote = () => { setOrder(null); setInspection(null); setAccepted(false); setError(''); setAiReview(''); setAiReviewError('') }
  const reviewTradeWithAI = async () => {
    if (!order || !inspection || aiReviewBusy) return
    if (Date.now() >= order.expiresAt) {
      setAiReviewError('This quote has expired. Request a fresh quote before asking for a review.')
      return
    }
    setAiReviewBusy(true); setAiReviewError(''); setAiReview('')
    const message = [
      `Review this user-proposed spot swap on Solana Mainnet: ${amount} ${from} to ${formatTokenAmount(order.quotedOutput.toString(), outputDecimals)} ${to}.`,
      `Provider: Jupiter Metis. Quote fee: ${order.platformFeeBps} basis points.`,
      `Quote age at request: ${Math.max(0, Math.round((Date.now() - (order.expiresAt - JUPITER_REVIEW_MS)) / 1000))} seconds.`,
      'Discuss quote freshness, slippage, fees, token concentration and what evidence is missing. Treat these browser-provided quote details as unverified. Do not execute or authorize anything; the user must inspect and approve the wallet transaction.',
    ].join(' ')
    try { setAiReview((await requestPdaoInsight(message, 'trade_quote_review')).answer) }
    catch (reason) { setAiReviewError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.') }
    finally { setAiReviewBusy(false) }
  }
  const getQuote = async () => {
    if (operation.current || pending) return
    operation.current = true; setBusy(true); clearQuote()
    try {
      if (!payerAddress) throw new Error('Connect or select a Solana wallet first.')
      const input = swapAssets[from], output = swapAssets[to]
      const units = parseTokenAmount(amount, input.decimals)
      const selection = { payer: payerAddress, inputMint: input.mint, outputMint: output.mint, inputAmount: BigInt(units) }
      const params = new URLSearchParams({ inputMint: input.mint, outputMint: output.mint, amount: units,
        taker: payerAddress, maxSupportedTransactionVersion: '0', excludeRouters: 'jupiterz,dflow,okx',
        priorityFeeLamports: String(MAX_JUPITER_PRIORITY_LAMPORTS), broadcastFeeType: 'maxCap',
      })
      const requestedAt = Date.now()
      const response = await fetch(`https://api.jup.ag/swap/v2/order?${params}`, {
        headers: { accept: 'application/json' }, signal: AbortSignal.timeout(JUPITER_REVIEW_MS),
      })
      const body: unknown = await response.json()
      if (!response.ok) throw new Error(`Jupiter quote returned HTTP ${response.status}.`)
      const intent = readJupiterIntent(body, selection, requestedAt)
      const transaction = decodeJupiterTransaction(intent.transactionBase64)
      const connection = new Connection('https://api.mainnet-beta.solana.com', 'confirmed')
      const checked = await inspectJupiterSwap({ connection, transaction, intent })
      assertJupiterReviewCurrent(intent, { ...selection, payer: activePayer.current })
      setInspection(checked); setOrder(intent)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not fetch a live Jupiter order.') }
    finally { operation.current = false; setBusy(false) }
  }

  const executeSwap = async () => {
    if (!order || !inspection || !accepted || !payerAddress || pending || operation.current) return
    operation.current = true; setBusy(true); setError('')
    try {
      const previous = readJupiterReceipt(localStorage)
      if (previous && previous.signature !== execution?.signature) {
        setChainState('pending'); setExecution(previous)
        throw new Error('A previous swap is awaiting a chain check.')
      }
      const selection = { inputMint: swapAssets[from].mint, outputMint: swapAssets[to].mint,
        inputAmount: BigInt(parseTokenAmount(amount, swapAssets[from].decimals)) }
      const current = () => {
        if (!mounted.current) throw new Error('Trade was closed before submission.')
        assertJupiterReviewCurrent(order, { ...selection, payer: activePayer.current })
      }
      current()
      const transaction = decodeJupiterTransaction(order.transactionBase64)
      const connection = new Connection('https://api.mainnet-beta.solana.com', 'confirmed')
      const checked = await inspectJupiterSwap({ connection, transaction, intent: order })
      if (checked.messageHash !== inspection.messageHash || checked.maxNetworkFee !== inspection.maxNetworkFee ||
          checked.maxAccountRent !== inspection.maxAccountRent) throw new Error('The reviewed transaction or fees changed.')
      current()
      const prepared: PreparedSolanaTransaction = { transactionBase64: order.transactionBase64, version: 'v0', requiredSigners: [order.payer] }
      let signedTransaction: string
      if (selectedExternal) signedTransaction = await signWithExternalSolanaWallet(selectedExternal, prepared)
      else if (selectedLocal) {
        const { signPreparedSolanaTransaction } = await import('./lib/walletVault')
        current()
        signedTransaction = await signPreparedSolanaTransaction(selectedLocal, passphrase, prepared, payerAddress)
      } else throw new Error('Select a connected or local Solana signer.')

      const signature = await verifySignedJupiterOrder(signedTransaction, order, inspection.messageHash)
      const blockhash = transaction.message.recentBlockhash
      if (!(await connection.isBlockhashValid(blockhash, { commitment: 'confirmed' })).value)
        throw new Error('The signed transaction blockhash expired. Request a new quote.')
      current()
      const concurrent = readJupiterReceipt(localStorage)
      if (concurrent && concurrent.signature !== execution?.signature) {
        setChainState('pending'); setExecution(concurrent)
        throw new Error('A previous swap is awaiting a chain check.')
      }
      const receipt = { signature, blockhash, lastValidBlockHeight: order.lastValidBlockHeight }
      saveJupiterReceipt(localStorage, receipt)
      setChainState('pending'); setExecution(receipt); setProviderResult(null); setPassphrase(''); clearQuote()
      try {
        const response = await fetch('https://api.jup.ag/swap/v2/execute', {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ signedTransaction, requestId: order.requestId, lastValidBlockHeight: order.lastValidBlockHeight }),
          signal: AbortSignal.timeout(20_000),
        })
        setProviderResult(normalizeJupiterExecution(await response.json(), response.ok, signature))
      } catch { setProviderResult(normalizeJupiterExecution(null, false, signature)) }
    } catch (reason) { clearQuote(); setError(reason instanceof Error ? reason.message : 'The Jupiter order could not be submitted.') }
    finally { operation.current = false; setBusy(false) }
  }

  const receiptLabel: Record<JupiterChainState, string> = {
    pending: 'Awaiting Solana confirmation', confirmed: 'Confirmed on Solana', finalized: 'Finalized on Solana',
    failed: 'Solana finalized the transaction with an error', expired: 'Blockhash expired without an observed transaction',
    unavailable: 'Solana receipt lookup unavailable',
  }
  return <div className="trade-layout"><section className="trade-panel card-surface">
    <div className="trade-heading"><div><span className="small-label">SOLANA MAINNET · JUPITER SWAP V2</span><h2>From one asset to another.</h2></div><button className="icon-button" aria-label="Refresh quote" onClick={getQuote} disabled={busy || pending}><RefreshCw size={16} /></button></div>
    <nav className="trade-shortcuts" aria-label="Wallet actions"><button onClick={() => { onNavigate('wallet'); window.setTimeout(() => document.getElementById('send-assets')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100) }}><ArrowUpRight size={15} /><span><b>Send</b><small>Open wallet transfers</small></span></button><button onClick={() => { onNavigate('wallet'); window.setTimeout(() => document.getElementById('receive-assets')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100) }}><ArrowDownLeft size={15} /><span><b>Receive</b><small>Show deposit addresses</small></span></button><button onClick={() => onNavigate('payments')}><LockKeyhole size={15} /><span><b>Pay privately</b><small>PrivatePAY x402</small></span></button><button onClick={() => onNavigate('ask')}><MessageCircle size={15} /><span><b>Ask PDAO</b><small>AI research assistant</small></span></button></nav>
    <div className="trade-input-card"><div className="trade-input-top"><span>You pay</span><span>Network <b>Solana</b></span></div><div className="trade-input-line"><input inputMode="decimal" disabled={busy} value={amount} onChange={event => { setAmount(event.target.value); clearQuote() }} aria-label="Amount to trade" /><select disabled={busy} value={from} onChange={event => { setFrom(event.target.value as 'SOL' | 'USDC'); if (event.target.value === to) setTo(from === 'SOL' ? 'USDC' : 'SOL'); clearQuote() }} aria-label="Asset to pay"><option>SOL</option><option>USDC</option></select></div><div className="trade-fiat">{marketAsset && Number(amount) ? `≈ ${money(Number(amount) * marketAsset.price)}` : 'Live market value appears when available'}</div></div>
    <button className="swap-direction" aria-label="Reverse assets" disabled={busy} onClick={() => { setFrom(to); setTo(from); clearQuote() }}><ArrowDownLeft size={17} /></button>
    <div className="trade-input-card receive-card"><div className="trade-input-top"><span>You receive</span><span>{order ? 'Jupiter estimate' : 'Live quote'}</span></div><div className="trade-input-line"><span className="receive-placeholder">{order ? formatTokenAmount(order.quotedOutput.toString(), outputDecimals) : '—'}</span><select disabled={busy} value={to} onChange={event => { setTo(event.target.value as 'SOL' | 'USDC'); if (event.target.value === from) setFrom(to); clearQuote() }} aria-label="Asset to receive"><option>USDC</option><option>SOL</option></select></div><div className="trade-fiat">{order ? `Estimated ${outputAsset} from Jupiter` : 'Expected output appears after a fresh provider quote'}</div></div>
    <div className="trade-details"><span>Route <b>Metis ExactIn</b></span><span>Jupiter fee <b>{order ? `${order.platformFeeBps} bps` : 'Shown in quote'}</b></span><span>Fee asset <b>{order?.feeMint === SOL_MINT ? 'SOL' : order?.feeMint === USDC_MINT ? 'USDC' : '—'}</b></span></div>
    <label className="trade-payer-select">Signing wallet<select disabled={busy} value={payerId} onChange={event => { setPayerId(event.target.value); clearQuote() }}><option value="">Select a Solana wallet</option>{connectedSolana.map(wallet => <option value={`external:${wallet.id}`} key={wallet.id}>{wallet.name} · {wallet.address.slice(0, 6)}…{wallet.address.slice(-5)}</option>)}{localWallets.map(wallet => <option value={`local:${wallet.id}`} key={wallet.id}>PrivateDAO local · {wallet.solanaAddress.slice(0, 6)}…{wallet.solanaAddress.slice(-5)}</option>)}</select>{payerAddress && <small>{payerAddress}</small>}</label>
    {selectedLocal && <label className="trade-passphrase">Unlock this local wallet<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} placeholder="Vault passphrase" /></label>}
    {order && inspection && <div className="swap-review"><div><span className="status-light live" /><b>Inspected order · simulation passed</b><small>Metis · wallet transaction hash {inspection.messageHash.slice(0, 16)}… · re-quote after 25 seconds</small></div><dl><dt>Input</dt><dd>{showUnits(order.inputAmount, swapAssets[from].decimals)} {from}</dd><dt>Expected output</dt><dd>{showUnits(order.quotedOutput, outputDecimals)} {outputAsset}</dd><dt>Minimum received</dt><dd>{showUnits(order.minimumOutput, outputDecimals)} {outputAsset}</dd><dt>Slippage</dt><dd>{order.slippageBps} bps</dd><dt>Programs</dt><dd>{inspection.programs.length} approved</dd><dt>Network fee ceiling</dt><dd>{showUnits(inspection.maxNetworkFee, 9)} SOL</dd><dt>Account rent ceiling</dt><dd>{showUnits(inspection.maxAccountRent, 9)} SOL</dd></dl><label className="swap-review-check"><input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} /> I reviewed the amount, inspected route and fee details.</label><div className="trade-ai-review"><button type="button" className="button-secondary" onClick={() => void reviewTradeWithAI()} disabled={aiReviewBusy}><Sparkles size={14} /> {aiReviewBusy ? 'Reviewing quote…' : 'Ask PDAO AI to review this quote'}</button>{aiReviewError && <p className="form-error" role="alert">{aiReviewError}</p>}{aiReview && <p className="trade-ai-answer" dir="auto" aria-live="polite">{aiReview}</p>}<small>Bedrock analysis of quote details only. It cannot place or sign a trade.</small></div></div>}
    {error && <div className="form-error" role="alert">{error}</div>}
    {execution && <div role="status" className={`swap-result ${chainState === 'finalized' || chainState === 'confirmed' ? 'success' : chainState === 'failed' || chainState === 'expired' ? 'failed' : ''}`}><b>{receiptLabel[chainState]}</b><a href={`https://solscan.io/tx/${execution.signature}`} target="_blank" rel="noreferrer">View transaction on Solscan <ExternalLink size={13} /></a>{pending && providerResult && <small>{providerResult.detail}</small>}</div>}
    {!order && <button className="button-primary trade-submit" onClick={() => payerAddress ? void getQuote() : onNavigate('wallet')} disabled={busy || pending || from === to}>{busy ? 'Fetching Jupiter route…' : !payerAddress ? 'Choose or connect a wallet' : 'Get live Jupiter quote'}{!busy && <ArrowRight size={16} />}</button>}
    {order && inspection && <button className="button-primary trade-submit" onClick={() => void executeSwap()} disabled={busy || pending || !accepted || Boolean(selectedLocal && !passphrase)}>{busy ? 'Inspecting & waiting for wallet…' : 'Approve in wallet & execute'}<ArrowLeftRight size={16} /></button>}
    <p className="trade-caption"><ShieldCheck size={14} /> The selected wallet signs locally. No transaction is sent before your approval.</p>
  </section><aside className="trade-aside card-surface"><span className="small-label">LIVE EXECUTION</span><div className="execution-item"><span><Activity size={18} /></span><div><b>Competing routes</b><p>Jupiter returns the selected live router and quote details for this exact wallet and amount.</p></div></div><div className="execution-item"><span><ShieldCheck size={18} /></span><div><b>Wallet approval first</b><p>Review the app quote and your wallet’s own transaction approval before signing.</p></div></div><div className="execution-item"><span><LockKeyhole size={18} /></span><div><b>Keys stay on-device</b><p>External wallets sign in their own approval surface; local vault signing stays in this device.</p></div></div><div className="aside-market"><div className="aside-market-head"><span>MARKET SNAPSHOT</span><span className="service-live"><i /> LIVE</span></div>{prices.slice(0,3).map(coin => <div className="aside-market-row" key={coin.id}><img src={coin.image} alt="" /><b>{coin.symbol}</b><span>{formatUsdPrice(coin.price)}</span><small className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</small></div>)}</div></aside></div>
}

function Alpha({ prices, state, onNavigate }: { prices: Market[]; state: string; onNavigate: (s: Section) => void }) {
  const movers = [...prices].sort((a,b) => Math.abs(b.change) - Math.abs(a.change)).slice(0,3)
  const lead = movers[0]
  return <div className="alpha-page"><section className="alpha-hero"><div className="alpha-text"><span className="alpha-badge"><Sparkles size={14} /> MARKET PULSE</span><h2>Follow the current.<br /><em>Keep your course.</em></h2><p>Use market movement as a starting point for research. Every signal is a snapshot, not a prediction.</p><button className="button-bright" onClick={() => onNavigate('markets')}>Explore markets <ArrowRight size={16} /></button></div><div className="alpha-visual">{lead ? <div className="alpha-live-card"><div className="alpha-live-head"><span><img src={lead.image} alt="" /><span><small>LARGEST 24H MOVE</small><b>{lead.name} <i>{lead.symbol}</i></b></span></span><span className={`alpha-live-state ${lead.change >= 0 ? 'positive' : 'negative'}`}>{lead.change >= 0 ? '+' : ''}{lead.change.toFixed(2)}%</span></div><div className="alpha-live-price">{formatUsdPrice(lead.price)}</div><div className="alpha-live-chart"><Sparkline data={lead.sparkline} positive={lead.change >= 0} large /></div><div className="alpha-live-foot"><span>7-day price history</span><span>CoinGecko · USD</span></div></div> : <div className="alpha-live-empty"><Activity size={22} /><b>{state === 'loading' ? 'Reading the live market' : 'Market data is unavailable'}</b><span>{state === 'loading' ? 'The chart appears when the provider responds.' : 'Refresh the market feed to try again.'}</span></div>}</div></section><div className="alpha-metrics"><div><span>ASSETS TRACKED</span><b>{state === 'live' ? String(prices.length).padStart(2, '0') : '—'}</b></div><div><span>MARKET SOURCE</span><b>{state === 'live' ? 'COINGECKO' : 'UNAVAILABLE'}</b></div><div><span>MOVE WINDOW</span><b>24 HOURS</b></div></div><section className="alpha-movers card-surface"><div className="section-card-heading"><div><span className="small-label">NOTABLE MOVEMENT</span><h2>Where attention is gathering.</h2></div><span className="muted-caption">Largest absolute changes · 24h</span></div>{movers.length ? movers.map((coin, index) => <div className="mover-row" key={coin.id}><span className="mover-index">0{index + 1}</span><img src={coin.image} alt="" /><b>{coin.name}</b><span className="mover-chart"><Sparkline data={coin.sparkline} positive={coin.change >= 0} /></span><b className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</b></div>) : <div className="table-empty">Live data is unavailable right now.</div>}</section></div>
}

function Exchange({ services, totals, state, query, setQuery, category, setCategory, refresh, onOpenPayments }: { services: Service[]; totals: ReturnType<typeof catalogCounts>; state: string; query: string; setQuery: (s: string) => void; category: string; setCategory: (s: string) => void; refresh: () => void; onOpenPayments: () => void }) {
  const categories = ['All services','Verification','Intelligence','Risk','Agent Services','Transactions','Financial Services']
  const agentOrigin = 'https://agents.privatedao.org'
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const selected = state === 'live' && selectedId ? services.find(service => service.id === selectedId) : undefined
  const [inputText, setInputText] = useState('{\n  "record": {}\n}')
  const [job, setJob] = useState<AgentJob | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const jobId = typeof job?.id === 'string' ? job.id : typeof job?.job_id === 'string' ? job.job_id : ''
  const terms = selected ? catalogPrice(selected) : undefined
  const canRun = terms?.kind === 'paid' || terms?.kind === 'free'
  const paid = terms?.kind === 'paid'

  const selectService = (service: Service) => {
    if (service.id === privatePayServiceId) { onOpenPayments(); return }
    setSelectedId(service.id)
    setJob(null)
    setError('')
    const schema = service.input_schema as { properties?: Record<string, unknown> } | undefined
    const properties = schema?.properties ? Object.keys(schema.properties) : []
    const first = properties[0]
    setInputText(JSON.stringify(first ? { [first]: first === 'network' ? catalogTargetNetworks(service)?.[0] ?? '' : '' } : { record: {} }, null, 2))
  }

  const createJob = async () => {
    if (!selected?.id || !canRun || busy || selected.id === privatePayServiceId) return
    setBusy(true)
    setError('')
    try {
      let input: unknown
      try { input = JSON.parse(inputText) } catch { throw new Error('Input must be valid JSON.') }
      const response = await fetch(`${agentOrigin}/api/jobs`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ service_id: selected.id, input }) })
      const data = await response.json().catch(() => ({})) as AgentJob
      if (!response.ok) throw new Error(data.error || `Agent Exchange returned ${response.status}`)
      setJob(data)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The service could not be started.') }
    finally { setBusy(false) }
  }

  useEffect(() => {
    if (!jobId || !job || ['completed', 'failed', 'cancelled', 'recovery_required'].includes(String(job.status ?? job.state).toLowerCase())) return
    const timer = window.setInterval(() => {
      void fetch(`${agentOrigin}/api/jobs/${encodeURIComponent(jobId)}`, { headers: { accept: 'application/json' } }).then(async response => {
        const data = await response.json().catch(() => ({})) as AgentJob
        if (response.ok) setJob(data)
      }).catch(() => undefined)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [agentOrigin, job, jobId])

  return <div className="exchange-page"><section className="exchange-hero"><div className="exchange-hero-copy"><span className="exchange-status"><i className={state === 'live' ? 'is-live' : ''} />{state === 'live' ? 'CONNECTED TO AGENT EXCHANGE' : state === 'loading' ? 'CONNECTING TO AGENT EXCHANGE' : 'AGENT EXCHANGE UNAVAILABLE'}</span><h2>Real services.<br /><em>Inside your wallet.</em></h2><p>Review capabilities, supported networks and published prices. PrivatePAY handles payments using the x402 HTTP protocol.</p><div className="exchange-capabilities"><span><ShieldCheck size={14} /> Read-only tools</span><i /> <span><LockKeyhole size={14} /> PrivatePAY</span><i /> <span><Activity size={14} /> Live catalog</span></div></div><div className="exchange-orbit"><div className="exchange-orbit-ring ring1" /><div className="exchange-orbit-ring ring2" /><div className="exchange-core"><Mark size={42} /></div><div className="orbit-token token-a"><ShieldCheck size={15} /></div><div className="orbit-token token-b"><Command size={15} /></div><div className="orbit-token token-c"><Activity size={15} /></div></div></section><div className="catalog-toolbar"><div className="catalog-count"><span className="eyebrow-dot" /><b>{state === 'live' ? totals.capabilities : '—'}</b> capabilities {state === 'live' && <small>({totals.paid} paid · {totals.free} free){totals.paymentService && ' · PrivatePAY payment service'}</small>} <button className="refresh-inline" onClick={refresh}><RefreshCw size={13} /> Refresh</button></div><div className="catalog-search"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Describe what you need or filter services" /></div><div className="category-scroll">{categories.map(tab => <button key={tab} className={tab === category ? 'chosen' : ''} onClick={() => setCategory(tab)}>{tab}</button>)}</div></div>{selected && <section className="service-detail card-surface"><div className="service-detail-head"><div><span className="small-label">SELECTED LIVE CAPABILITY</span><h2>{selected.title ?? selected.name ?? selected.id}</h2><p>{selected.summary ?? selected.description ?? 'A live capability from the PDAO Agent Exchange.'}</p></div><button className="icon-button" onClick={() => setSelectedId(undefined)} aria-label="Close service details"><X size={16} /></button></div><div className="service-detail-meta"><span><b>{selected.id}</b> · {selected.category ?? 'PDAO service'}</span><span>{terms?.label}</span><span>{selected.status}</span><span>Target networks: {catalogNetworks(selected).targets}</span><span>Payment network: {catalogNetworks(selected).payment}</span><span>{selected.input ?? 'JSON input'}</span></div><div className="service-run-grid"><div><label className="service-json-label"><FileJson size={14} /> Service input JSON<textarea value={inputText} onChange={event => setInputText(event.target.value)} spellCheck={false} /></label><p className="service-schema-hint">Use the published input contract for this route. The wallet sends only this JSON and never sends recovery phrases or private keys.</p></div><div className="service-run-side"><div className="service-run-note"><ShieldCheck size={16} /><span><b>{paid ? 'Quote first' : canRun ? 'Read-only execution' : 'Price unavailable'}</b><small>{paid ? 'Creates an exact unpaid job/quote. Payment and signing remain separate, explicit steps.' : canRun ? 'Runs the selected free capability and tracks its provider status.' : 'Refresh the catalog to check current pricing before running this capability.'}</small></span></div>{canRun && <button className="button-primary" onClick={() => void createJob()} disabled={busy || !selected.id}>{busy ? 'Starting…' : paid ? 'Create exact quote' : 'Run free service'}<ArrowRight size={15} /></button>}{error && <div className="form-error" role="alert">{error}</div>}{job && <div className="service-job-status"><span className="small-label">JOB STATUS</span><b>{String(job.status ?? job.state ?? 'created').replaceAll('_', ' ')}</b>{jobId && <code>{jobId}</code>}{job.receipt_id && <a href={`${agentOrigin}/api/receipts/${encodeURIComponent(job.receipt_id)}`} target="_blank" rel="noreferrer">Open receipt <ExternalLink size={12} /></a>}<details><summary>Provider response</summary><pre>{JSON.stringify(job, null, 2)}</pre></details></div>}</div></div></section>}{state === 'live' ? <div className="service-grid">{services.map((service, index) => <ServiceCard key={service.id ?? index} service={service} onSelect={selectService} />)}{!services.length && <div className="table-empty">No catalog entries match this filter.</div>}</div> : <div className="service-empty card-surface"><Compass size={25} /><b>{state === 'loading' ? 'Loading live service catalog' : 'Could not reach the live catalog'}</b><p>Catalog details and prices are provided by Agent Exchange.</p><button className="button-secondary" onClick={refresh}><RefreshCw size={14} /> Try again</button></div>}</div>
}
function ServiceCard({ service, onSelect }: { service: Service; onSelect: (service: Service) => void }) {
  const paymentService = service.id === privatePayServiceId
  const title = paymentService ? 'PrivatePAY' : service.title ?? service.name ?? service.id ?? 'PDAO service'
  const terms = catalogPrice(service)
  const networks = catalogNetworks(service)
  const href = !paymentService && typeof service.public_url === 'string' && /^https:\/\//i.test(service.public_url) ? service.public_url : undefined
  return <article className="service-card card-surface"><button className="service-card-main" onClick={() => onSelect(service)}><div className="service-card-top"><span className="service-icon"><Command size={20} /></span><span className="service-category">{paymentService ? 'Payment service' : service.category ?? 'PDAO service'}</span></div><code>{service.id ?? 'agent.service'}</code><h3>{title}</h3><p>{paymentService ? 'Prepare a private payment using the x402 HTTP protocol.' : service.summary ?? service.description ?? 'A live capability from the PDAO Agent Exchange.'}</p></button><div className="service-card-networks"><span>Target networks: {networks.targets}</span><span>Payment network: {networks.payment}</span>{service.status && <span>{service.status}</span>}</div><div className="service-card-footer"><span><b>{terms.label}</b></span><div className="service-card-actions"><button className="service-card-link" onClick={() => onSelect(service)} aria-label={paymentService ? 'Open PrivatePAY payments' : `Open ${title}`}><ArrowRight size={15} /></button>{href ? <a className="service-card-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={`View public ${title}`}><ArrowUpRight size={17} /></a> : null}</div></div></article>
}

function Wallets({ onToast, standardWallets, evmProviders, connectedWallets, connectionAttempts, mobileWalletSetup, mobileWalletSetupError, extensionRuntime, accountScope, openOnDeviceTools, onSignInForImport, onConnectSolana, onConnectEvm, onConnectEmbedded, onDisconnectExternal, onRescanWallets }: {
  onToast: (message: string) => void
  standardWallets: readonly StandardWallet[]
  evmProviders: EvmProviderOption[]
  connectedWallets: ConnectedExternalWallet[]
  connectionAttempts: WalletConnectionAttempts
  mobileWalletSetup: MobileWalletAdapterSetup | null
  mobileWalletSetupError: string
  extensionRuntime: boolean
  accountScope: string
  openOnDeviceTools: boolean
  onSignInForImport?: () => void
  onConnectSolana: (wallet: StandardWallet) => void
  onConnectEvm: (provider: EvmProviderOption) => void
  onConnectEmbedded: () => void
  onDisconnectExternal: (id: string) => void
  onRescanWallets: () => void
}) {
  const [records, setRecords] = useState<WalletRecord[]>([])
  const [flow, setFlow] = useState<'create' | 'import' | 'unlock' | null>(null)
  const [selected, setSelected] = useState<WalletRecord | null>(null)
  const [phrase, setPhrase] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [backupConfirmed, setBackupConfirmed] = useState(false)
  const [verifiedWalletId, setVerifiedWalletId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [importMode, setImportMode] = useState<'account' | 'watch' | null>(null)
  const exchangeEntry = useRef<HTMLButtonElement>(null)
  const watchEntry = useRef<HTMLButtonElement>(null)

  const closeExchangeImport = () => {
    const trigger = importMode === 'watch' ? watchEntry : exchangeEntry
    setImportMode(null)
    window.requestAnimationFrame(() => trigger.current?.focus())
  }

  const reload = async () => {
    try { const { listWallets } = await import('./lib/walletVault'); setRecords(await listWallets()) }
    catch { setError('This browser does not provide secure local wallet storage.') }
  }
  useEffect(() => { void reload() }, [])

  const closeFlow = () => { setFlow(null); setSelected(null); setPhrase(''); setPassphrase(''); setBackupConfirmed(false); setError('') }
  const beginCreate = () => { setPhrase(createRecoveryPhrase()); setFlow('create'); setError('') }
  const beginImport = () => { setPhrase(''); setFlow('import'); setError('') }
  const submitWallet = async () => {
    setBusy(true); setError('')
    try {
      const { saveWallet } = await import('./lib/walletVault')
      const record = await saveWallet(phrase, passphrase)
      setRecords(existing => [...existing, record])
      closeFlow()
      onToast('Wallet encrypted and saved on this device.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save this wallet.') }
    finally { setBusy(false) }
  }
  const unlock = async () => {
    if (!selected) return
    setBusy(true); setError('')
    try {
      const { unlockWallet } = await import('./lib/walletVault')
      await unlockWallet(selected, passphrase)
      setVerifiedWalletId(selected.id)
      setPassphrase('')
      setFlow(null)
      onToast('Wallet unlocked locally. You can sign PrivatePAY transactions after reviewing their terms.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not unlock this wallet.') }
    finally { setBusy(false) }
  }

  return <div className="wallets-layout">
    <WalletConnections accountScope={accountScope} standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets} connectionAttempts={connectionAttempts} mobileWalletSetup={mobileWalletSetup} mobileWalletSetupError={mobileWalletSetupError} extensionRuntime={extensionRuntime} onConnectSolana={onConnectSolana} onConnectEvm={onConnectEvm} onConnectEmbedded={onConnectEmbedded} onDisconnect={onDisconnectExternal} onRescan={onRescanWallets} onToast={onToast} />
    <details className="wallet-exchange-entry wallet-disclosure card-surface">
      <summary><ArrowDownLeft size={17} aria-hidden="true" /> Import and watch <ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="wallet-exchange-entry-summary">
        <div>
          <p>Import exchange balances or follow a public address without signing access.</p>
        </div>
        <div className="wallet-exchange-entry-actions">
          <button type="button" ref={exchangeEntry} className="button-secondary" aria-expanded={importMode === 'account'} aria-controls="wallet-exchange-panel" onClick={() => setImportMode('account')}>Import exchange account</button>
          <button type="button" ref={watchEntry} className="button-secondary" aria-expanded={importMode === 'watch'} aria-controls="wallet-exchange-panel" onClick={() => setImportMode('watch')}>Watch a public address</button>
        </div>
      </div>
      <div id="wallet-exchange-panel" hidden={!importMode}>
        {importMode && <Suspense fallback={<p role="status">Opening import tools…</p>}>
          <WalletExchangePanel key={`${accountScope}:${importMode}`} accountScope={accountScope} mode={importMode} onClose={closeExchangeImport} onSignIn={onSignInForImport} />
        </Suspense>}
      </div>
    </details>
    <details className="wallet-local-tools wallet-disclosure card-surface" open={openOnDeviceTools || records.length > 0 ? true : undefined}>
      <summary><KeyRound size={17} aria-hidden="true" /> On-device wallets <ChevronDown size={16} aria-hidden="true" /></summary>
      <p>Your recovery phrase is encrypted with your passphrase and stays on this device.</p>
      <div className="wallet-buttons">
        <button className="button-secondary" onClick={beginCreate}><Plus size={16} /> Create a new wallet</button>
        <button className="button-secondary" onClick={beginImport}><Wallet size={16} /> Import recovery phrase</button>
      </div>
      {records.length > 0 && <div className="wallet-records">{records.map(record => <article className="wallet-record" key={record.id}>
        <div className="record-heading"><span className="record-chain"><Mark size={24} /></span><div><b>PrivateDAO wallet</b><small>Created {new Date(record.createdAt).toLocaleDateString()}</small></div><button className="record-unlock" onClick={() => { setSelected(record); setFlow('unlock') }}>Unlock wallet</button></div>
        <div className="wallet-record-address"><span><i className="solana-dot" /> Solana</span><PublicWalletAddress address={record.solanaAddress} label="Solana" copyLabel="Copy Solana address" onToast={onToast} /></div>
        <div className="wallet-record-address"><span><i className="evm-dot" /> EVM</span><PublicWalletAddress address={record.evmAddress} label="EVM" copyLabel="Copy EVM address" onToast={onToast} /></div>
        <div className="record-actions"><span>{verifiedWalletId === record.id ? <><i className="status-light live" /> Wallet unlocked locally</> : 'Encrypted on this device'}</span><button onClick={() => {
          if (!window.confirm('Remove this encrypted wallet from this device? Make sure you have your recovery phrase backed up first.')) return
          void import('./lib/walletVault').then(({ removeWallet }) => removeWallet(record.id)).then(() => {
            setRecords(items => items.filter(item => item.id !== record.id))
            if (verifiedWalletId === record.id) setVerifiedWalletId(null)
          })
        }}>Remove</button></div>
      </article>)}</div>}
    </details>
    <SendNative records={records} connectedWallets={connectedWallets} />
    <ReceiveAddresses records={records} connectedWallets={connectedWallets} onToast={onToast} />
    {flow && <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) closeFlow() }}><section className="wallet-modal card-surface" role="dialog" aria-modal="true" aria-labelledby="wallet-modal-title"><div className="modal-heading"><div><span className="small-label">LOCAL WALLET VAULT</span><h2 id="wallet-modal-title">{flow === 'create' ? 'Create your wallet' : flow === 'import' ? 'Restore your wallet' : 'Unlock your wallet'}</h2></div><button className="icon-button" aria-label="Close" onClick={closeFlow}><X size={18} /></button></div>{flow === 'create' && <><p className="modal-copy">Write these words down and keep them offline. This is the only recovery key to your wallet.</p><div className="phrase-grid">{phrase.split(' ').map((word, index) => <div key={`${word}-${index}`}><small>{String(index + 1).padStart(2, '0')}</small><b>{word}</b></div>)}</div><button className="phrase-copy" onClick={() => void navigator.clipboard.writeText(phrase).then(() => onToast('Recovery phrase copied. Clear your clipboard after saving it offline.')).catch(() => setError('Clipboard access failed. Write the words down manually.'))}>Copy recovery phrase <ArrowUpRight size={14} /></button><label className="backup-confirm"><input type="checkbox" checked={backupConfirmed} onChange={event => setBackupConfirmed(event.target.checked)} /><span>I’ve written the recovery phrase down and stored it offline.</span></label></>}{flow === 'import' && <><label className="modal-field">Recovery phrase<textarea value={phrase} onChange={event => setPhrase(event.target.value)} placeholder="Enter your 12 or 24 recovery words" rows={3} autoComplete="off" spellCheck={false} /></label><p className={`phrase-validity ${phrase.trim() ? checkRecoveryPhrase(phrase) ? 'valid' : 'invalid' : ''}`}>{phrase.trim() ? checkRecoveryPhrase(phrase) ? 'Recovery phrase verified' : 'Check the words and their order' : 'Phrase is processed on this device only'}</p></>}{flow !== 'unlock' && <><label className="modal-field">Unlock passphrase<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} minLength={12} autoComplete="new-password" placeholder="At least 12 characters" /></label><p className="passphrase-hint">This passphrase encrypts the wallet on this device. It cannot recover a lost recovery phrase.</p></>}{flow === 'unlock' && <label className="modal-field">Unlock passphrase<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} autoComplete="current-password" placeholder="Your wallet passphrase" onKeyDown={event => { if (event.key === 'Enter') void unlock() }} /></label>}{error && <div className="form-error" role="alert">{error}</div>}<div className="modal-actions"><button className="button-secondary" onClick={closeFlow}>Cancel</button>{flow === 'unlock' ? <button className="button-primary" onClick={() => void unlock()} disabled={!passphrase || busy}>{busy ? 'Unlocking…' : 'Unlock wallet'}</button> : <button className="button-primary" onClick={() => void submitWallet()} disabled={busy || passphrase.length < 12 || (flow === 'create' && !backupConfirmed) || (flow === 'import' && !checkRecoveryPhrase(phrase))}>{busy ? 'Encrypting…' : flow === 'create' ? 'Encrypt & save wallet' : 'Restore & encrypt'}</button>}</div></section></div>}
  </div>
}

function WalletExchangePanel({ accountScope, mode, onClose, onSignIn }: {
  accountScope: string
  mode: 'account' | 'watch'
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
  const addresses = [
    ...records.flatMap(record => [
      { id: `local-sol-${record.id}`, name: 'PrivateDAO wallet', network: 'Solana', address: record.solanaAddress },
      { id: `local-evm-${record.id}`, name: 'PrivateDAO wallet', network: 'EVM networks', address: record.evmAddress },
    ]),
    ...connectedWallets.map(wallet => ({ id: wallet.id, name: wallet.name, network: externalWalletNetwork(wallet), address: wallet.address })),
  ]
  return <section id="receive-assets" className="receive-addresses card-surface"><div className="section-card-heading"><div><span className="small-label">RECEIVE ASSETS</span><h2>Public deposit addresses</h2></div><span className="heading-icon"><ArrowDownLeft size={17} /></span></div><p>Use the address for its matching network only. These are public addresses; never share a recovery phrase or private key.</p>{addresses.length ? <div className="receive-address-list">{addresses.map(item => <article key={item.id}><span><b>{item.name}</b><small>{item.network}</small></span><PublicWalletAddress address={item.address} label={`${item.name} ${item.network}`} onToast={onToast} /></article>)}</div> : <div className="holdings-message">Create or connect a wallet to display a receive address.</div>}</section>
}

function externalWalletNetwork(wallet: ConnectedExternalWallet) {
  if (wallet.chain === 'evm') return `EVM · ${wallet.chainId}`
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

const ecosystemSiteLinks = [
  { label: 'Contact', href: 'https://privatedao.org/contact', icon: MessageCircle },
  { label: 'Thesis', href: 'https://privatedao.org/thesis', icon: BookOpen },
  { label: 'Products', href: 'https://privatedao.org/products', icon: Layers },
]
const ecosystemAgentLinks = [
  { label: 'Marketplace', href: 'https://agents.privatedao.org/marketplace', icon: Store },
  { label: 'Connect', href: 'https://agents.privatedao.org/connect', icon: Link2 },
  { label: 'A2A discovery', href: 'https://agents.privatedao.org/a2a', icon: Network },
]
const pdaoTokenMint = '9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump'

function EcosystemResources({ detailsRef, onToast }: {
  detailsRef: React.Ref<HTMLDetailsElement>
  onToast: (message: string) => void
}) {
  return <details className="ecosystem-resources" id="ecosystem-resources" ref={detailsRef}>
    <summary><Mark size={22} /> Help &amp; ecosystem <ChevronDown size={16} aria-hidden="true" /></summary>
    <nav className="ecosystem-links" aria-label="Community and support">
      <a href="https://x.com/privateDAOOS" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M18.9 2H22l-6.8 7.8L23.2 22h-6.3L12 14.4 5.4 22H2.2l7.5-8.7L.9 2h6.5l4.6 6.9L18.9 2Zm-1.1 18h1.7L6.5 3.9H4.7L17.8 20Z" /></svg> @privateDAOOS on X</a>
      <a href="https://t.me/PrivateDAOO" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M22.2 3.5 18.8 20c-.25 1.16-.95 1.45-1.92.9l-5.2-3.85-2.51 2.42c-.28.28-.51.51-1.04.51l.39-5.3L18.15 6c.42-.37-.09-.58-.65-.21L5.59 13.3.46 11.7c-1.11-.35-1.13-1.11.24-1.64L20.77 2.3c.93-.34 1.74.22 1.43 1.2Z" /></svg> @PrivateDAOO on Telegram</a>
      <a href="mailto:support@privatedao.org"><Mail size={16} aria-hidden="true" /> support@privatedao.org</a>
    </nav>
    <nav className="ecosystem-links" aria-label="PrivateDAO site">
      {ecosystemSiteLinks.map(({ label, href, icon: Icon }) => <a key={href} href={href} target="_blank" rel="noopener noreferrer"><Icon size={16} aria-hidden="true" /> {label}</a>)}
    </nav>
    <nav className="ecosystem-links" aria-label="Agent Exchange">
      {ecosystemAgentLinks.map(({ label, href, icon: Icon }) => <a key={href} href={href} target="_blank" rel="noopener noreferrer"><Icon size={16} aria-hidden="true" /> {label}</a>)}
    </nav>
    <details className="ecosystem-token">
      <summary><Coins size={16} aria-hidden="true" /> PDAO token <ChevronDown size={16} aria-hidden="true" /></summary>
      <div>
        <p>Solana mainnet mint</p>
        <PublicWalletAddress address={pdaoTokenMint} label="PDAO Solana" addressType="mint address" onToast={onToast} />
        <a className="ecosystem-token-page" href="https://privatedao.org/token" target="_blank" rel="noopener noreferrer">Official token page <ExternalLink size={14} aria-hidden="true" /></a>
      </div>
    </details>
  </details>
}

const suggestedWallets = [
  { name: 'Phantom', chain: 'Solana', href: 'https://phantom.com/download' },
  { name: 'Solflare', chain: 'Solana', href: 'https://solflare.com/download' },
  { name: 'Backpack', chain: 'Solana', href: 'https://backpack.app/download' },
  { name: 'MetaMask', chain: 'EVM', href: 'https://metamask.io/download/' },
  { name: 'Rabby', chain: 'EVM', href: 'https://rabby.io/' },
  { name: 'Coinbase Wallet', chain: 'Multi-chain', href: 'https://www.coinbase.com/wallet/downloads' },
]

function WalletProviderButton({ id, name, icon, connected, mobileChooser = false, attempt, onConnect }: { id: string; name: string; icon: string; connected: boolean; mobileChooser?: boolean; attempt?: WalletConnectionAttempt; onConnect: () => void }) {
  const pending = attempt?.state === 'pending'
  const error = attempt?.state === 'failed' ? attempt.message : undefined
  const label = connected ? 'Connected' : pending ? 'Connecting…' : mobileChooser ? 'Open wallet chooser' : 'Connect'
  return <div className="wallet-provider-entry">
    <button type="button" className="wallet-provider-option" onClick={onConnect} disabled={connected || pending} aria-describedby={error ? `${id}-error` : undefined}>
      {icon ? <img src={icon} alt="" /> : <Wallet size={24} aria-hidden="true" />}
      <span><b>{name}</b><small>{connected ? 'Connected to this app' : pending ? 'Waiting for wallet approval' : mobileChooser ? 'Choose a compatible Solana wallet on your device' : 'Detected in this browser'}</small></span>
      <span className={connected ? 'provider-state connected' : 'provider-state'}>{label}</span>
    </button>
    {error && <p id={`${id}-error`} className="wallet-provider-error" role="alert" dir="auto">{error}</p>}
  </div>
}

function WalletConnections({ accountScope, standardWallets, evmProviders, connectedWallets, connectionAttempts, mobileWalletSetup, mobileWalletSetupError, extensionRuntime, onConnectSolana, onConnectEvm, onConnectEmbedded, onDisconnect, onRescan, onToast }: {
  accountScope: string
  standardWallets: readonly StandardWallet[]
  evmProviders: EvmProviderOption[]
  connectedWallets: ConnectedExternalWallet[]
  connectionAttempts: WalletConnectionAttempts
  mobileWalletSetup: MobileWalletAdapterSetup | null
  mobileWalletSetupError: string
  extensionRuntime: boolean
  onConnectSolana: (wallet: StandardWallet) => void
  onConnectEvm: (provider: EvmProviderOption) => void
  onConnectEmbedded: () => void
  onDisconnect: (id: string) => void
  onRescan: () => void
  onToast: (message: string) => void
}) {
  const compatibleSolana = standardWallets.filter(wallet => wallet.chains.some(chain => chain.startsWith('solana:')) && Boolean(wallet.features['standard:connect']))
  const detectedNames = new Set([...compatibleSolana.map(wallet => wallet.name.toLowerCase()), ...evmProviders.map(provider => provider.info.name.toLowerCase())])
  const embeddedAttempt = connectionAttempts.embedded
  const nativeAndroid = Capacitor.getPlatform() === 'android'
  const androidBrowser = !nativeAndroid && /\bAndroid\b/i.test(navigator.userAgent)
  const walletConnectProject = window.PDAO_CONFIG.walletConnect?.projectId
  const nativeWallet = nativeAndroid ? compatibleSolana.find(wallet => wallet.name === 'Mobile Wallet Adapter') : undefined
  const nativeId = nativeWallet ? getWalletProviderId(nativeWallet) : undefined
  const nativeAttempt = nativeId ? connectionAttempts[nativeId] : undefined
  const nativeConnected = nativeWallet && connectedWallets.some(item => item.chain === 'solana' && item.wallet === nativeWallet)
  const methods = useRef<HTMLDetailsElement>(null)
  const openMethods = () => {
    const panel = methods.current
    if (!panel) return
    panel.open = true
    panel.querySelector('summary')?.focus()
  }
  return <section className="wallet-connect-hub card-surface">
    <div className="wallet-hub-heading">
      <div className="wallet-hub-title"><span className="wallet-hub-mark"><Mark size={31} /></span><div><h2>{connectedWallets.length ? 'Connected accounts' : 'Connect a wallet'}</h2><p>{connectedWallets.length ? 'Review and copy your public addresses.' : 'Approve the connection in your wallet.'}</p></div></div>
      {nativeWallet ? !nativeConnected && <button type="button" className="button-primary wallet-primary-connect" disabled={nativeAttempt?.state === 'pending'} aria-describedby={nativeAttempt?.state === 'failed' ? 'native-wallet-connection-error' : undefined} onClick={() => onConnectSolana(nativeWallet)}>
        <Wallet size={16} aria-hidden="true" /> {nativeAttempt?.state === 'pending' ? 'Waiting for wallet approval' : 'Open wallet chooser'}
      </button> : !nativeAndroid && <button type="button" className="button-primary wallet-primary-connect" onClick={openMethods}><Wallet size={16} aria-hidden="true" /> {connectedWallets.length ? 'Connect another wallet' : 'Choose a connection'}</button>}
    </div>
    {nativeAttempt?.state === 'failed' && <p className="wallet-provider-error" id="native-wallet-connection-error" role="alert" dir="auto">{nativeAttempt.message}</p>}
    {nativeAndroid && mobileWalletSetupError && <p className="wallet-provider-error" role="alert" dir="auto">{mobileWalletSetupError}</p>}
    {nativeAndroid && !nativeWallet && mobileWalletSetup === 'unavailable' && <p className="wallet-provider-context">Install a compatible Solana wallet, then scan again under Connection options.</p>}
    {connectedWallets.length > 0 && <div className="external-wallet-grid">{connectedWallets.map(item => <article className="external-wallet-card" key={item.id}>
      <div className="external-wallet-brand">{item.icon ? <img src={item.icon} alt="" /> : <Wallet size={22} />}<span><b>{item.name}</b><small>{externalWalletNetwork(item)} · connected</small></span><i className="external-connected-dot" /></div>
      <PublicWalletAddress address={item.address} label={`${item.name} ${externalWalletNetwork(item)}`} onToast={onToast} />
      <button className="wallet-disconnect" onClick={() => onDisconnect(item.id)}>Disconnect from this app</button>
    </article>)}</div>}
    <details className="wallet-disclosure wallet-connection-options" ref={methods}>
      <summary><Link2 size={17} aria-hidden="true" /> Connection options <ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="wallet-hub-actions"><button className="refresh-inline" onClick={onRescan} aria-label="Scan for wallets again"><RefreshCw size={13} /> Scan again</button></div>
    {extensionRuntime && !nativeAndroid && <>
      <Suspense fallback={<p className="wallet-provider-context" role="status">Loading browser wallet import…</p>}>
        <ChromeWalletAccountImport accountScope={accountScope} onToast={onToast} />
      </Suspense>
      <p className="wallet-provider-context">For signing with a browser wallet, connect in a separate web session. <a href={hostedWalletConnectionsUrl} target="_blank" rel="noreferrer">Open the hosted wallet connection page <ExternalLink size={13} /></a></p>
    </>}
    {androidBrowser && <div className="wallet-provider-context">
      {mobileWalletSetup === 'unavailable' && <p>Mobile Wallet Adapter is unavailable in this view. Try a wallet browser below or watch a public address.</p>}
      <p>Open the hosted wallet in your provider’s own browser to connect there. That session stays in the wallet browser.</p>
      <div className="wallet-browser-links">
        <a className="button-secondary" href={mobileWalletBrowserLinks.phantom} target="_blank" rel="noreferrer">Open in Phantom</a>
        <a className="button-secondary" href={mobileWalletBrowserLinks.solflare} target="_blank" rel="noreferrer">Open in Solflare</a>
        <a className="button-secondary" href={mobileWalletBrowserLinks.metamask} target="_blank" rel="noreferrer">Open in MetaMask</a>
      </div>
    </div>}
    {!nativeAndroid && mobileWalletSetupError && <p className="wallet-provider-error" role="alert" dir="auto">{mobileWalletSetupError}</p>}
    {walletConnectProject && /^[a-f0-9]{32}$/i.test(walletConnectProject)
      ? <Suspense fallback={<p className="wallet-provider-context" role="status">Loading WalletConnect import…</p>}>
        <WalletConnectAccountImport key={`${accountScope}:${walletConnectProject}`} projectId={walletConnectProject} accountScope={accountScope} onToast={onToast} />
      </Suspense>
      : <p className="wallet-provider-context">WalletConnect import is unavailable in this deployment. You can still watch a public address.</p>}
    {window.PDAO_CONFIG.web3auth.enabled && <>
      <div className="wallet-embedded-option"><div><b>PrivateDAO embedded wallet</b><small>Separate wallet creation with Web3Auth. It never starts after Auth0 sign-in.</small></div><button className="button-secondary" onClick={onConnectEmbedded} disabled={embeddedAttempt?.state === 'pending'} aria-describedby={embeddedAttempt?.state === 'failed' ? 'embedded-wallet-error' : undefined}>{embeddedAttempt?.state === 'pending' ? 'Connecting…' : 'Create or connect'}</button></div>
      {embeddedAttempt?.state === 'failed' && <p id="embedded-wallet-error" className="wallet-provider-error" role="alert" dir="auto">{embeddedAttempt.message}</p>}
    </>}
    {!nativeAndroid && <div className="wallet-provider-columns">
      <div className="wallet-provider-group">
        <div className="wallet-provider-title"><span className="wallet-chain-icon solana-chain">S</span><div><b>Solana wallets</b><small>Wallet Standard discovery</small></div><span className="provider-count">{compatibleSolana.length} available</span></div>
        {compatibleSolana.length ? compatibleSolana.map(wallet => {
          const id = getWalletProviderId(wallet)
          const connected = connectedWallets.some(item => item.chain === 'solana' && item.wallet === wallet)
          return <WalletProviderButton key={id} id={id} name={wallet.name} icon={wallet.icon} connected={connected} mobileChooser={wallet.name === 'Mobile Wallet Adapter'} attempt={connectionAttempts[id]} onConnect={() => onConnectSolana(wallet)} />
        }) : <div className="wallet-provider-empty"><span>No compatible Solana wallet was detected in this browser.</span><small>Install a wallet that supports Wallet Standard, then return here to connect.</small></div>}
      </div>
      <div className="wallet-provider-group">
        <div className="wallet-provider-title"><span className="wallet-chain-icon evm-chain">Ξ</span><div><b>EVM wallets</b><small>EIP‑6963 provider discovery</small></div><span className="provider-count">{evmProviders.length} found</span></div>
        {evmProviders.length ? evmProviders.map(option => {
          const id = getWalletProviderId(option.provider)
          const connected = connectedWallets.some(item => item.chain === 'evm' && item.provider === option.provider)
          return <WalletProviderButton key={id} id={id} name={option.info.name} icon={option.info.icon} connected={connected} attempt={connectionAttempts[id]} onConnect={() => onConnectEvm(option)} />
        }) : <div className="wallet-provider-empty"><span>No EVM wallet provider was detected in this browser.</span><small>Multiple providers are discovered separately when they support EIP‑6963.</small></div>}
      </div>
    </div>}
    {nativeAndroid && <p className="wallet-provider-context">Native external EVM signing is unavailable. You can still watch a public address.</p>}
    {!nativeAndroid && <div className="wallet-install-row"><div><b>Looking for another wallet?</b><small>These options were not detected here. Install one and return; the app checks again automatically when it opens.</small></div><div className="wallet-install-options">{suggestedWallets.filter(item => !detectedNames.has(item.name.toLowerCase())).map(item => <a key={item.name} href={item.href} target="_blank" rel="noreferrer"><span>{item.name}</span><small>{item.chain} · not detected</small><ArrowUpRight size={14} /></a>)}</div></div>}
    <div className="wallet-standard-foot"><ShieldCheck size={16} /><span>Wallet providers control the approval screen and signing.{!nativeAndroid && ' “Not detected” means this browser did not announce that provider; it does not mean the wallet is unavailable on your device.'}</span></div>
    </details>
  </section>
}

type BotTab = 'Policy' | 'Vault' | 'Team Bots' | 'DApp Browser'
type BotPolicy = { name: string; network: string; strategy: string; tokens: string; maxOrder: string; dailyBudget: string; slippage: string; stopLoss: string; takeProfit: string }
type TeamBot = { id: string; name: string; role: string; strategy: string; scope: string; enabled: boolean; routeId?: string }
type BotApp = { name: string; detail: string; url: string; mark: string; color: string }

const botPolicyKey = 'pdao-bot-policy-v1'
const teamBotsKey = 'pdao-team-bots-v1'
const defaultBotPolicy: BotPolicy = { name: 'My PDAO Bot', network: 'Solana Mainnet', strategy: 'Momentum', tokens: 'SOL, USDC', maxOrder: '25', dailyBudget: '100', slippage: '50', stopLoss: '8', takeProfit: '15' }
const defaultTeamBots: TeamBot[] = [
  { id: 'scout', name: 'Market Scout', role: 'Research', strategy: 'Momentum watch', scope: 'Public market signals', enabled: false },
  { id: 'risk', name: 'Risk Analyst', role: 'Risk review', strategy: 'Liquidity & holder review', scope: 'Read-only evidence', enabled: false },
]
const tradingApps: BotApp[] = [
  { name: 'Pump.fun', detail: 'Token launches · Solana', url: 'https://pump.fun/', mark: 'P', color: 'coral' },
  { name: 'Moonshot', detail: 'Discover & trade · Solana', url: 'https://moonshot.com/', mark: 'M', color: 'violet' },
  { name: 'GMGN', detail: 'Token discovery · Solana', url: 'https://gmgn.ai/', mark: 'G', color: 'mint' },
  { name: 'Axiom', detail: 'Trading terminal · multichain', url: 'https://axiom.trade/', mark: 'A', color: 'blue' },
  { name: 'BullX', detail: 'Trading terminal · Solana', url: 'https://bullx.io/', mark: 'B', color: 'gold' },
  { name: 'Photon', detail: 'Token discovery · Solana', url: 'https://photon-sol.tinyastro.io/', mark: 'Φ', color: 'cyan' },
]

function readLocal<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key)
    return value ? { ...fallback as object, ...JSON.parse(value) as object } as T : fallback
  } catch { return fallback }
}

function BotsWorkspace({ accountScope, prices, catalog, onToast, onNavigate }: { accountScope: string; prices: Market[]; catalog: BotStatusRead<BotCatalogService[]>; onToast: (message: string) => void; onNavigate: (section: Section) => void }) {
  const [tab, setTab] = useState<BotTab>('Policy')
  const [policy, setPolicy] = useState<BotPolicy>(() => readLocal(botPolicyKey, defaultBotPolicy))
  const [team, setTeam] = useState<TeamBot[]>(() => {
    try {
      const saved = localStorage.getItem(teamBotsKey)
      const parsed = saved ? JSON.parse(saved) as TeamBot[] : defaultTeamBots
      // Restoring a local preference never grants trading or payment authority.
      return parsed.map(bot => ({ ...bot, enabled: bot.enabled === true && Boolean(bot.routeId) }))
    }
    catch { return defaultTeamBots }
  })
  const [secrets, setSecrets] = useState<import('./lib/walletVault').BotSecretRecord[]>([])
  const [secretLabel, setSecretLabel] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [vaultPassphrase, setVaultPassphrase] = useState('')
  const [unlockPassphrase, setUnlockPassphrase] = useState('')
  const [revealed, setRevealed] = useState<{ id: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [autopilot, setAutopilot] = useState<BotStatusRead<PrivatePayAutopilotStatus>>({ state: 'loading' })
  const autopilotRequest = useRef(0)
  const [botAiAnswer, setBotAiAnswer] = useState('')
  const [botAiBusy, setBotAiBusy] = useState(false)
  const [dictating, setDictating] = useState(false)
  const [talking, setTalking] = useState(false)
  const botHistory = useRef<AskHistoryMessage[]>([])
  const [botAiError, setBotAiError] = useState('')
  const [botQuestion, setBotQuestion] = useState('')
  const [botLanguage, setBotLanguage] = useState(DEFAULT_VOICE_LANGUAGE)
  const [researchTopic, setResearchTopic] = useState<string | null>(null)
  const [botSources, setBotSources] = useState<ResearchSource[]>([])
  const botComposer = useRef<HTMLTextAreaElement>(null)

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

  const updatePolicy = (key: keyof BotPolicy, value: string) => setPolicy(current => ({ ...current, [key]: value }))
  const savePolicy = () => {
    try { localStorage.setItem(botPolicyKey, JSON.stringify(policy)); onToast('Strategy policy saved on this device.') }
    catch { setError('Could not save the policy in this browser.') }
  }
  const saveTeam = (next: TeamBot[]) => {
    setTeam(next)
    try { localStorage.setItem(teamBotsKey, JSON.stringify(next)) }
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
    setError('')
    try {
      const { unlockBotSecret } = await import('./lib/walletVault')
      const value = await unlockBotSecret(record, unlockPassphrase)
      setRevealed({ id: record.id, value }); setUnlockPassphrase('')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not unlock this secret.') }
  }
  const routes = projectBotRoutes(catalog, policy.network)
  const agentRoutes = routes.state === 'ready' ? routes.value : []
  const relatedServices = agentRoutes.slice(0, 4)
  const routeTitle = (route: BotCatalogService) => route.title || route.name || route.id
  const routeSummary = routes.state === 'ready'
    ? `${agentRoutes.length} catalog routes for this network`
    : routes.state === 'loading' ? 'Checking Agent Exchange…' : botStatusFailureLabel(routes)
  const trading = projectBotTradingStatus(policy.network)
  const countLabel = (count: BotStatusRead<number>) => count.state === 'ready'
    ? String(count.value)
    : count.state === 'loading' ? 'Checking…' : botStatusFailureLabel(count)
  const updateTeamBot = (id: string, update: Partial<TeamBot>) => saveTeam(team.map(item => item.id === id ? { ...item, ...update } : item))
  const toggleTeamBot = (bot: TeamBot) => {
    if (!bot.enabled && !agentRoutes.some(route => route.id === bot.routeId)) {
      onToast('Choose a current catalog route for this network before enabling this local profile.')
      return
    }
    saveTeam(team.map(item => item.id === bot.id ? { ...item, enabled: !item.enabled } : item))
  }
  const reviewPolicyWithAI = async () => {
    if (botAiBusy || talking || (researchTopic !== null && researchTopic.trim().length < 2)) return
    setBotAiBusy(true); setBotAiError(''); setBotAiAnswer(''); setBotSources([])
    const strategies = ['Momentum', 'DCA', 'Launch scout', 'Copy-trade research', 'Custom']
    const networks = ['Solana Mainnet', 'Base', 'Ethereum']
    const safeTokens = policy.tokens.split(/[\s,]+/).filter(token => /^\$?[A-Za-z][A-Za-z0-9.-]{0,11}$/.test(token)).slice(0, 6)
    const boundedNumber = (raw: string, max: number) => {
      const value = Number(raw)
      return Number.isFinite(value) && value >= 0 && value <= max ? String(value) : 'not configured'
    }
    const marketHints = prices.slice(0, 4).map(asset => {
      const symbol = /^[A-Za-z0-9]{1,12}$/.test(asset.symbol) ? asset.symbol : 'asset'
      const change = Number(asset.change)
      return Number.isFinite(change) ? `${symbol} ${change.toFixed(2)}% change (browser feed, timestamp not verified)` : ''
    }).filter(Boolean).join('; ') || 'No market-change data available.'
    const message = [
      'Review this locally saved trading-bot policy as research only. Identify risk and missing evidence; do not place or authorize trades.',
      `Network: ${networks.includes(policy.network) ? policy.network : 'not selected'}.`,
      `Strategy: ${strategies.includes(policy.strategy) ? policy.strategy : 'Custom'}.`,
      `Watch symbols: ${safeTokens.length ? safeTokens.join(', ') : 'none supplied'}.`,
      `Maximum order USD: ${boundedNumber(policy.maxOrder, 1_000_000)}; daily budget USD: ${boundedNumber(policy.dailyBudget, 1_000_000)}; slippage bps: ${boundedNumber(policy.slippage, 10_000)}; stop-loss percent: ${boundedNumber(policy.stopLoss, 1_000)}; take-profit percent: ${boundedNumber(policy.takeProfit, 1_000)}.`,
      `Unverified browser market-change hints: ${marketHints}. No timestamped prices, liquidity, balances or standing orders are supplied.`,
      'Explain assumptions, drawdown and execution risks, and what the user should verify before considering a trade. Never claim this policy is executing automatically.',
    ].join(' ')
    const question = botQuestion.trim()
    const researchMessage = question
      ? `Network: ${networks.includes(policy.network) ? policy.network : 'not selected'}. Maximum order USD: ${boundedNumber(policy.maxOrder, 1_000_000)}. Daily budget USD: ${boundedNumber(policy.dailyBudget, 1_000_000)}. Slippage bps: ${boundedNumber(policy.slippage, 10_000)}.\nUser question: ${question}`
      : message
    try {
      const result = await requestPdaoInsight(researchMessage, 'bot_policy_review', botLanguage, researchTopic?.trim())
      setBotAiAnswer(result.answer); setBotSources(result.sources)
      botHistory.current = prepareAskHistory([...botHistory.current, { role: 'user', content: question || message }, { role: 'assistant', content: result.answer }])
    }
    catch (reason) { setBotAiError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.') }
    finally { setBotAiBusy(false) }
  }

  const talkToBot = async (question: string, signal: AbortSignal) => {
    // Pass the same bounded numeric policy facts used by the typed policy review.
    const configuredLimit = (value: string) => {
      const amount = Number(value)
      return value.trim() && Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000 ? String(amount) : 'unset'
    }
    const policySummary = `Configured maximum order USD: ${configuredLimit(policy.maxOrder)}. Daily budget USD: ${configuredLimit(policy.dailyBudget)}.`
    const message = `${policySummary}\nUser question: ${question}`
    if (message.length > 1200) throw new Error('That question is too long. Ask it in two parts.')
    const result = await fetchPdaoReply(buildAskBody(message, botHistory.current, [], botLanguage, researchTopic?.trim(), {
      context: 'bot_policy_review', interaction: 'conversation',
    }), researchTopic !== null, signal)
    signal.throwIfAborted()
    botHistory.current = prepareAskHistory([...botHistory.current, { role: 'user', content: question }, { role: 'assistant', content: result.answer }])
    setBotAiAnswer(result.answer); setBotAiError(''); setBotSources(result.sources)
    return result.answer
  }

  return <section className="bots-workspace">
    <div className="bots-intro card-surface">
      <div className="bots-intro-icon" aria-hidden="true"><Bot size={22} /></div>
      <div className="bots-landing-summary">
        <h2>Trading status</h2>
        <div aria-live="polite">
          {trading.execution === 'local-configuration-only' && <p>Trading execution: local configuration only</p>}
          <p>Remote positions: {countLabel(trading.positions)} · Remote fills: {countLabel(trading.fills)}</p>
        </div>
      </div>
      <div className="bots-live-state">{trading.network?.label ?? 'Unknown policy network'}</div>
    </div>
    <div className="bots-tabs" role="tablist" aria-label="Bot workspace">{(['Policy', 'Vault', 'Team Bots', 'DApp Browser'] as BotTab[]).map(item => <button role="tab" aria-selected={tab === item} className={tab === item ? 'active' : ''} key={item} onClick={() => { setTab(item); setError('') }}>{item}</button>)}</div>
    {tab === 'Policy' && <div className="bot-policy-layout">
      <section className="bot-panel card-surface"><div className="bot-panel-heading"><div><span className="small-label">STRATEGY & SPENDING POLICY</span><h3>Set your bot’s playbook.</h3></div><span className="manual-badge"><ShieldCheck size={13} /> Manual approval</span></div>
        <div className="bot-form-grid"><label>Bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} /></label><label>Network<select value={policy.network} onChange={event => updatePolicy('network', event.target.value)}><option>Solana Mainnet</option><option>Base</option><option>Ethereum</option></select></label><label>Strategy<select value={policy.strategy} onChange={event => updatePolicy('strategy', event.target.value)}>{['Momentum', 'DCA', 'Launch scout', 'Copy-trade research', 'Custom'].map(option => <option key={option}>{option}</option>)}</select></label><label>Tokens to watch<input value={policy.tokens} onChange={event => updatePolicy('tokens', event.target.value)} placeholder="SOL, USDC" /></label><label>Maximum order (USD)<input inputMode="decimal" value={policy.maxOrder} onChange={event => updatePolicy('maxOrder', event.target.value)} /></label><label>Daily strategy budget (USD)<input inputMode="decimal" value={policy.dailyBudget} onChange={event => updatePolicy('dailyBudget', event.target.value)} /></label><label>Slippage (basis points)<input inputMode="numeric" value={policy.slippage} onChange={event => updatePolicy('slippage', event.target.value)} /></label><label>Stop-loss (%)<input inputMode="decimal" value={policy.stopLoss} onChange={event => updatePolicy('stopLoss', event.target.value)} /></label><label>Take-profit (%)<input inputMode="decimal" value={policy.takeProfit} onChange={event => updatePolicy('takeProfit', event.target.value)} /></label></div>
        <div className="bot-policy-actions"><span><LockKeyhole size={14} /> Saved locally · trades require your wallet approval</span><button className="button-primary" onClick={savePolicy}><ShieldCheck size={15} /> Save policy</button></div>
        <section className="bot-research" aria-label="Policy research">
          <label htmlFor="bot-research-question">Ask about this policy</label>
          <textarea id="bot-research-question" ref={botComposer} aria-label="Bot research question" dir="auto"
            value={botQuestion} onChange={event => setBotQuestion(event.target.value)} maxLength={960}
            rows={2} disabled={botAiBusy} placeholder="What does my daily limit mean?" />
          <div className="assistant-tools">
            <AssistantVoice role="bot" researchActive={researchTopic !== null} policy={voicePolicy(policy.maxOrder, policy.dailyBudget)}
              scopeKey={`${accountScope}-bot-policy`} language={botLanguage} onTurn={talkToBot}
              disabled={dictating || botAiBusy || (researchTopic !== null && researchTopic.trim().length < 2)} onActiveChange={setTalking} />
            <VoiceControls scopeKey={`${accountScope}-bots-policy`} label="Bot research by voice" language={botLanguage}
              onLanguageChange={setBotLanguage} disabled={botAiBusy || talking} playbackText={botAiAnswer} onActiveChange={setDictating}
              onTranscript={text => {
                try { setBotQuestion(appendDictation(botComposer.current?.value ?? botQuestion, text, 960)); setBotAiError(''); botComposer.current?.focus() }
                catch (reason) { setBotAiError(reason instanceof Error ? reason.message : 'Dictation did not fit in this draft.'); throw reason }
              }} />
            <ResearchControls topic={researchTopic} onChange={setResearchTopic} disabled={botAiBusy || talking} />
          </div>
          <button className="button-primary" onClick={() => void reviewPolicyWithAI()}
            disabled={botAiBusy || talking || (researchTopic !== null && researchTopic.trim().length < 2)}>
            <Sparkles size={15} /> {botAiBusy ? 'Reviewing…' : botQuestion.trim() ? 'Send question' : 'Review policy'}
          </button>
          {botAiError && <p className="form-error" role="alert">{botAiError}</p>}
          {botAiAnswer && <div className="bot-ai-answer" aria-live="polite"><b>Policy review</b><p dir="auto">{botAiAnswer}</p><SourceLinks sources={botSources} /></div>}
          <AssistantPlans />
        </section>
      </section>
      <aside className="bot-side-stack"><section className="bot-panel card-surface descope-security"><div className="descope-heading"><span className="descope-wordmark"><i aria-hidden="true"><b /><b /><b /></i>descope</span><span className="descope-state"><i /> {window.PDAO_CONFIG.descope.enabled ? 'ENABLED' : 'NOT CONNECTED'}</span></div><h3>Agent identity & access</h3><p>Descope is the identity and authorization layer for agents. Human wallet sign-in stays with Auth0; wallet signing keys remain on-device.</p><div className="descope-scopes"><span>Descope Resource</span><span>Per-route JWT scopes</span><span>Wallet-signed PrivatePAY</span></div><div className="descope-note"><ShieldCheck size={15} /><span><b>{window.PDAO_CONFIG.descope.enabled ? 'Runtime configured' : 'Agent authorization is not active'}</b><small>{window.PDAO_CONFIG.descope.enabled ? 'Agent tokens must still be audience and scope checked by the API.' : 'The Virginia gateway resource and agent.identity.read scope exist, but no client policy or verified scoped token is configured. Agents cannot authenticate through this wallet yet.'}</small></span></div><a className="descope-doc-link" href="https://docs.descope.com/resources" target="_blank" rel="noreferrer">Descope resource server guide <ExternalLink size={13} /></a></section><section className="bot-panel card-surface autopilot-panel"><div className="bot-panel-heading"><div><span className="small-label">PRIVATEPAY AUTOPILOT</span><h3>Delegated payment status</h3></div><button className="refresh-inline" onClick={() => void refreshAutopilot()}><RefreshCw size={13} /> Refresh</button></div><div className="autopilot-status" aria-live="polite"><span className={`network-health-dot ${autopilot.state === 'ready' && autopilot.value.enabled ? 'healthy' : ''}`} /><div><b>{autopilot.state === 'loading' ? 'Checking delegation status…' : autopilot.state === 'unavailable' ? botStatusFailureLabel(autopilot) : autopilot.value.enabled ? 'Delegation enabled' : 'Delegation disabled'}</b><small>{autopilot.state === 'ready' ? `${autopilot.value.configured ? 'Activation configured' : 'Activation not configured'} · ${autopilot.value.storage === 'mongodb' ? 'MongoDB configured' : 'Storage unavailable'}` : 'Read-only Agent Exchange status'}</small></div></div>{autopilot.state === 'ready' && autopilot.value.blockers.map(blocker => <p key={blocker}>{blocker}</p>)}<p>Configuration status only. Payment execution is unverified.</p><p>PrivatePAY Autopilot uses delegated agent sessions and explicit service, network, asset and recipient allowlists. It does not expose reusable payment credentials.</p><button className="button-secondary" onClick={() => onNavigate('payments')}>Open PrivatePAY <ArrowRight size={14} /></button></section>
        <section className="bot-panel card-surface">
          <div className="bot-panel-heading"><div><span className="small-label">AGENT EXCHANGE</span><h3>Research capabilities</h3></div></div>
          <p role="status">{routeSummary}</p>
          {relatedServices.length > 0 && <div className="bot-service-list">{relatedServices.map(service => <div key={service.id}><span><Bot size={15} /></span><div><b>{routeTitle(service)}</b><small>{service.status}</small></div><button aria-label="Explore this service" onClick={() => onNavigate('exchange')}><ArrowUpRight size={15} /></button></div>)}</div>}
          <button className="text-action" onClick={() => onNavigate('exchange')}>View service catalog <ArrowRight size={14} /></button>
        </section>
        <AgentClientConnections />
      </aside>
    </div>}
    {tab === 'Vault' && <section className="bot-panel card-surface bot-vault-panel"><div className="bot-panel-heading"><div><span className="small-label">ENCRYPTED BOT VAULT</span><h3>Secrets remain on this device.</h3></div><span className="vault-seal"><LockKeyhole size={17} /> AES-GCM</span></div><p className="bot-vault-copy">Values are encrypted locally with a passphrase before they are stored in IndexedDB. Only labels and encrypted values persist; plaintext is held in memory only while you enter or reveal it.</p><div className="vault-add-grid"><label>Secret label<input value={secretLabel} onChange={event => setSecretLabel(event.target.value)} placeholder="COPY_SOURCE, API token…" /></label><label>Secret value<input type="password" autoComplete="off" value={secretValue} onChange={event => setSecretValue(event.target.value)} placeholder="Enter a secret" /></label><label>Vault passphrase<input type="password" autoComplete="new-password" value={vaultPassphrase} onChange={event => setVaultPassphrase(event.target.value)} placeholder="At least 12 characters" /></label><button className="button-primary" onClick={() => void addSecret()} disabled={busy || !secretLabel.trim() || !secretValue.trim() || vaultPassphrase.length < 12}>{busy ? 'Encrypting…' : <><Plus size={15} /> Encrypt & save</>}</button></div><div className="vault-unlock-row"><label>Passphrase to reveal a stored value<input type="password" autoComplete="current-password" value={unlockPassphrase} onChange={event => setUnlockPassphrase(event.target.value)} placeholder="Entered only when you choose Reveal" /></label><span>{secrets.length} encrypted {secrets.length === 1 ? 'item' : 'items'}</span></div>{error && <div className="form-error" role="alert">{error}</div>}<div className="secret-list">{secrets.length ? secrets.map(record => <article key={record.id}><span className="secret-lock"><LockKeyhole size={15} /></span><div><b>{record.label}</b><small>Encrypted on this device · {new Date(record.createdAt).toLocaleDateString()}</small>{revealed?.id === record.id && <code>{revealed.value}</code>}</div><button className="icon-button" aria-label={revealed?.id === record.id ? 'Hide secret' : 'Reveal secret'} onClick={() => revealed?.id === record.id ? setRevealed(null) : void revealSecret(record)}>{revealed?.id === record.id ? <EyeOff size={16} /> : <Eye size={16} />}</button><button className="icon-button danger-icon" aria-label="Delete secret" onClick={() => { void import('./lib/walletVault').then(({ removeBotSecret }) => removeBotSecret(record.id)).then(() => { setSecrets(items => items.filter(item => item.id !== record.id)); if (revealed?.id === record.id) setRevealed(null) }).catch(() => setError('Could not delete this encrypted secret.')) }}><Trash2 size={15} /></button></article>) : <div className="vault-empty"><LockKeyhole size={20} /><span>No bot secrets saved yet.</span></div>}</div><div className="primary-key-note"><ShieldCheck size={16} /><span>Your primary wallet recovery phrase is kept in the Wallet vault and is never shared with bots or Agent Exchange.</span></div></section>}
    {tab === 'Team Bots' && <section className="bot-panel card-surface team-panel"><div className="bot-panel-heading"><div><span className="small-label">TEAM BOT ROSTER</span><h3>One lead. Focused specialists.</h3></div><button className="button-secondary" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={15} /> Add team bot</button></div><div className="agent-route-discovery"><div><span className="small-label">CATALOG ROUTES</span><h4>{routeSummary}</h4><p>Link a catalog route to a local profile. Quotes, signing and receipts remain separate, user-approved steps.</p></div></div><label className="lead-bot-field">Lead bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} onBlur={savePolicy} /></label><div className="team-bot-grid">{team.map(bot => { const assignedRoute = agentRoutes.find(service => service.id === bot.routeId); return <article className="team-bot-card" key={bot.id}><div className="team-bot-top"><span className="team-bot-icon"><Bot size={18} /></span><button className={`bot-toggle ${bot.enabled ? 'on' : ''}`} aria-label={`${bot.enabled ? 'Pause' : 'Enable'} ${bot.name}`} aria-pressed={bot.enabled} onClick={() => toggleTeamBot(bot)}><i /></button></div><label>Bot name<input value={bot.name} onChange={event => updateTeamBot(bot.id, { name: event.target.value })} /></label><div className="team-bot-fields"><label>Role<input value={bot.role} onChange={event => updateTeamBot(bot.id, { role: event.target.value })} /></label><label>Strategy<input value={bot.strategy} onChange={event => updateTeamBot(bot.id, { strategy: event.target.value })} /></label><label>Scope<input value={bot.scope} onChange={event => updateTeamBot(bot.id, { scope: event.target.value })} /></label></div><label className="team-route-field">Agent Exchange route<select value={bot.routeId ?? ''} onChange={event => updateTeamBot(bot.id, { routeId: event.target.value || undefined, enabled: event.target.value ? bot.enabled : false })}><option value="">Choose a catalog route</option>{bot.routeId && !assignedRoute && <option value={bot.routeId} disabled>{bot.routeId} · unavailable</option>}{agentRoutes.map(route => <option value={route.id} key={route.id}>{routeTitle(route)} · {route.status}</option>)}</select></label><div className="team-route-status"><span><i className={assignedRoute ? 'enabled-dot' : ''} />{assignedRoute ? `Catalog status · ${assignedRoute.status}` : bot.routeId ? 'Saved route unavailable for this policy' : 'No provider route assigned'}</span>{assignedRoute && <button onClick={() => onNavigate('exchange')}>Review route <ArrowUpRight size={13} /></button>}</div><footer><span><i className={bot.enabled ? 'enabled-dot' : ''} />{bot.enabled ? 'Local preference enabled' : 'Local preference paused'}</span><button onClick={() => saveTeam(team.filter(item => item.id !== bot.id))}><Trash2 size={14} /> Remove</button></footer></article>})}<button className="team-add-card" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={20} /><b>Add a specialist</b><span>Configure its role and assign a catalog route</span></button></div><div className="primary-key-note"><ShieldCheck size={16} /><span>Routes are catalog references only. A profile never receives wallet keys, signs, settles, or launches an autonomous trade without a separate provider quote and your explicit wallet approval.</span></div></section>}
    {tab === 'DApp Browser' && <section className="bot-panel card-surface dapp-panel"><div className="bot-panel-heading"><div><span className="small-label">SOLANA TRADING DESTINATIONS</span><h3>Choose your trading venue.</h3><p>Open an external app in a new tab. Connect your wallet there only if you decide to.</p></div><span className="dapp-globe"><ExternalLink size={19} /></span></div><div className="dapp-grid">{tradingApps.map(app => <a className="dapp-card" href={app.url} target="_blank" rel="noopener noreferrer" key={app.name}><span className={`dapp-mark ${app.color}`}>{app.mark}</span><span className="dapp-card-copy"><b>{app.name}</b><small>{app.detail}</small></span><ExternalLink size={15} /></a>)}</div><div className="dapp-footnote"><ShieldCheck size={15} /><span>External destinations open outside this wallet. PrivateDAO does not send your recovery phrase or submit trades to these sites.</span></div></section>}
  </section>
}

function Ask({ accountScope, services, compact, open }: { accountScope: string; services: Service[]; compact: boolean; open: boolean }) {
  const [question, setQuestion] = useState('')
  const [voiceLanguage, setVoiceLanguage] = useState(DEFAULT_VOICE_LANGUAGE)
  const [researchTopic, setResearchTopic] = useState<string | null>(null)
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string; sources?: ResearchSource[] }[]>([])
  const [talking, setTalking] = useState(false)
  const [dictating, setDictating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (open) composer.current?.focus() }, [open])
  const suggestions = ['Explain PrivatePAY x402', 'How do I keep my wallet secure?', 'What can Agent Exchange do?']
  const sendTurn = async (message: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (!message.trim() || message.length > 1200) throw new Error('Ask a question of up to 1,200 characters.')
    const pendingMessage = { role: 'user' as const, content: message }
    setBusy(true); setError('')
    setMessages(current => [...current, pendingMessage])
    try {
      const { answer, sources } = await fetchPdaoReply(
        buildAskBody(message, messages, services, voiceLanguage, researchTopic?.trim(), signal ? { interaction: 'conversation' } : undefined),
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
  return <section className="ask-page card-surface" aria-label="PDAO conversation">
    {!compact && messages.length === 0 && <div className="ask-heading">
      <div className="ask-avatar"><Mark size={42} /></div>
      <h2>Ask PDAO</h2>
    </div>}
    {messages.length > 0 && <div className="ask-thread" role="log" aria-label="Conversation" aria-live="polite">
      {messages.map((item, index) => <article className={`ask-message ${item.role}`} key={index}>
        <span>{item.role === 'assistant' ? 'PDAO' : 'YOU'}</span><p dir="auto">{item.content}</p>
        <SourceLinks sources={item.sources} />
      </article>)}
      {busy && <div className="ask-thinking"><i /> Reading your question…</div>}
    </div>}
    {!compact && !messages.length && <div className="prompt-grid">
      {suggestions.map(prompt => <button key={prompt} onClick={() => { setQuestion(prompt); composer.current?.focus() }}>
        {prompt}<ArrowUpRight size={15} />
      </button>)}
    </div>}
    <form className="ask-compose" onSubmit={event => void ask(event)}>
      <textarea ref={composer} aria-label="Your question" dir="auto" value={question} onChange={event => setQuestion(event.target.value)}
        placeholder="Ask a question…" rows={compact ? 2 : 3} maxLength={1200} disabled={busy} />
      <div><span><ShieldCheck size={14} /> Keep wallet secrets out of your message.</span>
        <button className="button-primary" type="submit" disabled={!question.trim() || busy || talking || (researchTopic !== null && researchTopic.trim().length < 2)}>
          {busy ? 'Thinking…' : 'Send question'} <ArrowUpRight size={15} />
        </button>
      </div>
      {error && <p className="ask-error" role="alert">{error}</p>}
    </form>
    {(!compact || open) && <AssistantVoice role="ask" researchActive={researchTopic !== null}
      scopeKey={`${accountScope}-${compact ? 'popover' : 'ask'}`} language={voiceLanguage}
      disabled={dictating || (!talking && busy) || (researchTopic !== null && researchTopic.trim().length < 2)} onActiveChange={setTalking} onTurn={sendTurn} />}
    <ResearchControls topic={researchTopic} onChange={setResearchTopic} disabled={busy || talking} />
    {!compact && <AssistantPlans />}
    {(!compact || open) && <VoiceControls scopeKey={`${accountScope}-ask-${messages.length}`} label="Ask by voice"
      language={voiceLanguage} onLanguageChange={setVoiceLanguage} disabled={busy || talking} onActiveChange={setDictating}
      playbackText={messages.filter(item => item.role === 'assistant').at(-1)?.content}
      onTranscript={text => {
        try { setQuestion(appendDictation(composer.current?.value ?? question, text, 1200)); setError(''); composer.current?.focus() }
        catch (reason) { setError(reason instanceof Error ? reason.message : 'Dictation did not fit in this draft.'); throw reason }
      }} />}
  </section>
}

export default App
