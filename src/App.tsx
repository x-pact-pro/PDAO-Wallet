import { useCallback, useEffect, useMemo, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { JsonRpcProvider, parseEther } from 'ethers'
import {
  ArrowRightLeft, Bot, CheckCircle2, ChevronRight, Copy, Download, ExternalLink,
  Fingerprint, Globe2, KeyRound, LockKeyhole, LogIn, LogOut, Plus, RefreshCw,
  Send, ShieldCheck, Sparkles, Trash2, UserRound, WalletCards, X,
} from 'lucide-react'
import { createEncryptedWallet, exportBundle, getSigningKeys, parseBundle, unlockWallet } from './crypto'
import { listWallets, removeWallet, saveWallet } from './db'
import { getIdentity, initAuth, login, logout } from './auth'
import type { Balances, WalletMode, WalletRecord } from './types'
import type { User } from '@auth0/auth0-spa-js'

type Modal = 'create' | 'import' | 'send' | 'recovery' | null
type Network = 'solana' | 'ethereum'

function short(address: string) { return `${address.slice(0, 6)}…${address.slice(-5)}` }
function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  link.click(); URL.revokeObjectURL(url)
}

export default function App() {
  const [authReady, setAuthReady] = useState(false)
  const [user, setUser] = useState<User>()
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [balances, setBalances] = useState<Record<string, Balances>>({})
  const [modal, setModal] = useState<Modal>(null)
  const [notice, setNotice] = useState('')
  const [prices, setPrices] = useState({ ethereum: 0, solana: 0, pdao: 0 })
  const [agentCount, setAgentCount] = useState<number | null>(null)
  const selected = useMemo(() => wallets.find((w) => w.id === selectedId) || wallets[0], [wallets, selectedId])

  const reloadWallets = useCallback(async () => {
    const values = await listWallets(); setWallets(values)
    if (!selectedId && values[0]) setSelectedId(values[0].id)
  }, [selectedId])

  useEffect(() => {
    if (!window.PDAO_CONFIG.auth0Enabled) { setAuthReady(true); return }
    initAuth().then(async () => {
      const identity = await getIdentity(); setUser(identity.user); setAuthReady(true)
    }).catch((error) => { setNotice(`Auth0 configuration error: ${error.message}`); setAuthReady(true) })
    reloadWallets()
  }, [])

  useEffect(() => {
    fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum,solana&vs_currencies=usd')
      .then((r) => r.ok ? r.json() : Promise.reject()).then((d) => setPrices((p) => ({ ...p, ethereum: d.ethereum.usd, solana: d.solana.usd }))).catch(() => {})
    fetch(window.PDAO_CONFIG.agentExchangeUrl).then((r) => r.ok ? r.json() : Promise.reject()).then((d) => setAgentCount(Array.isArray(d) ? d.length : d.services?.length ?? null)).catch(() => {})
  }, [])

  const refreshBalances = useCallback(async () => {
    if (!selected) return
    setBalances((b) => ({ ...b, [selected.id]: { ...b[selected.id], loading: true } }))
    const [solResult, ethResult] = await Promise.allSettled([
        new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed').getBalance(new PublicKey(selected.solanaAddress)),
        new JsonRpcProvider(window.PDAO_CONFIG.ethereumRpc).getBalance(selected.ethereumAddress),
      ])
    const errors = [solResult, ethResult].filter((result) => result.status === 'rejected').map((result) => result.status === 'rejected' ? result.reason?.message || 'RPC unavailable' : '')
    setBalances((b) => ({ ...b, [selected.id]: {
      loading: false,
      sol: solResult.status === 'fulfilled' ? (solResult.value / LAMPORTS_PER_SOL).toFixed(6) : undefined,
      eth: ethResult.status === 'fulfilled' ? (Number(ethResult.value) / 1e18).toFixed(6) : undefined,
      error: errors.length ? errors.join(' · ') : undefined,
    } }))
  }, [selected])

  useEffect(() => { refreshBalances() }, [refreshBalances])
  const balance = selected ? balances[selected.id] : undefined
  const portfolioUsd = Number(balance?.eth || 0) * prices.ethereum + Number(balance?.sol || 0) * prices.solana

  async function deleteSelected() {
    if (!selected || !confirm(`Remove ${selected.label} from this browser? This does not delete blockchain assets.`)) return
    await removeWallet(selected.id); setSelectedId(''); await reloadWallets()
  }

  return <div className="app-shell">
    <header>
      <div className="brand"><img src="/pdao-logo.png" alt="PrivateDAO"/><div><b>PDAO Wallet</b><small>PRIVACY BY DESIGN</small></div></div>
      <nav><a href="#wallet">Wallet</a><a href="#exchange">Exchange</a><a href="#privatepay">PrivatePAY</a><a href="#security">Security</a></nav>
      <div className="header-actions">
        <span className="mainnet-pill"><i/> MAINNET</span>
        {user ? <button className="ghost" onClick={() => logout()}><LogOut size={16}/> Sign out</button> : <button className="primary" disabled={!authReady || !window.PDAO_CONFIG.auth0Enabled} onClick={() => login()}><LogIn size={16}/> {window.PDAO_CONFIG.auth0Enabled ? 'Sign in' : 'Auth0 setup'}</button>}
      </div>
    </header>

    {notice && <div className="notice"><span>{notice}</span><button onClick={() => setNotice('')}><X size={16}/></button></div>}

    <main>
      <section className="hero" id="wallet">
        <div className="hero-copy">
          <span className="eyebrow"><Sparkles size={14}/> DUAL-MODE SELF-CUSTODY</span>
          <h1>One wallet platform.<br/><em>Two ownership experiences.</em></h1>
          <p>Account-linked recovery and independent self-custody in one private command center. Keys are created and used on your device.</p>
          <div className="hero-buttons">
            <button className="primary large" onClick={() => setModal('create')}><Plus size={18}/> Create wallet</button>
            <button className="secondary large" onClick={() => setModal('import')}><Download size={18}/> Recover / import</button>
          </div>
          <div className="trust-row"><span><ShieldCheck/> Local signing</span><span><Fingerprint/> Auth0 identity</span><span><Globe2/> Real Mainnet data</span></div>
        </div>
        <div className="identity-card">
          <div className="card-glow"/>
          <div className="card-top"><img src="/pdao-logo.png"/><span>PDAO // IDENTITY</span><Fingerprint/></div>
          <div className="identity-chip"><span>AUTHENTICATION</span><b>{user ? 'VERIFIED' : 'NOT CONNECTED'}</b></div>
          <div className="identity-name">{user?.name || 'Private by default'}</div>
          <div className="identity-email">{user?.email || 'Sign in for account-linked recovery'}</div>
          <div className="card-foot"><span>AUTH0 PROTECTED</span><span>KEYS: USER CONTROLLED</span></div>
        </div>
      </section>

      <section className="command-grid">
        <aside className="wallet-list panel">
          <div className="panel-title"><div><small>ACCOUNT CENTER</small><h2>Wallets</h2></div><button className="icon" onClick={() => setModal('create')}><Plus/></button></div>
          {wallets.length === 0 ? <div className="empty"><WalletCards/><b>No wallet in this browser</b><span>Create or import an encrypted vault.</span></div> : wallets.map((wallet) =>
            <button key={wallet.id} className={`wallet-row ${selected?.id === wallet.id ? 'active' : ''}`} onClick={() => setSelectedId(wallet.id)}>
              <span className={`wallet-icon ${wallet.mode}`}><WalletCards/></span><span><b>{wallet.label}</b><small>{wallet.mode === 'account' ? 'Account-linked' : 'Independent'} · {short(wallet.ethereumAddress)}</small></span><ChevronRight/>
            </button>)}
          <div className="custody-note"><LockKeyhole/><p><b>Who stores the keys?</b><br/>Only ciphertext is stored in this browser. Auth0 never receives a wallet key.</p></div>
        </aside>

        <section className="portfolio panel">
          <div className="panel-title"><div><small>LIVE PORTFOLIO</small><h2>{selected?.label || 'No wallet selected'}</h2></div>{selected && <button className="icon" onClick={refreshBalances}><RefreshCw className={balance?.loading ? 'spin' : ''}/></button>}</div>
          {selected ? <>
            <div className="total"><small>ESTIMATED VALUE</small><strong>${portfolioUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong><span>Live Mainnet balances · USD estimate</span></div>
            {balance?.error && <div className="rpc-error">RPC unavailable — no balance is being guessed. {balance.error}</div>}
            <div className="assets">
              <div className="asset"><span className="coin eth">Ξ</span><div><b>Ethereum</b><small>{short(selected.ethereumAddress)}</small></div><div className="asset-value"><b>{balance?.loading ? '—' : balance?.eth ?? '—'} ETH</b><small>${prices.ethereum.toLocaleString()} / ETH</small></div></div>
              <div className="asset"><span className="coin sol">S</span><div><b>Solana</b><small>{short(selected.solanaAddress)}</small></div><div className="asset-value"><b>{balance?.loading ? '—' : balance?.sol ?? '—'} SOL</b><small>${prices.solana.toLocaleString()} / SOL</small></div></div>
            </div>
            <div className="wallet-actions">
              <button className="primary" onClick={() => setModal('send')}><Send/> Send on-chain</button>
              <button className="secondary" onClick={() => { navigator.clipboard.writeText(selected.ethereumAddress); setNotice('Ethereum address copied') }}><Copy/> Copy address</button>
              <button className="secondary" onClick={() => download(`${selected.label.replace(/\s/g, '-')}.pdao.json`, exportBundle(selected))}><Download/> Encrypted backup</button>
              <button className="danger" onClick={deleteSelected}><Trash2/></button>
            </div>
          </> : <div className="empty large"><KeyRound/><b>Choose your ownership mode</b><span>Create an account-linked wallet or stay fully independent.</span><button className="primary" onClick={() => setModal('create')}>Get started</button></div>}
        </section>
      </section>

      <section className="services" id="exchange">
        <div className="section-head"><div><small>CONNECTED ECOSYSTEM</small><h2>Trade, verify, automate.</h2></div><span className="live-label"><i/> Live services, explicit handoffs</span></div>
        <div className="service-grid">
          <a className="service-card blue" href="https://agents.privatedao.org" target="_blank"><Bot/><small>AGENT EXCHANGE</small><h3>{agentCount ?? 27} specialist services</h3><p>Verification, intelligence, risk and automation with auditable service boundaries.</p><span>Open marketplace <ExternalLink/></span></a>
          <div className="service-card violet"><ArrowRightLeft/><small>CROSS-NETWORK</small><h3>Mainnet portfolio</h3><p>Ethereum and Solana balances are read directly from public Mainnet RPC endpoints. Swap routing remains an explicit external handoff in this beta.</p><span>Live reads · No simulated fills</span></div>
          <div className="service-card gold" id="privatepay"><Sparkles/><small>PRIVATEPAY x402</small><h3>Machine-native payments</h3><p>HTTP 402 discovery, verifiable receipts and agent-to-service settlement. Payment execution activates only when a provider returns a valid quote.</p><span>Production rail integration in progress</span></div>
        </div>
      </section>

      <section className="security" id="security">
        <div><small>SECURITY MODEL</small><h2>Authentication is not custody.</h2><p>Auth0 proves who may enter the account. Your recovery secret decrypts the local wallet vault. Both checks are required for an account-linked wallet.</p></div>
        <div className="security-steps"><span><b>01</b>Auth0 identity</span><span><b>02</b>User recovery secret</span><span><b>03</b>Local decryption</span><span><b>04</b>Local transaction signature</span></div>
      </section>
    </main>
    <footer><span>© 2026 PrivateDAO</span><b>PDAO Wallet — Privacy by Design.</b><span>Beta · Mainnet data</span></footer>

    {modal === 'create' && <CreateModal user={user} onClose={() => setModal(null)} onCreated={async () => { await reloadWallets(); setModal(null); setNotice('Encrypted wallet created locally') }}/>} 
    {modal === 'import' && <ImportModal user={user} onClose={() => setModal(null)} onImported={async () => { await reloadWallets(); setModal(null); setNotice('Wallet recovered with original addresses') }}/>} 
    {modal === 'send' && selected && <SendModal wallet={selected} onClose={() => setModal(null)} onSent={(msg) => { setModal(null); setNotice(msg); refreshBalances() }}/>} 
  </div>
}

function ModalShell({ title, subtitle, close, children }: { title: string, subtitle: string, close: () => void, children: React.ReactNode }) {
  return <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}><div className="modal"><button className="modal-x" onClick={close}><X/></button><small>PDAO SECURE FLOW</small><h2>{title}</h2><p>{subtitle}</p>{children}</div></div>
}

function CreateModal({ user, onClose, onCreated }: { user?: User, onClose: () => void, onCreated: () => void }) {
  const [mode, setMode] = useState<WalletMode>(user ? 'account' : 'independent')
  const [label, setLabel] = useState('Primary Wallet')
  const [secret, setSecret] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [mnemonic, setMnemonic] = useState('')
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  async function create() {
    setError('')
    if (mode === 'account' && !user?.sub) return setError('Sign in with Auth0 before creating an account-linked wallet.')
    if (secret !== confirmation) return setError('Recovery secrets do not match.')
    try {
      setWorking(true)
      const result = await createEncryptedWallet({ label, mode, secret, ownerSub: mode === 'account' ? user!.sub : undefined })
      await saveWallet(result.record); setMnemonic(result.mnemonic)
    } catch (e) { setError(e instanceof Error ? e.message : 'Creation failed') } finally { setWorking(false) }
  }
  if (mnemonic) return <ModalShell title="Secure your recovery phrase" subtitle="This is shown once. Store it offline. Never share it with PrivateDAO, Auth0, or support." close={onClose}><div className="mnemonic">{mnemonic}</div><label className="check"><input type="checkbox" id="saved" checked={saved} onChange={(e) => setSaved(e.target.checked)}/> I saved this phrase and my separate recovery secret.</label><button className="primary full" disabled={!saved} onClick={onCreated}>I have secured it</button></ModalShell>
  return <ModalShell title="Create a wallet" subtitle="Choose the relationship between identity and wallet recovery." close={onClose}>
    <div className="mode-grid"><button className={mode === 'account' ? 'active' : ''} disabled={!user} onClick={() => setMode('account')}><UserRound/><b>Account-linked</b><span>Requires Auth0 identity + your recovery secret</span></button><button className={mode === 'independent' ? 'active' : ''} onClick={() => setMode('independent')}><KeyRound/><b>Independent</b><span>No registration. You own all recovery material.</span></button></div>
    {!user && <div className="auth-hint"><Fingerprint/> Sign in first to enable account-linked mode. Independent mode is available now.</div>}
    <label>Wallet name<input value={label} onChange={(e) => setLabel(e.target.value)} autoComplete="off"/></label>
    <label>Recovery secret<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder="12+ characters, known only to you"/></label>
    <label>Confirm recovery secret<input type="password" value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="new-password"/></label>
    {error && <div className="form-error">{error}</div>}
    <button className="primary full" disabled={working} onClick={create}>{working ? 'Encrypting locally…' : 'Generate locally'} <ChevronRight/></button>
  </ModalShell>
}

function ImportModal({ user, onClose, onImported }: { user?: User, onClose: () => void, onImported: () => void }) {
  const [tab, setTab] = useState<'backup' | 'phrase'>('backup')
  const [text, setText] = useState(''); const [secret, setSecret] = useState(''); const [label, setLabel] = useState('Recovered Wallet'); const [error, setError] = useState('')
  async function restore() {
    try {
      if (tab === 'backup') {
        const record = parseBundle(text); await unlockWallet(record, secret)
        if (record.mode === 'account' && record.ownerSub !== user?.sub) throw new Error('Sign in to the Auth0 identity linked to this backup.')
        await saveWallet(record)
      } else {
        const result = await createEncryptedWallet({ label, mode: user ? 'account' : 'independent', ownerSub: user?.sub, secret, mnemonic: text })
        await saveWallet(result.record)
      }
      onImported()
    } catch (e) { setError(e instanceof Error ? e.message : 'Recovery failed') }
  }
  return <ModalShell title="Recover or import" subtitle="All decryption and phrase processing happens inside this browser." close={onClose}>
    <div className="tabs"><button className={tab === 'backup' ? 'active' : ''} onClick={() => setTab('backup')}>Encrypted backup</button><button className={tab === 'phrase' ? 'active' : ''} onClick={() => setTab('phrase')}>Recovery phrase</button></div>
    {tab === 'phrase' && <label>Wallet name<input value={label} onChange={(e) => setLabel(e.target.value)}/></label>}
    <label>{tab === 'backup' ? 'Paste .pdao.json content' : 'BIP-39 recovery phrase'}<textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}/></label>
    <label>{tab === 'backup' ? 'Backup recovery secret' : 'New recovery secret'}<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off"/></label>
    {error && <div className="form-error">{error}</div>}<button className="primary full" onClick={restore}><ShieldCheck/> Verify and restore</button>
  </ModalShell>
}

function SendModal({ wallet, onClose, onSent }: { wallet: WalletRecord, onClose: () => void, onSent: (msg: string) => void }) {
  const [network, setNetwork] = useState<Network>('solana'); const [to, setTo] = useState(''); const [amount, setAmount] = useState(''); const [secret, setSecret] = useState(''); const [confirmed, setConfirmed] = useState(false); const [error, setError] = useState(''); const [working, setWorking] = useState(false)
  async function send() {
    if (!confirmed) return setError('Confirm the Mainnet transaction details first.')
    try {
      setWorking(true); setError('')
      const payload = await unlockWallet(wallet, secret); const keys = getSigningKeys(payload.mnemonic)
      if (network === 'solana') {
        const connection = new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed')
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: keys.solana.publicKey, toPubkey: new PublicKey(to), lamports: Math.round(Number(amount) * LAMPORTS_PER_SOL) }))
        tx.feePayer = keys.solana.publicKey; tx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash; tx.sign(keys.solana)
        const signature = await connection.sendRawTransaction(tx.serialize()); await connection.confirmTransaction(signature, 'confirmed')
        onSent(`Confirmed on Solana Mainnet: ${signature}`)
      } else {
        const provider = new JsonRpcProvider(window.PDAO_CONFIG.ethereumRpc); const signer = keys.evm.connect(provider)
        const tx = await signer.sendTransaction({ to, value: parseEther(amount) }); const receipt = await tx.wait()
        onSent(`Confirmed on Ethereum Mainnet: ${receipt?.hash || tx.hash}`)
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Transaction failed') } finally { setWorking(false) }
  }
  return <ModalShell title="Send on Mainnet" subtitle="The transaction is signed locally after your explicit confirmation. It cannot be reversed." close={onClose}>
    <div className="tabs"><button className={network === 'solana' ? 'active' : ''} onClick={() => setNetwork('solana')}>Solana</button><button className={network === 'ethereum' ? 'active' : ''} onClick={() => setNetwork('ethereum')}>Ethereum</button></div>
    <div className="tx-warning"><Globe2/> Real {network === 'solana' ? 'Solana' : 'Ethereum'} Mainnet transaction</div>
    <label>Recipient address<input value={to} onChange={(e) => setTo(e.target.value.trim())}/></label><label>Amount ({network === 'solana' ? 'SOL' : 'ETH'})<input type="number" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)}/></label><label>Recovery secret<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off"/></label>
    <label className="check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)}/> I verified the network, recipient and amount.</label>
    {error && <div className="form-error">{error}</div>}<button className="primary full" disabled={working || !confirmed} onClick={send}>{working ? 'Broadcasting…' : 'Sign locally & broadcast'} <Send/></button>
  </ModalShell>
}
