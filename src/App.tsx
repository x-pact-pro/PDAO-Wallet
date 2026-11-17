import { useCallback, useEffect, useMemo, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { JsonRpcProvider, parseEther } from 'ethers'
import type { User } from '@auth0/auth0-spa-js'
import {
  ArrowLeft, ArrowRight, Bot, Check, ChevronRight, Copy, CreditCard, Download,
  ExternalLink, Fingerprint, Globe2, KeyRound, LockKeyhole, LogIn, LogOut,
  Plus, QrCode, RefreshCw, Send, ShieldCheck, Sparkles, Trash2, WalletCards, X,
  House, ChartNoAxesCombined, ArrowLeftRight, MessageCircle,
} from 'lucide-react'
import {
  backupPasskeyWallet, createWallet, exportSecrets, getSigningKeys, parseBundle,
  recoverPasskeyWallet, unlockWallet,
} from './crypto'
import { listWallets, removeWallet, saveWallet } from './db'
import { getIdentity, initAuth, login, logout } from './auth'
import type { Balances, WalletRecord } from './types'
import ConnectedWallets from './ConnectedWallets'
import AgentExchange, { PrivatePay } from './AgentExchange'
import SolanaSwap from './SolanaSwap'
import { pinnedWalletApi, pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import TradingBots from './TradingBots'
import Markets from './Markets'
import AskPDAO from './AskPDAO'
import './ConsumerShell.css'

type Modal = 'create' | 'import' | 'export' | 'send' | 'receive' | 'swap' | 'login' | null
type Network = 'solana' | 'ethereum'

const apps = [
  ['Phantom', 'Solana wallet', 'https://phantom.app/'], ['Solflare', 'Solana wallet', 'https://solflare.com/'],
  ['MetaMask', 'Ethereum wallet', 'https://metamask.io/'], ['Rainbow', 'Ethereum wallet', 'https://rainbow.me/'],
  ['Pump.fun', 'Solana launchpad', 'https://pump.fun/'], ['Moonshot', 'Trading app', 'https://moonshot.money/'],
  ['GMGN', 'Trading terminal', 'https://gmgn.ai/'], ['Telegram Wallet', 'Telegram', 'https://t.me/wallet'],
] as const

function short(address: string) { return `${address.slice(0, 6)}…${address.slice(-5)}` }
function copy(value: string) { return navigator.clipboard.writeText(value) }

export default function App() {
  const [authReady, setAuthReady] = useState(false)
  const [user, setUser] = useState<User>()
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [balances, setBalances] = useState<Record<string, Balances>>({})
  const [modal, setModal] = useState<Modal>(null)
  const [externalSwapAddress, setExternalSwapAddress] = useState('')
  const [notice, setNotice] = useState('')
  const [prices, setPrices] = useState({ ethereum: 0, solana: 0 })
  const selected = useMemo(() => wallets.find((wallet) => wallet.id === selectedId) || wallets[0], [wallets, selectedId])

  const reloadWallets = useCallback(async () => {
    const values = await listWallets(); setWallets(values)
    if (!selectedId && values[0]) setSelectedId(values[0].id)
  }, [selectedId])

  useEffect(() => {
    reloadWallets()
    if (!window.PDAO_CONFIG.auth0Enabled) { setAuthReady(true); return }
    initAuth().then(async () => {
      const identity = await getIdentity(); setUser(identity.user); setAuthReady(true)
    }).catch(() => { setNotice('Sign-in service is temporarily unavailable. Self-custody remains available.'); setAuthReady(true) })
  }, [])

  useEffect(() => {
    fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum,solana&vs_currencies=usd')
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((data) => setPrices({ ethereum: data.ethereum.usd, solana: data.solana.usd })).catch(() => {})
  }, [])

  const refreshBalances = useCallback(async () => {
    if (!selected) return
    setBalances((current) => ({ ...current, [selected.id]: { loading: true } }))
    const [solana, ethereum] = await Promise.allSettled([
      new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed').getBalance(new PublicKey(selected.solanaAddress)),
      new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc)).getBalance(selected.ethereumAddress),
    ])
    const errors = [solana, ethereum].filter((item) => item.status === 'rejected')
    setBalances((current) => ({ ...current, [selected.id]: {
      loading: false,
      sol: solana.status === 'fulfilled' ? (solana.value / LAMPORTS_PER_SOL).toFixed(6) : undefined,
      eth: ethereum.status === 'fulfilled' ? (Number(ethereum.value) / 1e18).toFixed(6) : undefined,
      error: errors.length ? 'A Mainnet RPC did not respond. No balance was estimated.' : undefined,
    } }))
  }, [selected])
  useEffect(() => { refreshBalances() }, [refreshBalances])

  const balance = selected ? balances[selected.id] : undefined
  const portfolio = Number(balance?.eth || 0) * prices.ethereum + Number(balance?.sol || 0) * prices.solana
  const askWalletSummary = selected && balance && !balance.loading && !balance.error &&
    (balance.sol !== undefined || balance.eth !== undefined) ? {
      sol: Number(balance.sol || '0'),
      eth: Number(balance.eth || '0'),
      estimatedUsd: Number.isFinite(portfolio) ? portfolio : 0,
    } : undefined
  function launchSwap() {
    setExternalSwapAddress('')
    if (selected) setModal('swap')
    else document.getElementById('wallet')?.scrollIntoView({ behavior: 'smooth' })
  }
  function openExternalSwap(address: string) {
    setExternalSwapAddress(address)
    setModal('swap')
  }

  async function deleteSelected() {
    if (!selected || !confirm(`Remove ${selected.label} from this browser? Blockchain assets are not deleted.`)) return
    await removeWallet(selected.id); setSelectedId(''); await reloadWallets()
  }

  return <div className="app-shell">
    <header>
      <a className="brand" href="#top"><img src="/pdao-logo.png"/><span><b>PDAO Wallet</b><small>PRIVATE BY DESIGN</small></span></a>
      <nav><a href="#wallet">Wallet</a><a href="#markets">Markets</a><a href="#trading-bots">Trade & Bots</a><a href="#agent-exchange">Agent Exchange</a><a href="#privatepay">PrivatePAY</a></nav>
      <div className="header-actions"><span className="network"><i/> MAINNET</span>{user
        ? <button className="ghost" onClick={() => logout()}><LogOut/> Sign out</button>
        : <button className="primary" disabled={!authReady} onClick={() => setModal('login')}><LogIn/> Sign in</button>}</div>
    </header>
    {notice && <div className="notice">{notice}<button onClick={() => setNotice('')}><X/></button></div>}

    <main id="top">
      <section className="welcome">
        <div className="welcome-copy"><span className="eyebrow"><Sparkles/> THE PRIVATE FINANCIAL OS</span><h1>Your keys.<br/><em>Your agents.</em><br/>One wallet.</h1><p>A Mainnet self-custody wallet with passkey recovery, programmable payments, trading automation and the PrivateDAO Agent Exchange.</p><div className="hero-actions"><button className="primary xl" onClick={() => setModal('create')}><Plus/> Create wallet</button><button className="secondary xl" onClick={() => setModal('import')}><Download/> Recover wallet</button></div><div className="trust"><span><ShieldCheck/> Local signing</span><span><Fingerprint/> Passkey backup</span><span><Globe2/> Mainnet only</span></div></div>
        <div className="hero-device"><div className="device-top"><span>PDAO // PRIVATE ACCOUNT</span><Fingerprint/></div><div className="hero-balance"><small>AGGREGATED BALANCE</small><strong>{selected ? `$${portfolio.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : 'Private by default'}</strong><span>{selected ? `${short(selected.solanaAddress)} · ${short(selected.ethereumAddress)}` : 'Create or recover a wallet to begin'}</span></div><div className="hero-orbit"><div><Bot/><b>Agent Exchange</b><small>Services & automation</small></div><div><Sparkles/><b>PrivatePAY</b><small>x402 payments</small></div><div><LockKeyhole/><b>Self-custody</b><small>Local signatures</small></div></div></div>
      </section>

      <section className="wallet-center" id="wallet">
        <aside className="panel wallet-list"><div className="panel-head"><div><small>ACCOUNT CENTER</small><h2>Wallets</h2></div><button className="icon" onClick={() => setModal('create')}><Plus/></button></div>{wallets.length === 0 ? <div className="empty"><WalletCards/><b>No wallet on this device</b><span>Create with a passkey or 12-word recovery.</span></div> : wallets.map((wallet) => <button key={wallet.id} className={`wallet-row ${selected?.id === wallet.id ? 'active' : ''}`} onClick={() => setSelectedId(wallet.id)}><span className="wallet-avatar">{wallet.label[0]}</span><span><b>{wallet.label}</b><small>{wallet.protection === 'passkey' ? 'Passkey backup' : wallet.version === 2 ? '12-word recovery' : 'Legacy vault'}</small></span><ChevronRight/></button>)}<button className="add-account" onClick={() => setModal('create')}><Plus/> Add account</button></aside>
        <section className="panel portfolio"><div className="panel-head"><div><small>MAINNET PORTFOLIO</small><h2>{selected?.label || 'Your wallet'}</h2></div>{selected && <button className="icon" onClick={refreshBalances}><RefreshCw className={balance?.loading ? 'spin' : ''}/></button>}</div>{selected ? <><div className="total"><small>ESTIMATED VALUE</small><strong>${portfolio.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong><span>Direct Mainnet reads · USD reference value</span></div>{balance?.error && <div className="warning">{balance.error}</div>}<div className="asset-list"><div className="asset"><span className="coin sol">S</span><div><b>Solana</b><small>{short(selected.solanaAddress)}</small></div><strong>{balance?.loading ? '—' : `${balance?.sol ?? '—'} SOL`}</strong></div><div className="asset"><span className="coin eth">Ξ</span><div><b>Ethereum</b><small>{short(selected.ethereumAddress)}</small></div><strong>{balance?.loading ? '—' : `${balance?.eth ?? '—'} ETH`}</strong></div></div><div className="wallet-actions"><button className="primary" onClick={() => setModal('send')}><Send/> Send</button><button className="secondary" onClick={() => setModal('receive')}><QrCode/> Receive</button><button className="secondary" onClick={launchSwap}><RefreshCw/> Swap</button><button className="secondary" onClick={() => setModal('export')}><KeyRound/> Export</button><button className="danger" onClick={deleteSelected}><Trash2/></button></div></> : <div className="empty big"><KeyRound/><b>Self-custody, without another password</b><span>Use your device passkey or keep a 12-word recovery phrase.</span><button className="primary" onClick={() => setModal('create')}>Create wallet</button></div>}</section>
      </section>

      <ConnectedWallets notify={setNotice} onTradeSolana={openExternalSwap}/>
      <Markets onTrade={launchSwap}/>

      <section className="ecosystem" id="ecosystem"><div className="section-title"><span>CONNECTED ECOSYSTEM</span><h2>Built beyond a wallet.</h2><p>Mainnet balances and wallet connections execute here. External destinations are clearly marked and never receive keys through a URL.</p></div><div className="feature-grid"><a className="feature blue" href="#agent-exchange"><Bot/><span>AGENT EXCHANGE</span><h3>Hire specialist agents</h3><p>Use the live catalog, submit structured input and receive the exact job quote inside PDAO Wallet.</p><b>Use embedded exchange <ChevronRight/></b></a><a className="feature violet" href="#privatepay"><Sparkles/><span>PRIVATEPAY x402 · MAINNET LIVE</span><h3>Pay services privately</h3><p>Create an x402 challenge for a recipient service and prepare the MagicBlock operation inside the wallet.</p><b>Use embedded PrivatePAY <ChevronRight/></b></a><div className="feature gold"><Bot/><span>TRADING AUTOMATION</span><h3>Policy before authority</h3><p>Solana swaps execute locally now. Persistent bots require a bounded session policy, explicit token allowlist, budget and kill switch.</p><b>Non-custodial control</b></div></div><div className="integration-strip">{apps.map(([name, type, url]) => <a href={url} target="_blank" rel="noreferrer" key={name}><span>{name[0]}</span><div><b>{name}</b><small>{type}</small></div><ExternalLink/></a>)}</div></section>

      <AgentExchange payer={selected?.solanaAddress} wallet={selected}/>
      <PrivatePay payer={selected?.solanaAddress}/>
      <div id="trade"/>
      <TradingBots wallet={selected} onManualTrade={launchSwap}/>

      <CardSection/>

      <section className="security" id="security"><div><span>SECURITY MODEL</span><h2>Identity is access.<br/>Keys are custody.</h2><p>Social login never receives your private key. Wallet creation, encryption and transaction signing happen in your browser. Passkey backup sends ciphertext only to AWS.</p></div><div className="security-grid"><article><b>01</b><h3>Biometric Passkey</h3><p>WebAuthn user verification with PRF-derived encryption. No typed recovery password.</p></article><article><b>02</b><h3>12-word recovery</h3><p>Standard BIP-39 phrase controlled only by the user. Loss means no recovery.</p></article><article><b>03</b><h3>Mainnet truth</h3><p>Balances and transaction hashes come from the configured public RPC endpoints.</p></article><article><b>04</b><h3>Explicit handoffs</h3><p>External apps open without leaking phrases or private keys in URLs.</p></article></div></section>
    </main>
    <div className="pdao-bottom-nav" role="navigation" aria-label="Wallet navigation">
      <a href="#wallet"><House/><span>Home</span></a>
      <a href="#markets"><ChartNoAxesCombined/><span>Markets</span></a>
      <button onClick={launchSwap}><ArrowLeftRight/><span>Trade</span></button>
      <a href="#agent-exchange"><Bot/><span>Agents</span></a>
      <button onClick={() => window.dispatchEvent(new Event('pdao:open-ask'))}><MessageCircle/><span>Ask PDAO</span></button>
    </div>
    <AskPDAO walletSummary={askWalletSummary}/>
    <footer><span>© 2026 PrivateDAO</span><b>PDAO Wallet · Mainnet Beta</b><span>Self-custody</span></footer>

    {modal === 'login' && <LoginModal close={() => setModal(null)}/>} 
    {modal === 'create' && <CreateModal user={user} close={() => setModal(null)} done={async (message) => { await reloadWallets(); setModal(null); setNotice(message) }}/>} 
    {modal === 'import' && <ImportModal user={user} close={() => setModal(null)} done={async () => { await reloadWallets(); setModal(null); setNotice('Wallet recovered on this device') }}/>} 
    {modal === 'export' && selected && <ExportModal wallet={selected} close={() => setModal(null)}/>} 
    {modal === 'send' && selected && <SendModal wallet={selected} close={() => setModal(null)} done={(message) => { setModal(null); setNotice(message); refreshBalances() }}/>} 
    {modal === 'receive' && selected && <ReceiveModal wallet={selected} close={() => setModal(null)}/>} 
    {modal === 'swap' && (selected || externalSwapAddress) &&
      <SolanaSwap wallet={externalSwapAddress ? undefined : selected} externalAddress={externalSwapAddress || undefined}
        close={() => { setExternalSwapAddress(''); setModal(null) }}
        done={(message) => { setExternalSwapAddress(''); setModal(null); setNotice(message); refreshBalances() }}/>} 
  </div>
}

function ModalShell({ title, subtitle, close, children }: { title: string; subtitle: string; close: () => void; children: React.ReactNode }) {
  return <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && close()}><div className="modal"><button className="modal-x" onClick={close}><X/></button><h2>{title}</h2><p>{subtitle}</p>{children}</div></div>
}

function LoginModal({ close }: { close: () => void }) {
  const telegram = window.PDAO_CONFIG.telegramConnection
  const enabled = window.PDAO_CONFIG.auth0Enabled
  return <ModalShell title="Welcome" subtitle="Create or access your PDAO account. Social identity never controls your wallet keys." close={close}>{!enabled && <div className="warning">Social sign-in is safely paused because the configured Auth0 client no longer exists. Self-custody remains fully available.</div>}<div className="social-stack"><button disabled={!enabled} onClick={() => login('google-oauth2', 'signup')}><b className="google">G</b> Continue with Google</button><button disabled={!enabled} onClick={() => login(undefined, 'signup')}><b>@</b> Continue with email</button><button disabled={!enabled} onClick={() => login(window.PDAO_CONFIG.xConnection, 'signup')}><b>𝕏</b> Continue with X</button><button disabled={!enabled || !telegram} onClick={() => telegram && login(telegram, 'signup')}><b>✈</b> {telegram ? 'Continue with Telegram' : 'Continue with Telegram'}</button></div><div className="divider"><i/> OR <i/></div><button className="passkey-login" onClick={async () => { close(); document.getElementById('wallet')?.scrollIntoView() }}><Fingerprint/> Use wallet without an account</button><small className="powered">Powered by Auth0</small></ModalShell>
}

function CreateModal({ user, close, done }: { user?: User; close: () => void; done: (message: string) => void }) {
  const [step, setStep] = useState<'choice' | 'phrase'>('choice')
  const [label, setLabel] = useState('Primary Wallet')
  const [mnemonic, setMnemonic] = useState('')
  const [accepted, setAccepted] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  async function create(protection: 'device' | 'passkey') {
    try {
      setWorking(true); setError('')
      const result = await createWallet({ label, mode: user ? 'account' : 'independent', ownerSub: user?.sub, protection })
      await saveWallet(result.record)
      if (protection === 'passkey') {
        await backupPasskeyWallet(window.PDAO_CONFIG.apiUrl, result.record)
        done('Passkey-protected wallet created and encrypted backup saved')
      } else { setMnemonic(result.mnemonic); setStep('phrase') }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Wallet creation failed') } finally { setWorking(false) }
  }
  if (step === 'phrase') return <ModalShell title="Save your 12 words" subtitle="Write them down in order. PrivateDAO cannot restore them and will never ask for them." close={close}><div className="phrase-grid">{mnemonic.split(' ').map((word, index) => <span key={word + index}><i>{index + 1}</i>{word}</span>)}</div><label className="check"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)}/> I understand that if I lose these words, there is no recovery.</label><button className="primary full" disabled={!accepted} onClick={() => done('12-word wallet created on this device')}>I saved my recovery phrase</button></ModalShell>
  return <ModalShell title="Create your wallet" subtitle="No extra recovery password. Choose the protection that fits you." close={close}><label>Wallet name<input value={label} onChange={(event) => setLabel(event.target.value)}/></label><div className="protection-options"><button disabled={working} onClick={() => create('passkey')}><Fingerprint/><div><b>Back up with a passkey</b><span>Unlock with face, fingerprint or device PIN. Encrypted recovery through your passkey provider.</span></div><ChevronRight/></button><button disabled={working} onClick={() => create('device')}><KeyRound/><div><b>Use a 12-word phrase</b><span>Standard self-custody. You store the words; there is no recovery if they are lost.</span></div><ChevronRight/></button></div>{error && <div className="form-error">{error}</div>}<div className="privacy-note"><ShieldCheck/> Keys are generated locally and never sent in plaintext.</div></ModalShell>
}

function ImportModal({ user, close, done }: { user?: User; close: () => void; done: () => void }) {
  const [tab, setTab] = useState<'passkey' | 'phrase' | 'legacy'>('passkey')
  const [phrase, setPhrase] = useState(''); const [label, setLabel] = useState('Recovered Wallet'); const [secret, setSecret] = useState(''); const [error, setError] = useState('')
  const [verifiedImport, setVerifiedImport] = useState<WalletRecord>()
  async function recover() {
    try {
      let record: WalletRecord
      if (tab === 'passkey') record = await recoverPasskeyWallet(window.PDAO_CONFIG.apiUrl)
      else if (tab === 'phrase') record = (await createWallet({ label, mode: user ? 'account' : 'independent', ownerSub: user?.sub, protection: 'device', mnemonic: phrase })).record
      else {
        record = parseBundle(phrase)
        await unlockWallet(record, secret)
        setVerifiedImport(record)
        return
      }
      await saveWallet(record); done()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Recovery failed') }
  }
  if (verifiedImport) return <ModalShell title="Confirm imported wallet" subtitle="The encrypted backup was authenticated and its addresses were re-derived locally. Verify them before activating it." close={close}><div className="receive-list"><article><div><b>Solana Mainnet</b><code>{verifiedImport.solanaAddress}</code></div></article><article><div><b>EVM account</b><code>{verifiedImport.ethereumAddress}</code></div></article></div><div className="warning">Only continue if these are the addresses you expected from your backup.</div><button className="primary full" onClick={async () => { await saveWallet(verifiedImport); done() }}><ShieldCheck/> Activate this verified wallet</button></ModalShell>
  return <ModalShell title="Recover a wallet" subtitle="Choose the recovery method originally used for this wallet." close={close}><div className="tabs"><button className={tab === 'passkey' ? 'active' : ''} onClick={() => setTab('passkey')}>Passkey</button><button className={tab === 'phrase' ? 'active' : ''} onClick={() => setTab('phrase')}>12 words</button><button className={tab === 'legacy' ? 'active' : ''} onClick={() => setTab('legacy')}>Legacy</button></div>{tab !== 'passkey' && <><label>Wallet name<input value={label} onChange={(event) => setLabel(event.target.value)}/></label><label>{tab === 'phrase' ? 'BIP-39 recovery phrase' : 'Encrypted backup JSON'}<textarea rows={5} value={phrase} onChange={(event) => setPhrase(event.target.value)} spellCheck={false}/></label>{tab === 'legacy' && <label>Legacy recovery secret<input type="password" value={secret} onChange={(event) => setSecret(event.target.value)}/></label>}</>}{tab === 'passkey' && <div className="passkey-recover"><Fingerprint/><b>Use a saved passkey</b><span>Your browser will ask for biometric or device verification.</span></div>}{error && <div className="form-error">{error}</div>}<button className="primary full" onClick={recover}><ShieldCheck/> Recover wallet</button></ModalShell>
}

function ExportModal({ wallet, close }: { wallet: WalletRecord; close: () => void }) {
  const [secret, setSecret] = useState(''); const [data, setData] = useState<ReturnType<typeof exportSecrets>>(); const [error, setError] = useState('')
  async function reveal() { try { const payload = await unlockWallet(wallet, secret); setData(exportSecrets(payload.mnemonic)); setError('') } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unlock failed') } }
  if (!data) return <ModalShell title="Export & connect" subtitle="Verify ownership before revealing recovery material. Never paste a key into an unknown site." close={close}>{wallet.version === 1 && <label>Legacy recovery secret<input type="password" value={secret} onChange={(event) => setSecret(event.target.value)}/></label>}<button className="primary full" onClick={reveal}><Fingerprint/> {wallet.protection === 'passkey' ? 'Verify with passkey' : 'Unlock on this device'}</button>{error && <div className="form-error">{error}</div>}</ModalShell>
  return <ModalShell title="Wallet export center" subtitle="External apps are opened separately. Private keys are never placed in links or URLs." close={close}><SecretRow title="Solana private key · Base58" value={data.solanaPrivateKeyBase58}/><SecretRow title="Ethereum private key · Hex" value={data.ethereumPrivateKey}/><SecretRow title="12-word recovery phrase" value={data.phrase}/><h3 className="subheading">Derived accounts</h3><div className="derived-list">{data.accounts.map((account) => <div key={account.index}><b>Account {account.index + 1}</b><span>SOL {short(account.solanaAddress)}</span><span>ETH {short(account.ethereumAddress)}</span></div>)}</div><h3 className="subheading">Connect or import</h3><div className="app-grid">{apps.map(([name,, url]) => <a key={name} href={url} target="_blank">{name}<ExternalLink/></a>)}</div><div className="warning">Import manually inside the destination app. Confirm the official domain before entering any key or phrase.</div></ModalShell>
}
function SecretRow({ title, value }: { title: string; value: string }) { const [visible, setVisible] = useState(false); return <div className="secret-row"><small>{title}</small><code>{visible ? value : '••••••••••••••••••••••••'}</code><div><button onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Reveal'}</button><button onClick={() => copy(value)}><Copy/> Copy</button></div></div> }

function ReceiveModal({ wallet, close }: { wallet: WalletRecord; close: () => void }) {
  return <ModalShell title="Receive on Mainnet" subtitle="Choose the correct network. Sending an asset on an incompatible network can permanently lose it." close={close}><div className="receive-list"><article><span className="coin sol">S</span><div><b>Solana Mainnet</b><code>{wallet.solanaAddress}</code></div><button onClick={() => copy(wallet.solanaAddress)}><Copy/> Copy</button></article><article><span className="coin eth">Ξ</span><div><b>Ethereum / EVM address</b><code>{wallet.ethereumAddress}</code><small>The same address can be used on supported EVM networks including Base and Robinhood Chain after verifying the selected chain.</small></div><button onClick={() => copy(wallet.ethereumAddress)}><Copy/> Copy</button></article></div><div className="privacy-note"><ShieldCheck/> Always verify the full address on the sending device before confirming.</div></ModalShell>
}

function SendModal({ wallet, close, done }: { wallet: WalletRecord; close: () => void; done: (message: string) => void }) {
  const [network, setNetwork] = useState<Network>('solana'); const [to, setTo] = useState(''); const [amount, setAmount] = useState(''); const [secret, setSecret] = useState(''); const [working, setWorking] = useState(false); const [error, setError] = useState('')
  async function send() {
    try {
      setWorking(true); setError('')
      if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) throw new Error('Enter a valid amount.')
      const payload = await unlockWallet(wallet, secret); const keys = getSigningKeys(payload.mnemonic)
      if (network === 'solana') {
        const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed'); const destination = new PublicKey(to)
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed')
        const transaction = new Transaction({ feePayer: keys.solana.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: keys.solana.publicKey, toPubkey: destination, lamports: Math.round(Number(amount) * LAMPORTS_PER_SOL) }))
        transaction.sign(keys.solana); const signature = await connection.sendRawTransaction(transaction.serialize()); await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed'); done(`Solana Mainnet transaction confirmed: ${signature}`)
      } else {
        const signer = keys.evm.connect(new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))); const transaction = await signer.sendTransaction({ to, value: parseEther(amount) }); await transaction.wait(); done(`Ethereum Mainnet transaction confirmed: ${transaction.hash}`)
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Transaction failed') } finally { setWorking(false) }
  }
  return <ModalShell title="Send on Mainnet" subtitle="Review the network, recipient and amount. This action cannot be reversed." close={close}><div className="tabs"><button className={network === 'solana' ? 'active' : ''} onClick={() => setNetwork('solana')}>Solana</button><button className={network === 'ethereum' ? 'active' : ''} onClick={() => setNetwork('ethereum')}>Ethereum</button></div><label>Recipient address<input value={to} onChange={(event) => setTo(event.target.value)} spellCheck={false}/></label><label>Amount ({network === 'solana' ? 'SOL' : 'ETH'})<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)}/></label>{wallet.version === 1 && <label>Legacy recovery secret<input type="password" value={secret} onChange={(event) => setSecret(event.target.value)}/></label>}{error && <div className="form-error">{error}</div>}<button className="primary full" disabled={working} onClick={send}><Send/> {working ? 'Waiting for Mainnet…' : 'Review, sign and send'}</button></ModalShell>
}

function CardSection() {
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [message, setMessage] = useState(''); const [working, setWorking] = useState(false)
  async function join(event: React.FormEvent) {
    event.preventDefault(); setWorking(true); setMessage('')
    try {
      const response = await fetch(`${pinnedWalletApi(window.PDAO_CONFIG.apiUrl)}/v1/early-access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name, source: 'pdao-wallet-card' }) })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || 'Registration failed')
      setMessage('You are registered for PDAO Card early access.'); setEmail(''); setName('')
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : 'Registration failed') } finally { setWorking(false) }
  }
  return <section className="card-section" id="card"><div className="card-copy"><span>PDAO CARD</span><h2>Spend from your<br/>private financial OS.</h2><p>Register for early access to card availability, supported regions and issuer onboarding. The card shown is a concept and has not been issued.</p><form onSubmit={join}><input required placeholder="Full name" value={name} onChange={(event) => setName(event.target.value)}/><input required type="email" placeholder="Email address" value={email} onChange={(event) => setEmail(event.target.value)}/><button className="primary" disabled={working}>{working ? 'Registering…' : 'Join early access'} <ArrowRight/></button></form>{message && <div className="form-message">{message}</div>}</div><div className="pdao-card"><div className="card-brand"><span className="logo-tile">PDAO</span><div><b>PrivateDAO</b><small>PDAO WALLET</small></div></div><div className="card-chip"><i/><i/><i/><i/></div><div className="contactless">)))</div><strong>VISA</strong><footer>CONCEPT DESIGN · NOT ISSUED</footer></div></section>
}
