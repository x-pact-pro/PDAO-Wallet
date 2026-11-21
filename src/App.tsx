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
  Bot, ChevronDown, CircleHelp, Command, Compass, CreditCard, ExternalLink,
  Eye, EyeOff, FileJson, Fingerprint, KeyRound, LayoutDashboard, LockKeyhole, Mail, Menu,
  MessageCircle, PanelLeftClose, Plus, Radar, RefreshCw, RotateCcw, Search, ShieldCheck,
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
import { buildAskBody } from './aiHistory'
import { sectionFromHash, type Section } from './lib/sections'
import { CardEarlyAccess, CARD_API_AUDIENCE } from './CardEarlyAccess'
import Payments from './Payments'
import './App.css'
import './AppRefinements.css'
import './Ask.css'
import './WalletPresentation.css'

const PersonaReact = lazy(() => import('persona-react'))

type Market = { id: string; symbol: string; name: string; image: string; price: number; change: number; volume: number; observedAt?: number; sparkline?: number[] }
type NetworkStatus = { network: string; label?: string; status: string; latency_ms?: number; provider?: string; cluster?: string; block_number?: string }
type Service = { id?: string; name?: string; title?: string; description?: string; summary?: string; category?: string; price?: number | string; currency?: string; pricing?: unknown; public_url?: string; input?: string; input_schema?: Record<string, unknown>; input_requirements?: Record<string, unknown>; free?: boolean; status?: string; execution?: string }
type AgentJob = { id?: string; job_id?: string; status?: string; state?: string; receipt_id?: string; payment_intent?: unknown; result?: unknown; error?: string; [key: string]: unknown }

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
  overview: { eyebrow: 'YOUR FINANCIAL WORLD', title: 'A little more clarity.', subtitle: 'Your assets, in one considered space.' },
  markets: { eyebrow: 'MARKET INTELLIGENCE', title: 'The market, in focus.', subtitle: 'Live prices and movement, with the signal in view.' },
  trade: { eyebrow: 'EXECUTION DESK', title: 'Trade with intention.', subtitle: 'Review live quotes before you approve a transaction.' },
  alpha: { eyebrow: 'DISCOVERY', title: 'Find the signal.', subtitle: 'Explore momentum, liquidity and emerging on-chain activity.' },
  exchange: { eyebrow: 'PDAO AGENT EXCHANGE', title: 'Intelligence at your service.', subtitle: 'Discover live capabilities and their published prices.' },
  bots: { eyebrow: 'TRADING WORKSPACE', title: 'Your strategy, clearly set.', subtitle: 'Shape a policy, protect your secrets locally, and choose where to trade.' },
  wallet: { eyebrow: 'SELF CUSTODY', title: 'Your keys. Your world.', subtitle: 'Manage the wallets you control, with care.' },
  payments: { eyebrow: 'PRIVATEPAY', title: 'Payments, thoughtfully private.', subtitle: 'Prepare a payment from an exact provider quote.' },
  cards: { eyebrow: 'EARLY ACCESS', title: 'The PrivateDAO card', subtitle: 'Explore the concept and register your interest.' },
  identity: { eyebrow: 'IDENTITY & TRUST', title: 'Your identity, on your terms.', subtitle: 'Choose a verification or sign-in method when a service needs it.' },
  ask: { eyebrow: 'PDAO INTELLIGENCE', title: 'What would you like to know?', subtitle: 'Ask about markets, your wallet or the PDAO ecosystem.' },
}

function money(value: number, digits = 2) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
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
    let unsubscribe: (() => void) | undefined
    let previousWallets: readonly StandardWallet[] = []
    const refresh = (wallets: readonly StandardWallet[]) => {
      for (const wallet of previousWallets) {
        if (!wallets.includes(wallet)) walletSessions.current?.remove(wallet)
      }
      previousWallets = wallets
      setStandardWallets(wallets)
    }
    const initialize = async () => {
      if (Capacitor.getPlatform() === 'android') {
        // Embed the packaged PNG so a pairing client can display it without reaching the app host.
        const [mwa, icon] = await Promise.all([
          import('@solana-mobile/wallet-standard-mobile'),
          fetch(`${import.meta.env.BASE_URL}icons/pdao-128.png`)
            .then(async response => {
              if (!response.ok) return undefined
              const bytes = new Uint8Array(await response.arrayBuffer())
              return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`
            })
            .catch(() => undefined),
        ])
        if (!active) return
        const { createDefaultAuthorizationCache, createDefaultChainSelector, createDefaultWalletNotFoundHandler, registerMwa } = mwa
        registerMwa({
          appIdentity: {
            name: 'PrivateDAO Wallet',
            uri: 'https://github.com/x-pact-pro/PDAO-Wallet',
            icon,
          },
          authorizationCache: createDefaultAuthorizationCache(),
          chains: ['solana:mainnet', 'solana:devnet'],
          chainSelector: createDefaultChainSelector(),
          onWalletNotFound: createDefaultWalletNotFoundHandler(),
        })
      }
      if (!active) return
      refresh(discoverSolanaWallets())
      unsubscribe = onSolanaWalletsChanged(refresh)
    }
    void initialize().catch(() => {
      if (active) {
        refresh(discoverSolanaWallets())
        unsubscribe = onSolanaWalletsChanged(refresh)
      }
    })
    return () => { active = false; unsubscribe?.() }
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
    pendingWallets.current.add(provider)
    try {
      const wallet = await connect()
      if (walletSessions.current !== sessions) return
      if (wallet.chain === 'solana' && !discoverSolanaWallets().includes(wallet.wallet)) {
        setToast(`${name} is no longer available. Rescan and reconnect.`)
        return
      }
      sessions.add(wallet)
      setToast(wallet.chain === 'solana' ? `${name} connected. Signing stays inside its wallet approval.` : `${name} connected.`)
    } catch (reason) {
      if (walletSessions.current === sessions) setToast(reason instanceof Error ? reason.message : `Could not connect ${name}.`)
    } finally {
      pendingWallets.current.delete(provider)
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
    setToast(`${wallets.length} Solana wallet provider${wallets.length === 1 ? '' : 's'} found. Choose Connect to approve one.`)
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
  const startHumanSignIn = (connection?: string, cardAccess = false) => {
    if (authRequestInFlight.current || authLoading || (isAuthenticated && !cardAccess)) return
    if (authEnvironmentMismatch) { setToast('Secure sign-in is not configured for this release environment.'); return }
    if (!authEnabled) { setToast('Sign-in is unavailable in this release. You can continue with a wallet directly.'); return }
    authRequestInFlight.current = true
    sessionStorage.setItem('pdao-entered', '1')
    void loginWithRedirect({
      authorizationParams: {
        ...(connection ? { connection } : {}),
        ...(cardAccess ? { audience: CARD_API_AUDIENCE } : {}),
        ...(extensionRuntime ? { redirect_uri: chromeAuthRedirectUri() } : {}),
      },
      appState: { returnTo: window.location.pathname + window.location.hash },
      ...(nativeAuth ? { openUrl: openNativeAuthUrl } : {}),
      ...(extensionRuntime ? { openUrl: async (url: string) => { await handleRedirectCallback(await openChromeAuthUrl(url)) } } : {}),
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
      if (walletSessions.current === sessions) setToast(error instanceof Error ? error.message : 'Embedded wallet connection could not be completed.')
    } finally {
      embeddedPending.current = false
      if (walletSessions.current === sessions) setEmbeddedWalletBusy(false)
    }
  }
  const canFloatAsk = ['overview', 'markets', 'alpha', 'cards'].includes(section)

  if (welcome) return <Welcome onEnter={() => enter()} onGoogle={() => startHumanSignIn('google-oauth2')} onEmail={() => startHumanSignIn('email')} onCreateWallet={() => enter('wallet')} onRestoreWallet={() => enter('wallet')} onConnectWeb3={() => enter('wallet')} />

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
      <div className="sidebar-bottom"><div className="privacy-card"><span className="privacy-emblem"><Fingerprint size={25} /></span><div><b>Private by design</b><p>Your assets. Your decisions.</p></div><ArrowUpRight size={16} /></div><a className="help-link" href="https://github.com/x-pact-pro/PDAO-Wallet/issues" target="_blank" rel="noreferrer"><CircleHelp size={16} /> Help & support <ExternalLink size={13} /></a></div>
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
      <MarketTicker prices={prices} state={priceState} refresh={refreshPrices} />
      <div className="content-wrap">
        <div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-dot" />{currentMeta.eyebrow}</div><h1>{currentMeta.title}</h1><p>{currentMeta.subtitle}</p></div><div className="heading-utilities"><span className="secure-caption"><ShieldCheck size={15} /> Self-custody first</span><button className="icon-button quiet-button" aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} onClick={toggleSidebar}><PanelLeftClose className={sidebarCollapsed ? 'sidebar-icon-collapsed' : ''} size={18} /></button></div></div>
        {section === 'overview' && <Overview prices={prices} priceState={priceState} connectedWallets={connectedWallets} onNavigate={changeSection} refresh={refreshPrices} />}
        {section === 'markets' && <Markets prices={prices} state={priceState} refresh={refreshPrices} />}
        {section === 'trade' && <Trade prices={prices} priceState={priceState} amount={amount} setAmount={setAmount} connectedWallets={connectedWallets} onNavigate={changeSection} />}
        {section === 'alpha' && <Alpha prices={prices} state={priceState} onNavigate={changeSection} />}
        {section === 'exchange' && <Exchange services={filteredServices} state={serviceState} query={query} setQuery={setQuery} category={category} setCategory={setCategory} refresh={refreshServices} />}
        {section === 'wallet' && <Wallets onToast={setToast} standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets} onConnectSolana={connectStandard} onConnectEvm={connectEvm} onConnectEmbedded={() => void startEmbeddedWallet()} onDisconnectExternal={disconnectExternal} onRescanWallets={rescanWalletProviders} />}
        {section === 'bots' && <BotsWorkspace prices={prices} catalog={botCatalog} onToast={setToast} onNavigate={changeSection} />}
        {section === 'payments' && <Payments amount={amount} setAmount={setAmount} onToast={setToast} onNavigate={changeSection} connectedWallets={connectedWallets} />}
        {section === 'cards' && <CardEarlyAccess key={user?.sub ?? 'guest'} signIn={() => startHumanSignIn(undefined, true)} authEnabled={authEnabled} />}
        {section === 'identity' && <Identity dockConfigured={authEnabled && Boolean(authConfig.dockConnection)} onDockLogin={() => {
          if (authEnvironmentMismatch) { setToast('Dock sign-in is unavailable until production identity is configured.'); return }
          if (authEnabled && authConfig.dockConnection) startHumanSignIn(authConfig.dockConnection)
        }} />}
        <div hidden={section !== 'ask' && !(canFloatAsk && askOpen)}
          className={section === 'ask' ? 'ask-full' : 'ask-popover'}
          id="pdao-assistant" aria-label="Ask PDAO">
          {section !== 'ask' && <div className="ask-popover-bar">
            <button onClick={() => changeSection('ask')}>Open full chat <ArrowUpRight size={15}/></button>
            <button aria-label="Close Ask PDAO" onClick={() => { setAskOpen(false); askTrigger.current?.focus() }}><X size={16}/></button>
          </div>}
          <Ask key={user?.sub ?? 'guest'} services={services} compact={section !== 'ask'} open={askOpen && canFloatAsk} />
        </div>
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
  const options = [
    { label: 'Continue with Google', detail: 'Human sign-in', icon: null, onClick: onGoogle },
    { label: 'Continue with email', detail: 'Human sign-in', icon: Mail, onClick: onEmail },
    { label: 'Create a wallet', detail: 'Keys stay on this device', icon: KeyRound, onClick: onCreateWallet },
    { label: 'Restore a wallet', detail: 'Import or export locally', icon: RotateCcw, onClick: onRestoreWallet },
    { label: 'Connect a Web3 wallet', detail: 'Choose Phantom, Solflare, MetaMask and more', icon: Wallet, onClick: onConnectWeb3, wide: true },
  ]
  return <main className="welcome-screen">
    <header className="welcome-top"><div className="welcome-brand"><BrandLockup size={42} detail="WALLET" /></div><div className="welcome-status"><i /> PRIVATE BY DESIGN</div></header>
    <section className="welcome-content">
      <div className="welcome-copy">
        <h1>A quieter way<br />to hold value.</h1>
        <p>Your assets and decisions, gathered in a private space made for clarity. Choose one way to begin; wallet approval is never requested automatically.</p>
        <div className="welcome-choice-panel">
          <div className="welcome-choice-grid">
            {options.map(({ label, detail, icon: Icon, onClick, wide }) => <button key={label} className={wide ? 'choice-wide' : undefined} onClick={onClick}>
              <span className="choice-icon" aria-hidden="true">{Icon ? <Icon size={17} strokeWidth={1.8} /> : 'G'}</span>
              <span><b>{label}</b><small>{detail}</small></span><ArrowRight size={15} />
            </button>)}
          </div>
        </div>
        <button className="welcome-cta welcome-quiet-entry" onClick={onEnter}>Explore privately without sign-in <ArrowRight size={18} /></button>
      </div>
      <div className="welcome-art" aria-hidden="true"><div className="welcome-seal"><Mark size={176} /></div></div>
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
  const balanceMessage = !addressKey ? 'Connect a wallet to view live holdings' : balanceState === 'loading' ? 'Reading confirmed network balances…' : balanceState === 'unavailable' ? 'Network balance is unavailable. No zero balance is assumed.' : !hasKnownValue && missingPrice && balanceState !== 'partial' ? `Balances confirmed · live prices unavailable · checked ${observed || 'just now'}` : incomplete ? 'Partial value · some balances or prices are unavailable' : `${assets.length} network${assets.length === 1 ? '' : 's'} · checked ${observed || 'just now'}`
  return <div className="overview-grid"><section className="balance-card"><div className="balance-top"><div><span className="small-label">{hasKnownValue && incomplete ? 'KNOWN PORTFOLIO VALUE' : 'TOTAL PORTFOLIO VALUE'}</span><div className="balance-total"><span className="currency-sign">$</span><span>{hasKnownValue ? `${incomplete ? '≈ ' : ''}${displayedValue}` : '—'}</span></div><div className="balance-note"><span className={`neutral-dot ${balanceState === 'live' ? 'balance-live-dot' : ''}`} />{balanceMessage}</div></div><button className="balance-more" onClick={() => { void refreshBalances(); refresh() }} aria-label="Refresh portfolio balances and market prices"><RefreshCw size={17} /></button></div><div className="balance-ambient" aria-hidden="true" /><div className="balance-bottom"><span><i className="chart-dot" /> Live network balances · market value is an estimate</span><span className="period-chip">USD <ChevronDown size={12} /></span></div></section><section className="quick-actions card-surface"><div className="section-card-heading"><div><span className="small-label">YOUR WALLET</span><h2>Make room for possibility.</h2></div><span className="heading-icon"><Wallet size={17} /></span></div><p className="muted-paragraph">Create a self-custody wallet or connect one you already own. Your recovery phrase remains on this device.</p><div className="wallet-cta-row"><button className="button-primary" onClick={() => onNavigate('wallet')}><Plus size={16} /> Create wallet</button><button className="button-secondary" onClick={() => onNavigate('wallet')}>Connect wallet <ArrowUpRight size={15} /></button></div><div className="action-separator" /><div className="short-actions"><button onClick={() => onNavigate('trade')}><span><ArrowLeftRight size={17} /></span><b>Trade</b><small>Review a live quote</small></button><button onClick={() => onNavigate('payments')}><span><ArrowUpRight size={17} /></span><b>Pay privately</b><small>Use a provider quote</small></button><button onClick={() => onNavigate('markets')}><span><Activity size={17} /></span><b>Explore markets</b><small>Live market data</small></button></div></section>{addressKey && <section className="portfolio-holdings card-surface"><div className="section-card-heading"><div><span className="small-label">YOUR ASSETS</span><h2>Balances by network</h2></div><span className="holdings-observed"><i className={`status-light ${balanceState === 'live' ? 'live' : ''}`} />{balanceState === 'loading' ? 'Updating' : observed ? `Checked ${observed}` : 'Not available'}</span></div>{assets.map(asset => <article className="holding-row" key={asset.symbol}><span className={`holding-token ${asset.symbol === 'SOL' ? 'solana-token' : 'ethereum-token'}`}>{asset.symbol === 'SOL' ? 'S' : 'Ξ'}</span><span className="holding-name"><b>{asset.symbol === 'SOL' ? 'Solana' : 'Ethereum'}</b><small>{asset.network} · {asset.entries.reduce((count, item) => count + item.addresses, 0)} address{asset.entries.reduce((count, item) => count + item.addresses, 0) === 1 ? '' : 'es'}</small></span><span className="holding-amount"><b>{asset.amount === null ? '—' : `${asset.amount} ${asset.symbol}`}</b><small>{asset.usd === null ? 'Live price unavailable' : money(asset.usd, 2)}</small></span><span className={`holding-state ${asset.entries.some(item => item.error) ? 'is-partial' : ''}`}>{asset.entries.every(item => item.amount !== null) ? 'Confirmed' : 'Partial'}</span></article>)}{visibleTokens.map(token => <article className="holding-row" key={`spl:${token.mint}`}><span className="holding-token spl-token">◈</span><span className="holding-name"><b>{token.mint.slice(0, 5)}…{token.mint.slice(-5)}</b><small>Solana token · {token.owners} wallet{token.owners === 1 ? '' : 's'} · {token.accounts} account{token.accounts === 1 ? '' : 's'}</small></span><span className="holding-amount"><b>{token.amount}</b><small>Mint verified on-chain · price unavailable</small></span><span className="holding-state">Confirmed</span></article>)}{tokenReadState === 'loading' && <div className="holdings-message">Reading SPL and Token-2022 balances…</div>}{tokenReadState === 'unavailable' && <div className="holdings-message">Token balances could not be read from this Solana RPC. No token value is assumed.</div>}{tokenReadState === 'partial' && <div className="holdings-message">Some connected Solana addresses could not be read. Token balances may be incomplete.</div>}{!assets.length && !visibleTokens.length && <div className="holdings-message">{balanceState === 'loading' ? 'Loading wallet balances…' : 'Balances could not be loaded from the selected networks.'}</div>}<div className="holdings-foot">Read-only public balance requests to Solana and Ethereum mainnet RPCs. No signing or wallet secrets are involved.</div></section>}<section className="market-card card-surface"><div className="section-card-heading"><div><span className="small-label">MARKET WATCH</span><h2>Today’s movement</h2></div><button className="text-action" onClick={() => onNavigate('markets')}>All markets <ArrowRight size={14} /></button></div>{priceState === 'live' ? <div className="mini-market-list">{prices.slice(0, 4).map(coin => <div className="mini-market-row" key={coin.id}><img src={coin.image} alt="" /><span className="coin-name"><b>{coin.name}</b><small>{coin.symbol}</small></span><div className="mini-spark"><Sparkline data={coin.sparkline?.slice(-24)} positive={coin.change >= 0} /></div><span className="coin-quote"><b>{formatUsdPrice(coin.price)}</b><small className={coin.change >= 0 ? 'positive' : 'negative'}>{coin.change >= 0 ? '+' : ''}{coin.change.toFixed(2)}%</small></span></div>)}</div> : <div className="empty-feed"><Activity size={20} /><span>{priceState === 'loading' ? 'Gathering market data…' : 'Market data is temporarily unavailable.'}</span><button onClick={refresh}>Try again</button></div>}</section><section className="insight-card"><div className="insight-orb"><Sparkles size={21} /></div><div><span className="small-label">A MOMENT OF CLARITY</span><h2>See the whole picture.</h2><p>Market movement and wallet intelligence, together when you’re ready.</p></div><button aria-label="Explore alpha" onClick={() => onNavigate('alpha')}><ArrowUpRight size={19} /></button></section><section className="service-preview card-surface"><div className="section-card-heading"><div><span className="small-label">PDAO ECOSYSTEM</span><h2>Intelligence, on demand.</h2></div><span className="service-live"><i /> LIVE</span></div><div className="service-preview-content"><div className="service-orbit"><div className="orbit-ring ring-a" /><div className="orbit-ring ring-b" /><div className="orbit-center"><Mark size={34} /></div><Sparkles className="orbit-spark spark-a" size={15} /><ShieldCheck className="orbit-spark spark-b" size={16} /></div><div><p>Explore privacy-first verification, research and risk services from the PDAO Agent Exchange.</p><button className="button-secondary" onClick={() => onNavigate('exchange')}>Explore services <ArrowRight size={15} /></button></div></div></section></div>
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

async function requestPdaoInsight(message: string): Promise<string> {
  const response = await fetch(`${window.PDAO_CONFIG.walletApi.origin}/v1/ai/ask`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ message }),
  })
  const result = await response.json() as { answer?: string; error?: string }
  if (!response.ok || typeof result.answer !== 'string')
    throw new Error(result.error || 'PDAO Intelligence is temporarily unavailable. Please try again.')
  return result.answer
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
    try { setAiReview(await requestPdaoInsight(message)) }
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
    {order && inspection && <div className="swap-review"><div><span className="status-light live" /><b>Inspected order · simulation passed</b><small>Metis · wallet transaction hash {inspection.messageHash.slice(0, 16)}… · re-quote after 25 seconds</small></div><dl><dt>Input</dt><dd>{showUnits(order.inputAmount, swapAssets[from].decimals)} {from}</dd><dt>Expected output</dt><dd>{showUnits(order.quotedOutput, outputDecimals)} {outputAsset}</dd><dt>Minimum received</dt><dd>{showUnits(order.minimumOutput, outputDecimals)} {outputAsset}</dd><dt>Slippage</dt><dd>{order.slippageBps} bps</dd><dt>Programs</dt><dd>{inspection.programs.length} approved</dd><dt>Network fee ceiling</dt><dd>{showUnits(inspection.maxNetworkFee, 9)} SOL</dd><dt>Account rent ceiling</dt><dd>{showUnits(inspection.maxAccountRent, 9)} SOL</dd></dl><label className="swap-review-check"><input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} /> I reviewed the amount, inspected route and fee details.</label><div className="trade-ai-review"><button type="button" className="button-secondary" onClick={() => void reviewTradeWithAI()} disabled={aiReviewBusy}><Sparkles size={14} /> {aiReviewBusy ? 'Reviewing quote…' : 'Ask PDAO AI to review this quote'}</button>{aiReviewError && <p className="form-error" role="alert">{aiReviewError}</p>}{aiReview && <p className="trade-ai-answer" aria-live="polite">{aiReview}</p>}<small>Bedrock analysis of quote details only. It cannot place or sign a trade.</small></div></div>}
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

function Exchange({ services, state, query, setQuery, category, setCategory, refresh }: { services: Service[]; state: string; query: string; setQuery: (s: string) => void; category: string; setCategory: (s: string) => void; refresh: () => void }) {
  const categories = ['All services','Verification','Intelligence','Risk','Agent Services','Transactions','Financial Services']
  const agentOrigin = 'https://agents.privatedao.org'
  const [selected, setSelected] = useState<Service | null>(null)
  const [inputText, setInputText] = useState('{\n  "record": {}\n}')
  const [job, setJob] = useState<AgentJob | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const jobId = typeof job?.id === 'string' ? job.id : typeof job?.job_id === 'string' ? job.job_id : ''
  const paid = selected ? Number(selected.price ?? 0) > 0 && selected.free !== true : false

  const selectService = (service: Service) => {
    setSelected(service)
    setJob(null)
    setError('')
    const schema = service.input_schema as { properties?: Record<string, unknown> } | undefined
    const properties = schema?.properties ? Object.keys(schema.properties) : []
    const first = properties[0]
    setInputText(first === 'network' ? '{\n  "network": "solana-mainnet-beta"\n}' : first ? `{\n  "${first}": ""\n}` : '{\n  "record": {}\n}')
  }

  const createJob = async () => {
    if (!selected?.id) return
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

  return <div className="exchange-page"><section className="exchange-hero"><div className="exchange-hero-copy"><span className="exchange-status"><i className={state === 'live' ? 'is-live' : ''} />{state === 'live' ? 'CONNECTED TO AGENT EXCHANGE' : state === 'loading' ? 'CONNECTING TO AGENT EXCHANGE' : 'AGENT EXCHANGE UNAVAILABLE'}</span><h2>Real services.<br /><em>Inside your wallet.</em></h2><p>Explore live capabilities and published prices. Use your wallet to authorize any payment.</p><div className="exchange-capabilities"><span><ShieldCheck size={14} /> Read-only tools</span><i /> <span><LockKeyhole size={14} /> PrivatePAY x402</span><i /> <span><Activity size={14} /> Live catalog</span></div></div><div className="exchange-orbit"><div className="exchange-orbit-ring ring1" /><div className="exchange-orbit-ring ring2" /><div className="exchange-core"><Mark size={42} /></div><div className="orbit-token token-a"><ShieldCheck size={15} /></div><div className="orbit-token token-b"><Command size={15} /></div><div className="orbit-token token-c"><Activity size={15} /></div></div></section><div className="catalog-toolbar"><div className="catalog-count"><span className="eyebrow-dot" /><b>{state === 'live' ? services.length : '—'}</b> live services <button className="refresh-inline" onClick={refresh}><RefreshCw size={13} /> Refresh</button></div><div className="catalog-search"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Describe what you need or filter services" /></div><div className="category-scroll">{categories.map(tab => <button key={tab} className={tab === category ? 'chosen' : ''} onClick={() => setCategory(tab)}>{tab}</button>)}</div></div>{selected && <section className="service-detail card-surface"><div className="service-detail-head"><div><span className="small-label">SELECTED LIVE CAPABILITY</span><h2>{selected.title ?? selected.name ?? selected.id}</h2><p>{selected.summary ?? selected.description ?? 'A live capability from the PDAO Agent Exchange.'}</p></div><button className="icon-button" onClick={() => setSelected(null)} aria-label="Close service details"><X size={16} /></button></div><div className="service-detail-meta"><span><b>{selected.id}</b> · {selected.category ?? 'PDAO service'}</span><span>{paid ? `Published ${selected.price} ${selected.currency ?? 'USDC'}` : 'Free service'}</span><span>{selected.input ?? 'JSON input'}</span></div><div className="service-run-grid"><div><label className="service-json-label"><FileJson size={14} /> Service input JSON<textarea value={inputText} onChange={event => setInputText(event.target.value)} spellCheck={false} /></label><p className="service-schema-hint">Use the published input contract for this route. The wallet sends only this JSON and never sends recovery phrases or private keys.</p></div><div className="service-run-side"><div className="service-run-note"><ShieldCheck size={16} /><span><b>{paid ? 'Quote first' : 'Read-only execution'}</b><small>{paid ? 'Creates an exact unpaid job/quote. Payment and signing remain separate, explicit steps.' : 'Runs the selected free capability and tracks its provider status.'}</small></span></div><button className="button-primary" onClick={() => void createJob()} disabled={busy || !selected.id}>{busy ? 'Starting…' : paid ? 'Create exact quote' : 'Run free service'}<ArrowRight size={15} /></button>{error && <div className="form-error" role="alert">{error}</div>}{job && <div className="service-job-status"><span className="small-label">JOB STATUS</span><b>{String(job.status ?? job.state ?? 'created').replaceAll('_', ' ')}</b>{jobId && <code>{jobId}</code>}{job.receipt_id && <a href={`${agentOrigin}/api/receipts/${encodeURIComponent(job.receipt_id)}`} target="_blank" rel="noreferrer">Open receipt <ExternalLink size={12} /></a>}<details><summary>Provider response</summary><pre>{JSON.stringify(job, null, 2)}</pre></details></div>}</div></div></section>}{state === 'live' ? <div className="service-grid">{services.map((service, index) => <ServiceCard key={service.id ?? index} service={service} onSelect={selectService} />)}{!services.length && <div className="table-empty">No live services match this filter.</div>}</div> : <div className="service-empty card-surface"><Compass size={25} /><b>{state === 'loading' ? 'Loading live service catalog' : 'Could not reach the live catalog'}</b><p>Catalog details and prices are provided by Agent Exchange.</p><button className="button-secondary" onClick={refresh}><RefreshCw size={14} /> Try again</button></div>}</div>
}
function ServiceCard({ service, onSelect }: { service: Service; onSelect: (service: Service) => void }) {
  const title = service.title ?? service.name ?? service.id ?? 'PDAO service'
  const price = typeof service.price === 'number' ? `${service.price} ${service.currency ?? 'USDC'}` : typeof service.price === 'string' ? service.price : 'See provider quote'
  const href = typeof service.public_url === 'string' && /^https:\/\//i.test(service.public_url) ? service.public_url : undefined
  return <article className="service-card card-surface"><button className="service-card-main" onClick={() => onSelect(service)}><div className="service-card-top"><span className="service-icon"><Command size={20} /></span><span className="service-category">{service.category ?? 'PDAO SERVICE'}</span></div><code>{service.id ?? 'agent.service'}</code><h3>{title}</h3><p>{service.summary ?? service.description ?? 'A live capability from the PDAO Agent Exchange.'}</p></button><div className="service-card-footer"><span>Published price <b>{price}</b></span><div className="service-card-actions"><button className="service-card-link" onClick={() => onSelect(service)} aria-label={`Open ${title}`}><ArrowRight size={15} /></button>{href ? <a className="service-card-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={`View public ${title}`}><ArrowUpRight size={17} /></a> : <span className="service-card-link is-unavailable" aria-label="Service link unavailable"><ArrowUpRight size={17} /></span>}</div></div></article>
}

function Wallets({ onToast, standardWallets, evmProviders, connectedWallets, onConnectSolana, onConnectEvm, onConnectEmbedded, onDisconnectExternal, onRescanWallets }: { onToast: (s: string) => void; standardWallets: readonly StandardWallet[]; evmProviders: EvmProviderOption[]; connectedWallets: ConnectedExternalWallet[]; onConnectSolana: (wallet: StandardWallet) => void; onConnectEvm: (provider: EvmProviderOption) => void; onConnectEmbedded: () => void; onDisconnectExternal: (id: string) => void; onRescanWallets: () => void }) {
  const [records, setRecords] = useState<WalletRecord[]>([])
  const [flow, setFlow] = useState<'create' | 'import' | 'unlock' | null>(null)
  const [selected, setSelected] = useState<WalletRecord | null>(null)
  const [phrase, setPhrase] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [backupConfirmed, setBackupConfirmed] = useState(false)
  const [verifiedWalletId, setVerifiedWalletId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copyState, setCopyState] = useState('')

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
  const copyAddress = async (address: string, label: string) => {
    try { await navigator.clipboard.writeText(address); setCopyState(label); window.setTimeout(() => setCopyState(''), 1800) }
    catch { onToast('Clipboard access is unavailable in this context.') }
  }

  return <div className="wallets-layout"><section className="wallet-intro card-surface"><div className="wallet-emblem"><Mark size={50} /></div><span className="small-label">SELF CUSTODY, MADE CLEAR</span><h2>{records.length ? 'Your wallet is yours.' : 'Begin with your own keys.'}</h2><p>Create a new wallet on this device or restore one you already control. Your recovery phrase is encrypted locally with your passphrase and never sent to a server.</p><div className="wallet-buttons"><button className="button-primary" onClick={beginCreate}><Plus size={16} /> Create a new wallet</button><button className="button-secondary" onClick={beginImport}><Wallet size={16} /> Import recovery phrase</button></div>{records.length > 0 && <div className="wallet-records">{records.map(record => <article className="wallet-record" key={record.id}><div className="record-heading"><span className="record-chain"><Mark size={24} /></span><div><b>PrivateDAO wallet</b><small>Created {new Date(record.createdAt).toLocaleDateString()}</small></div><button className="record-unlock" onClick={() => { setSelected(record); setFlow('unlock') }}>Unlock wallet</button></div><div className="address-line"><span><i className="solana-dot" /> Solana</span><code>{record.solanaAddress.slice(0, 8)}…{record.solanaAddress.slice(-6)}</code><button onClick={() => void copyAddress(record.solanaAddress, 'solana')} aria-label="Copy Solana address">{copyState === 'solana' ? 'Copied' : 'Copy'}</button></div><div className="address-line"><span><i className="evm-dot" /> EVM</span><code>{record.evmAddress.slice(0, 8)}…{record.evmAddress.slice(-6)}</code><button onClick={() => void copyAddress(record.evmAddress, 'evm')} aria-label="Copy EVM address">{copyState === 'evm' ? 'Copied' : 'Copy'}</button></div><div className="record-actions"><span>{verifiedWalletId === record.id ? <><i className="status-light live" /> Wallet unlocked locally</> : 'Encrypted on this device'}</span><button onClick={() => { if (window.confirm('Remove this encrypted wallet from this device? Make sure you have your recovery phrase backed up first.')) { void import('./lib/walletVault').then(({ removeWallet }) => removeWallet(record.id)).then(() => { setRecords(items => items.filter(item => item.id !== record.id)); if (verifiedWalletId === record.id) setVerifiedWalletId(null) }) } }}>Remove</button></div></article>)}</div>}</section><aside className="wallet-security card-surface"><span className="small-label">SECURITY MODEL</span><div className="security-seal"><ShieldCheck size={31} /></div><h3>Built around your custody.</h3><ul><li><span><ShieldCheck size={16} /></span><span><b>Keys stay on your device</b><small>Recovery phrase is encrypted locally before saving.</small></span></li><li><span><Fingerprint size={16} /></span><span><b>Local confirmation</b><small>PrivatePAY is signed locally after its amount and recipient are shown.</small></span></li><li><span><LockKeyhole size={16} /></span><span><b>No cloud secret storage</b><small>Your unlock passphrase is never saved.</small></span></li></ul><div className="security-note">Keep your recovery phrase offline in a safe place. Anyone with it can control the wallet.</div></aside>
    <SendNative records={records} connectedWallets={connectedWallets} />
    <ReceiveAddresses records={records} connectedWallets={connectedWallets} onToast={onToast} />
    <WalletConnections standardWallets={standardWallets} evmProviders={evmProviders} connectedWallets={connectedWallets} onConnectSolana={onConnectSolana} onConnectEvm={onConnectEvm} onConnectEmbedded={onConnectEmbedded} onDisconnect={onDisconnectExternal} onRescan={onRescanWallets} />
    {flow && <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) closeFlow() }}><section className="wallet-modal card-surface" role="dialog" aria-modal="true" aria-labelledby="wallet-modal-title"><div className="modal-heading"><div><span className="small-label">LOCAL WALLET VAULT</span><h2 id="wallet-modal-title">{flow === 'create' ? 'Create your wallet' : flow === 'import' ? 'Restore your wallet' : 'Unlock your wallet'}</h2></div><button className="icon-button" aria-label="Close" onClick={closeFlow}><X size={18} /></button></div>{flow === 'create' && <><p className="modal-copy">Write these words down and keep them offline. This is the only recovery key to your wallet.</p><div className="phrase-grid">{phrase.split(' ').map((word, index) => <div key={`${word}-${index}`}><small>{String(index + 1).padStart(2, '0')}</small><b>{word}</b></div>)}</div><button className="phrase-copy" onClick={() => void navigator.clipboard.writeText(phrase).then(() => onToast('Recovery phrase copied. Clear your clipboard after saving it offline.')).catch(() => setError('Clipboard access failed. Write the words down manually.'))}>Copy recovery phrase <ArrowUpRight size={14} /></button><label className="backup-confirm"><input type="checkbox" checked={backupConfirmed} onChange={event => setBackupConfirmed(event.target.checked)} /><span>I’ve written the recovery phrase down and stored it offline.</span></label></>}{flow === 'import' && <><label className="modal-field">Recovery phrase<textarea value={phrase} onChange={event => setPhrase(event.target.value)} placeholder="Enter your 12 or 24 recovery words" rows={3} autoComplete="off" spellCheck={false} /></label><p className={`phrase-validity ${phrase.trim() ? checkRecoveryPhrase(phrase) ? 'valid' : 'invalid' : ''}`}>{phrase.trim() ? checkRecoveryPhrase(phrase) ? 'Recovery phrase verified' : 'Check the words and their order' : 'Phrase is processed on this device only'}</p></>}{flow !== 'unlock' && <><label className="modal-field">Unlock passphrase<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} minLength={12} autoComplete="new-password" placeholder="At least 12 characters" /></label><p className="passphrase-hint">This passphrase encrypts the wallet on this device. It cannot recover a lost recovery phrase.</p></>}{flow === 'unlock' && <label className="modal-field">Unlock passphrase<input type="password" value={passphrase} onChange={event => setPassphrase(event.target.value)} autoComplete="current-password" placeholder="Your wallet passphrase" onKeyDown={event => { if (event.key === 'Enter') void unlock() }} /></label>}{error && <div className="form-error" role="alert">{error}</div>}<div className="modal-actions"><button className="button-secondary" onClick={closeFlow}>Cancel</button>{flow === 'unlock' ? <button className="button-primary" onClick={() => void unlock()} disabled={!passphrase || busy}>{busy ? 'Unlocking…' : 'Unlock wallet'}</button> : <button className="button-primary" onClick={() => void submitWallet()} disabled={busy || passphrase.length < 12 || (flow === 'create' && !backupConfirmed) || (flow === 'import' && !checkRecoveryPhrase(phrase))}>{busy ? 'Encrypting…' : flow === 'create' ? 'Encrypt & save wallet' : 'Restore & encrypt'}</button>}</div></section></div>}
  </div>
}

function ReceiveAddresses({ records, connectedWallets, onToast }: { records: WalletRecord[]; connectedWallets: ConnectedExternalWallet[]; onToast: (message: string) => void }) {
  const addresses = [
    ...records.flatMap(record => [
      { id: `local-sol-${record.id}`, name: 'PrivateDAO wallet', network: 'Solana', address: record.solanaAddress },
      { id: `local-evm-${record.id}`, name: 'PrivateDAO wallet', network: 'EVM networks', address: record.evmAddress },
    ]),
    ...connectedWallets.map(wallet => ({ id: wallet.id, name: wallet.name, network: wallet.chain === 'solana' ? 'Solana' : `EVM · ${wallet.chainId}`, address: wallet.address })),
  ]
  const copy = async (address: string) => {
    try { await navigator.clipboard.writeText(address); onToast('Public receive address copied.') }
    catch { onToast('Clipboard access is unavailable in this context.') }
  }
  return <section id="receive-assets" className="receive-addresses card-surface"><div className="section-card-heading"><div><span className="small-label">RECEIVE ASSETS</span><h2>Public deposit addresses</h2></div><span className="heading-icon"><ArrowDownLeft size={17} /></span></div><p>Use the address for its matching network only. These are public addresses; never share a recovery phrase or private key.</p>{addresses.length ? <div className="receive-address-list">{addresses.map(item => <article key={item.id}><span><b>{item.name}</b><small>{item.network}</small></span><code>{item.address}</code><button className="button-secondary" onClick={() => void copy(item.address)}>Copy</button></article>)}</div> : <div className="holdings-message">Create or connect a wallet to display a receive address.</div>}</section>
}

const suggestedWallets = [
  { name: 'Phantom', chain: 'Solana', href: 'https://phantom.com/download' },
  { name: 'Solflare', chain: 'Solana', href: 'https://solflare.com/download' },
  { name: 'Backpack', chain: 'Solana', href: 'https://backpack.app/download' },
  { name: 'MetaMask', chain: 'EVM', href: 'https://metamask.io/download/' },
  { name: 'Rabby', chain: 'EVM', href: 'https://rabby.io/' },
  { name: 'Coinbase Wallet', chain: 'Multi-chain', href: 'https://www.coinbase.com/wallet/downloads' },
]

function WalletConnections({ standardWallets, evmProviders, connectedWallets, onConnectSolana, onConnectEvm, onConnectEmbedded, onDisconnect, onRescan }: { standardWallets: readonly StandardWallet[]; evmProviders: EvmProviderOption[]; connectedWallets: ConnectedExternalWallet[]; onConnectSolana: (wallet: StandardWallet) => void; onConnectEvm: (provider: EvmProviderOption) => void; onConnectEmbedded: () => void; onDisconnect: (id: string) => void; onRescan: () => void }) {
  const compatibleSolana = standardWallets.filter(wallet => wallet.chains.some(chain => chain.startsWith('solana:')) && Boolean(wallet.features['standard:connect']))
  const detectedNames = new Set([...compatibleSolana.map(wallet => wallet.name.toLowerCase()), ...evmProviders.map(provider => provider.info.name.toLowerCase())])
  return <section className="wallet-connect-hub card-surface">
    <div className="wallet-hub-heading"><div><span className="small-label">YOUR CONNECTED WALLETS</span><h3>Bring the wallet you already use.</h3><p>We discover compatible wallets automatically. Your wallet approves every signature; no recovery phrase or vault passphrase is requested.</p></div><div className="wallet-hub-actions"><button className="refresh-inline" onClick={onRescan} aria-label="Scan for wallets again"><RefreshCw size={13} /> Scan again</button><span className="wallet-hub-seal"><Fingerprint size={22} /><small>KEYS STAY<br />WITH YOU</small></span></div></div>
    {window.PDAO_CONFIG.web3auth.enabled && <div className="wallet-embedded-option"><div><b>PrivateDAO embedded wallet</b><small>Separate wallet creation with Web3Auth. It never starts after Auth0 sign-in.</small></div><button className="button-secondary" onClick={onConnectEmbedded}>Create or connect</button></div>}
    {connectedWallets.length > 0 && <div className="external-wallet-grid">{connectedWallets.map(item => <article className="external-wallet-card" key={item.id}><div className="external-wallet-brand">{item.icon ? <img src={item.icon} alt="" /> : <Wallet size={22} />}<span><b>{item.name}</b><small>{item.chain === 'solana' ? 'Solana · connected' : `EVM · ${item.chainId}`}</small></span><i className="external-connected-dot" /></div><code>{item.address.slice(0, 10)}…{item.address.slice(-8)}</code><button className="wallet-disconnect" onClick={() => onDisconnect(item.id)}>Disconnect from this app</button></article>)}</div>}
    <div className="wallet-provider-columns">
      <div className="wallet-provider-group"><div className="wallet-provider-title"><span className="wallet-chain-icon solana-chain">S</span><div><b>Solana wallets</b><small>Wallet Standard discovery</small></div><span className="provider-count">{compatibleSolana.length} found</span></div>{compatibleSolana.length ? compatibleSolana.map(wallet => { const connected = connectedWallets.some(item => item.chain === 'solana' && item.wallet === wallet); return <button className="wallet-provider-option" key={getWalletProviderId(wallet)} onClick={() => onConnectSolana(wallet)} disabled={connected}><img src={wallet.icon} alt="" /><span><b>{wallet.name}</b><small>{connected ? 'Connected to this app' : 'Detected in this browser'}</small></span><span className={connected ? 'provider-state connected' : 'provider-state'}>{connected ? 'Connected' : 'Connect'}</span></button> }) : <div className="wallet-provider-empty"><span>No compatible Solana wallet was detected in this browser.</span><small>Install a wallet that supports Wallet Standard, then return here to connect.</small></div>}</div>
      <div className="wallet-provider-group"><div className="wallet-provider-title"><span className="wallet-chain-icon evm-chain">Ξ</span><div><b>EVM wallets</b><small>EIP‑6963 provider discovery</small></div><span className="provider-count">{evmProviders.length} found</span></div>{evmProviders.length ? evmProviders.map(option => { const connected = connectedWallets.some(item => item.chain === 'evm' && item.provider === option.provider); return <button className="wallet-provider-option" key={getWalletProviderId(option.provider)} onClick={() => onConnectEvm(option)} disabled={connected}><img src={option.info.icon} alt="" /><span><b>{option.info.name}</b><small>{connected ? 'Connected to this app' : 'Detected in this browser'}</small></span><span className={connected ? 'provider-state connected' : 'provider-state'}>{connected ? 'Connected' : 'Connect'}</span></button> }) : <div className="wallet-provider-empty"><span>No EVM wallet provider was detected in this browser.</span><small>Multiple providers are discovered separately when they support EIP‑6963.</small></div>}</div>
    </div>
    <div className="wallet-install-row"><div><b>Looking for another wallet?</b><small>These options were not detected here. Install one and return; the app checks again automatically when it opens.</small></div><div className="wallet-install-options">{suggestedWallets.filter(item => !detectedNames.has(item.name.toLowerCase())).map(item => <a key={item.name} href={item.href} target="_blank" rel="noreferrer"><span>{item.name}</span><small>{item.chain} · not detected</small><ArrowUpRight size={14} /></a>)}</div></div>
    <div className="wallet-standard-foot"><ShieldCheck size={16} /><span>Wallet providers control the approval screen and signing. “Not detected” means this browser did not announce that provider; it does not mean the wallet is unavailable on your device.</span></div>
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

function BotsWorkspace({ prices, catalog, onToast, onNavigate }: { prices: Market[]; catalog: BotStatusRead<BotCatalogService[]>; onToast: (message: string) => void; onNavigate: (section: Section) => void }) {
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
  const [botAiError, setBotAiError] = useState('')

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
    if (botAiBusy) return
    setBotAiBusy(true); setBotAiError(''); setBotAiAnswer('')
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
    try { setBotAiAnswer(await requestPdaoInsight(message)) }
    catch (reason) { setBotAiError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.') }
    finally { setBotAiBusy(false) }
  }

  return <section className="bots-workspace">
    <div className="bots-intro card-surface"><div className="bots-intro-icon"><Bot size={23} /></div><div><span className="small-label">PDAO TRADING DESK</span><h2>Fast ideas. Your call on every trade.</h2><p>Policies and team notes stay on this device. This workspace never receives your primary wallet key.</p></div><div className="bots-live-state">{trading.network?.label ?? 'Unknown policy network'}</div></div>
    <div className="bot-panel card-surface" aria-live="polite">
      <p>{trading.execution === 'local-configuration-only' && 'Trading execution: local configuration only'}</p>
      <p>Remote positions: {countLabel(trading.positions)} · Remote fills: {countLabel(trading.fills)}</p>
    </div>
    <div className="bots-tabs" role="tablist" aria-label="Bot workspace">{(['Policy', 'Vault', 'Team Bots', 'DApp Browser'] as BotTab[]).map(item => <button role="tab" aria-selected={tab === item} className={tab === item ? 'active' : ''} key={item} onClick={() => { setTab(item); setError('') }}>{item}</button>)}</div>
    {tab === 'Policy' && <div className="bot-policy-layout">
      <section className="bot-panel card-surface"><div className="bot-panel-heading"><div><span className="small-label">STRATEGY & SPENDING POLICY</span><h3>Set your bot’s playbook.</h3></div><span className="manual-badge"><ShieldCheck size={13} /> Manual approval</span></div>
        <div className="bot-form-grid"><label>Bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} /></label><label>Network<select value={policy.network} onChange={event => updatePolicy('network', event.target.value)}><option>Solana Mainnet</option><option>Base</option><option>Ethereum</option></select></label><label>Strategy<select value={policy.strategy} onChange={event => updatePolicy('strategy', event.target.value)}>{['Momentum', 'DCA', 'Launch scout', 'Copy-trade research', 'Custom'].map(option => <option key={option}>{option}</option>)}</select></label><label>Tokens to watch<input value={policy.tokens} onChange={event => updatePolicy('tokens', event.target.value)} placeholder="SOL, USDC" /></label><label>Maximum order (USD)<input inputMode="decimal" value={policy.maxOrder} onChange={event => updatePolicy('maxOrder', event.target.value)} /></label><label>Daily strategy budget (USD)<input inputMode="decimal" value={policy.dailyBudget} onChange={event => updatePolicy('dailyBudget', event.target.value)} /></label><label>Slippage (basis points)<input inputMode="numeric" value={policy.slippage} onChange={event => updatePolicy('slippage', event.target.value)} /></label><label>Stop-loss (%)<input inputMode="decimal" value={policy.stopLoss} onChange={event => updatePolicy('stopLoss', event.target.value)} /></label><label>Take-profit (%)<input inputMode="decimal" value={policy.takeProfit} onChange={event => updatePolicy('takeProfit', event.target.value)} /></label></div>
        <div className="bot-policy-actions"><span><LockKeyhole size={14} /> Saved locally · trades require your wallet approval</span><button className="button-primary" onClick={savePolicy}><ShieldCheck size={15} /> Save policy</button></div>
        <div className="bot-suggestion"><Sparkles size={16} /><div><b>Live market context</b><p>{prices.length ? `${prices.slice(0, 3).map(asset => `${asset.symbol} ${asset.change >= 0 ? '+' : ''}${asset.change.toFixed(2)}%`).join(' · ')} · Review current signals before acting.` : 'Market signals will appear when the live feed is available.'}</p></div></div><button className="bot-ai-link" onClick={() => void reviewPolicyWithAI()} disabled={botAiBusy}><Sparkles size={15} /><span><b>{botAiBusy ? 'Reviewing policy…' : 'Ask PDAO AI to review this bot policy'}</b><small>Bedrock analysis · no trade execution</small></span><ArrowRight size={15} /></button>{botAiError && <p className="form-error" role="alert">{botAiError}</p>}{botAiAnswer && <div className="bot-ai-answer" aria-live="polite"><b>Policy review</b><p>{botAiAnswer}</p><small>Analysis only. The bot is not executing trades.</small></div>}
      </section>
      <aside className="bot-side-stack"><section className="bot-panel card-surface descope-security"><div className="descope-heading"><span className="descope-wordmark"><i aria-hidden="true"><b /><b /><b /></i>descope</span><span className="descope-state"><i /> {window.PDAO_CONFIG.descope.enabled ? 'ENABLED' : 'NOT CONNECTED'}</span></div><h3>Agent identity & access</h3><p>Descope is the identity and authorization layer for agents. Human wallet sign-in stays with Auth0; wallet signing keys remain on-device.</p><div className="descope-scopes"><span>Descope Resource</span><span>Per-route JWT scopes</span><span>Wallet-signed PrivatePAY</span></div><div className="descope-note"><ShieldCheck size={15} /><span><b>{window.PDAO_CONFIG.descope.enabled ? 'Runtime configured' : 'Agent authorization is not active'}</b><small>{window.PDAO_CONFIG.descope.enabled ? 'Agent tokens must still be audience and scope checked by the API.' : 'The Virginia gateway resource and agent.identity.read scope exist, but no client policy or verified scoped token is configured. Agents cannot authenticate through this wallet yet.'}</small></span></div><a className="descope-doc-link" href="https://docs.descope.com/resources" target="_blank" rel="noreferrer">Descope resource server guide <ExternalLink size={13} /></a></section><section className="bot-panel card-surface autopilot-panel"><div className="bot-panel-heading"><div><span className="small-label">PRIVATEPAY AUTOPILOT</span><h3>Delegated payment status</h3></div><button className="refresh-inline" onClick={() => void refreshAutopilot()}><RefreshCw size={13} /> Refresh</button></div><div className="autopilot-status" aria-live="polite"><span className={`network-health-dot ${autopilot.state === 'ready' && autopilot.value.enabled ? 'healthy' : ''}`} /><div><b>{autopilot.state === 'loading' ? 'Checking delegation status…' : autopilot.state === 'unavailable' ? botStatusFailureLabel(autopilot) : autopilot.value.enabled ? 'Delegation enabled' : 'Delegation disabled'}</b><small>{autopilot.state === 'ready' ? `${autopilot.value.configured ? 'Activation configured' : 'Activation not configured'} · ${autopilot.value.storage === 'mongodb' ? 'MongoDB configured' : 'Storage unavailable'}` : 'Read-only Agent Exchange status'}</small></div></div>{autopilot.state === 'ready' && autopilot.value.blockers.map(blocker => <p key={blocker}>{blocker}</p>)}<p>Configuration status only. Payment execution is unverified.</p><p>PrivatePAY Autopilot uses delegated agent sessions and explicit service, network, asset and recipient allowlists. It does not expose reusable payment credentials.</p><button className="button-secondary" onClick={() => onNavigate('payments')}>Open PrivatePAY <ArrowRight size={14} /></button></section>
        <section className="bot-panel card-surface">
          <div className="bot-panel-heading"><div><span className="small-label">AGENT EXCHANGE</span><h3>Research capabilities</h3></div></div>
          <p role="status">{routeSummary}</p>
          {relatedServices.length > 0 && <div className="bot-service-list">{relatedServices.map(service => <div key={service.id}><span><Bot size={15} /></span><div><b>{routeTitle(service)}</b><small>{service.status}</small></div><button aria-label="Explore this service" onClick={() => onNavigate('exchange')}><ArrowUpRight size={15} /></button></div>)}</div>}
          <button className="text-action" onClick={() => onNavigate('exchange')}>View service catalog <ArrowRight size={14} /></button>
        </section></aside>
    </div>}
    {tab === 'Vault' && <section className="bot-panel card-surface bot-vault-panel"><div className="bot-panel-heading"><div><span className="small-label">ENCRYPTED BOT VAULT</span><h3>Secrets remain on this device.</h3></div><span className="vault-seal"><LockKeyhole size={17} /> AES-GCM</span></div><p className="bot-vault-copy">Values are encrypted locally with a passphrase before they are stored in IndexedDB. Only labels and encrypted values persist; plaintext is held in memory only while you enter or reveal it.</p><div className="vault-add-grid"><label>Secret label<input value={secretLabel} onChange={event => setSecretLabel(event.target.value)} placeholder="COPY_SOURCE, API token…" /></label><label>Secret value<input type="password" autoComplete="off" value={secretValue} onChange={event => setSecretValue(event.target.value)} placeholder="Enter a secret" /></label><label>Vault passphrase<input type="password" autoComplete="new-password" value={vaultPassphrase} onChange={event => setVaultPassphrase(event.target.value)} placeholder="At least 12 characters" /></label><button className="button-primary" onClick={() => void addSecret()} disabled={busy || !secretLabel.trim() || !secretValue.trim() || vaultPassphrase.length < 12}>{busy ? 'Encrypting…' : <><Plus size={15} /> Encrypt & save</>}</button></div><div className="vault-unlock-row"><label>Passphrase to reveal a stored value<input type="password" autoComplete="current-password" value={unlockPassphrase} onChange={event => setUnlockPassphrase(event.target.value)} placeholder="Entered only when you choose Reveal" /></label><span>{secrets.length} encrypted {secrets.length === 1 ? 'item' : 'items'}</span></div>{error && <div className="form-error" role="alert">{error}</div>}<div className="secret-list">{secrets.length ? secrets.map(record => <article key={record.id}><span className="secret-lock"><LockKeyhole size={15} /></span><div><b>{record.label}</b><small>Encrypted on this device · {new Date(record.createdAt).toLocaleDateString()}</small>{revealed?.id === record.id && <code>{revealed.value}</code>}</div><button className="icon-button" aria-label={revealed?.id === record.id ? 'Hide secret' : 'Reveal secret'} onClick={() => revealed?.id === record.id ? setRevealed(null) : void revealSecret(record)}>{revealed?.id === record.id ? <EyeOff size={16} /> : <Eye size={16} />}</button><button className="icon-button danger-icon" aria-label="Delete secret" onClick={() => { void import('./lib/walletVault').then(({ removeBotSecret }) => removeBotSecret(record.id)).then(() => { setSecrets(items => items.filter(item => item.id !== record.id)); if (revealed?.id === record.id) setRevealed(null) }).catch(() => setError('Could not delete this encrypted secret.')) }}><Trash2 size={15} /></button></article>) : <div className="vault-empty"><LockKeyhole size={20} /><span>No bot secrets saved yet.</span></div>}</div><div className="primary-key-note"><ShieldCheck size={16} /><span>Your primary wallet recovery phrase is kept in the Wallet vault and is never shared with bots or Agent Exchange.</span></div></section>}
    {tab === 'Team Bots' && <section className="bot-panel card-surface team-panel"><div className="bot-panel-heading"><div><span className="small-label">TEAM BOT ROSTER</span><h3>One lead. Focused specialists.</h3></div><button className="button-secondary" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={15} /> Add team bot</button></div><div className="agent-route-discovery"><div><span className="small-label">CATALOG ROUTES</span><h4>{routeSummary}</h4><p>Link a catalog route to a local profile. Quotes, signing and receipts remain separate, user-approved steps.</p></div></div><label className="lead-bot-field">Lead bot name<input value={policy.name} onChange={event => updatePolicy('name', event.target.value)} onBlur={savePolicy} /></label><div className="team-bot-grid">{team.map(bot => { const assignedRoute = agentRoutes.find(service => service.id === bot.routeId); return <article className="team-bot-card" key={bot.id}><div className="team-bot-top"><span className="team-bot-icon"><Bot size={18} /></span><button className={`bot-toggle ${bot.enabled ? 'on' : ''}`} aria-label={`${bot.enabled ? 'Pause' : 'Enable'} ${bot.name}`} aria-pressed={bot.enabled} onClick={() => toggleTeamBot(bot)}><i /></button></div><label>Bot name<input value={bot.name} onChange={event => updateTeamBot(bot.id, { name: event.target.value })} /></label><div className="team-bot-fields"><label>Role<input value={bot.role} onChange={event => updateTeamBot(bot.id, { role: event.target.value })} /></label><label>Strategy<input value={bot.strategy} onChange={event => updateTeamBot(bot.id, { strategy: event.target.value })} /></label><label>Scope<input value={bot.scope} onChange={event => updateTeamBot(bot.id, { scope: event.target.value })} /></label></div><label className="team-route-field">Agent Exchange route<select value={bot.routeId ?? ''} onChange={event => updateTeamBot(bot.id, { routeId: event.target.value || undefined, enabled: event.target.value ? bot.enabled : false })}><option value="">Choose a catalog route</option>{bot.routeId && !assignedRoute && <option value={bot.routeId} disabled>{bot.routeId} · unavailable</option>}{agentRoutes.map(route => <option value={route.id} key={route.id}>{routeTitle(route)} · {route.status}</option>)}</select></label><div className="team-route-status"><span><i className={assignedRoute ? 'enabled-dot' : ''} />{assignedRoute ? `Catalog status · ${assignedRoute.status}` : bot.routeId ? 'Saved route unavailable for this policy' : 'No provider route assigned'}</span>{assignedRoute && <button onClick={() => onNavigate('exchange')}>Review route <ArrowUpRight size={13} /></button>}</div><footer><span><i className={bot.enabled ? 'enabled-dot' : ''} />{bot.enabled ? 'Local preference enabled' : 'Local preference paused'}</span><button onClick={() => saveTeam(team.filter(item => item.id !== bot.id))}><Trash2 size={14} /> Remove</button></footer></article>})}<button className="team-add-card" onClick={() => saveTeam([...team, { id: crypto.randomUUID(), name: `Research Bot ${team.length + 1}`, role: 'Research', strategy: 'Market research', scope: 'Read-only signals', enabled: false }])}><Plus size={20} /><b>Add a specialist</b><span>Configure its role and assign a catalog route</span></button></div><div className="primary-key-note"><ShieldCheck size={16} /><span>Routes are catalog references only. A profile never receives wallet keys, signs, settles, or launches an autonomous trade without a separate provider quote and your explicit wallet approval.</span></div></section>}
    {tab === 'DApp Browser' && <section className="bot-panel card-surface dapp-panel"><div className="bot-panel-heading"><div><span className="small-label">SOLANA TRADING DESTINATIONS</span><h3>Choose your trading venue.</h3><p>Open an external app in a new tab. Connect your wallet there only if you decide to.</p></div><span className="dapp-globe"><ExternalLink size={19} /></span></div><div className="dapp-grid">{tradingApps.map(app => <a className="dapp-card" href={app.url} target="_blank" rel="noopener noreferrer" key={app.name}><span className={`dapp-mark ${app.color}`}>{app.mark}</span><span className="dapp-card-copy"><b>{app.name}</b><small>{app.detail}</small></span><ExternalLink size={15} /></a>)}</div><div className="dapp-footnote"><ShieldCheck size={15} /><span>External destinations open outside this wallet. PrivateDAO does not send your recovery phrase or submit trades to these sites.</span></div></section>}
  </section>
}

function Ask({ services, compact, open }: { services: Service[]; compact: boolean; open: boolean }) {
  const [question, setQuestion] = useState('')
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (open) composer.current?.focus() }, [open])
  const suggestions = ['Explain PrivatePAY x402', 'How do I keep my wallet secure?', 'What can Agent Exchange do?']
  const ask = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const message = question.trim()
    if (!message || busy) return
    setBusy(true); setError(''); setQuestion('')
    setMessages(current => [...current, { role: 'user', content: message }])
    try {
      const response = await fetch(`${window.PDAO_CONFIG.walletApi.origin}/v1/ai/ask`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: buildAskBody(message, messages, services),
      })
      const result = await response.json() as { answer?: string; error?: string }
      if (!response.ok || typeof result.answer !== 'string') throw new Error(result.error || 'PDAO Intelligence is temporarily unavailable. Please try again.')
      setMessages(current => [...current, { role: 'assistant', content: result.answer! }])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not reach PDAO Intelligence.')
      setMessages(current => current.filter((item, index) => !(item.role === 'user' && index === current.length - 1)))
      setQuestion(message)
    } finally { setBusy(false) }
  }
  return <section className="ask-page card-surface" aria-label="PDAO conversation">
    {!compact && messages.length === 0 && <div className="ask-heading">
      <div className="ask-avatar"><Mark size={42} /></div>
      <h2>Ask PDAO</h2>
    </div>}
    {messages.length > 0 && <div className="ask-thread" role="log" aria-label="Conversation" aria-live="polite">
      {messages.map((item, index) => <article className={`ask-message ${item.role}`} key={index}>
        <span>{item.role === 'assistant' ? 'PDAO' : 'YOU'}</span><p dir="auto">{item.content}</p>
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
        <button className="button-primary" type="submit" disabled={!question.trim() || busy}>
          {busy ? 'Thinking…' : 'Send question'} <ArrowUpRight size={15} />
        </button>
      </div>
      {error && <p className="ask-error" role="alert">{error}</p>}
    </form>
  </section>
}

export default App
