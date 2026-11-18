/**
 * AppShell — top-level layout with sidebar nav + section routing.
 * Wraps existing components (AgentExchange, TradingBots, Markets, AskPDAO)
 * and adds new sections (Portfolio, Payments).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { JsonRpcProvider, parseEther } from 'ethers'
import type { User } from '@auth0/auth0-spa-js'
import {
  ArrowLeft, Check, Copy, Download, Fingerprint,
  KeyRound, LogIn, LogOut, Plus, QrCode, RefreshCw, Send, Trash2, X
} from 'lucide-react'
import { backupPasskeyWallet, createEncryptedWallet, exportSecrets, getSigningKeys, parseBundle, recoverPasskeyWallet, unlockWallet } from './crypto'
import { listWallets, removeWallet, saveWallet } from './db'
import { getIdentity, initAuth, login, logout } from './auth'
import type { Balances, WalletRecord } from './types'
import Nav, { type Section } from './Nav'
import Portfolio from './Portfolio'
import Payments from './Payments'
import AgentExchange from './AgentExchange'
import TradingBots from './TradingBots'
import Markets from './Markets'
import AskPDAO from './AskPDAO'
import ConnectedWallets from './ConnectedWallets'
import SolanaSwap from './SolanaSwap'
import { pinnedWalletApi, pinnedSolanaRpc, pinnedEthereumRpc } from './trustedEndpoints'
import './design-system.css'
import './NavStyles.css'
import './Payments.css'
import './Portfolio.css'
import './ConsumerShell.css'
import './styles.css'
import './extra.css'

type Modal = 'create' | 'import' | 'export' | 'send' | 'receive' | 'swap' | 'login' | null

function short(a: string) { return `${a.slice(0,6)}…${a.slice(-5)}` }
function copy(v: string) { return navigator.clipboard.writeText(v) }

const SECTION_TITLES: Record<Section, string> = {
  portfolio: 'Portfolio',
  exchange: 'Agent Exchange',
  payments: 'Payments',
  bots: 'Trading Bots',
  markets: 'Markets',
  ask: 'Ask PDAO',
}

export default function AppShell() {
  const [section, setSection] = useState<Section>('portfolio')
  const [authReady, setAuthReady] = useState(false)
  const [user, setUser] = useState<User>()
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [balances, setBalances] = useState<Record<string, Balances>>({})
  const [modal, setModal] = useState<Modal>(null)
  const [externalSwapAddress, setExternalSwapAddress] = useState('')
  const [notice, setNotice] = useState('')
  const [prices, setPrices] = useState({ ethereum: 0, solana: 0 })
  const selected = useMemo(() => wallets.find(w => w.id === selectedId) || wallets[0], [wallets, selectedId])

  const reloadWallets = useCallback(async () => {
    const vals = await listWallets()
    setWallets(vals)
    if (!selectedId && vals[0]) setSelectedId(vals[0].id)
  }, [selectedId])

  useEffect(() => {
    reloadWallets()
    if (!window.PDAO_CONFIG.auth0Enabled) { setAuthReady(true); return }
    initAuth().then(async () => {
      const id = await getIdentity(); setUser(id.user); setAuthReady(true)
    }).catch(() => { setNotice('Sign-in service temporarily unavailable.'); setAuthReady(true) })
  }, [])

  useEffect(() => {
    fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum,solana&vs_currencies=usd')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => setPrices({ ethereum: d.ethereum.usd, solana: d.solana.usd }))
      .catch(() => {})
  }, [])

  const balance = selected ? balances[selected.id] : undefined

  const refreshBalances = useCallback(async () => {
    if (!selected) return
    setBalances(c => ({ ...c, [selected.id]: { loading: true } }))
    const [solana, ethereum] = await Promise.allSettled([
      new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
        .getBalance(new PublicKey(selected.solanaAddress)),
      new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc))
        .getBalance(selected.ethereumAddress),
    ])
    const errors = [solana, ethereum].filter(x => x.status === 'rejected')
    setBalances(c => ({ ...c, [selected.id]: {
      loading: false,
      sol: solana.status === 'fulfilled' ? (solana.value / LAMPORTS_PER_SOL).toFixed(4) : undefined,
      eth: ethereum.status === 'fulfilled' ? (parseFloat(ethereum.value.toString()) / 1e18).toFixed(6) : undefined,
      error: errors.length ? 'Some RPC calls failed — check connection' : undefined,
    }}))
  }, [selected])

  useEffect(() => { if (selected) refreshBalances() }, [selected?.id])

  const portfolio = useMemo(() => {
    const s = balance?.sol ? parseFloat(balance.sol) * prices.solana : 0
    const e = balance?.eth ? parseFloat(balance.eth) * prices.ethereum : 0
    return s + e
  }, [balance, prices])

  // Wallet modals helpers
  const [passphrase, setPassphrase] = useState('')
  const [passphraseError, setPassphraseError] = useState('')
  const [sendNetwork, setSendNetwork] = useState<'solana'|'ethereum'>('solana')
  const [sendTo, setSendTo] = useState('')
  const [sendAmount, setSendAmount] = useState('')
  const [sendDone, setSendDone] = useState('')

  async function doCreate(e: React.FormEvent) {
    e.preventDefault()
    const form = e.target as HTMLFormElement
    const label = (form.elements.namedItem('label') as HTMLInputElement).value.trim() || 'My Wallet'
    const pp = (form.elements.namedItem('pp') as HTMLInputElement).value
    if (!pp) { setPassphraseError('Enter a passphrase'); return }
    setPassphraseError('')
    const result = await createEncryptedWallet({ label, mode: 'independent', secret: pp, ownerSub: user?.sub })
    await saveWallet(result.record)
    await reloadWallets()
    setSelectedId(result.record.id)
    if (window.PDAO_CONFIG.apiUrl) {
      await backupPasskeyWallet(window.PDAO_CONFIG.apiUrl, result.record).catch(() => {})
    }
    setModal(null)
  }

  async function doImport(e: React.FormEvent) {
    e.preventDefault()
    const form = e.target as HTMLFormElement
    const bundle = (form.elements.namedItem('bundle') as HTMLTextAreaElement).value.trim()
    const pp = (form.elements.namedItem('pp') as HTMLInputElement).value
    setPassphraseError('')
    try {
      const parsed = parseBundle(bundle)
      await unlockWallet(parsed, pp) // just verify password
      await saveWallet(parsed)
      await reloadWallets()
      setSelectedId(parsed.id)
      setModal(null)
    } catch { setPassphraseError('Invalid bundle or passphrase') }
  }

  async function doSend() {
    if (!selected) return
    const vault = await unlockWallet(selected, passphrase)
    const keys = getSigningKeys(vault.mnemonic)
    if (sendNetwork === 'solana') {
      const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const destination = new PublicKey(sendTo)
      const tx = new Transaction().add(SystemProgram.transfer({
        fromPubkey: new PublicKey(selected.solanaAddress),
        toPubkey: destination,
        lamports: parseFloat(sendAmount) * LAMPORTS_PER_SOL,
      }))
      tx.feePayer = new PublicKey(selected.solanaAddress)
      tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash
      tx.sign(keys.solana)
      const sig = await connection.sendRawTransaction(tx.serialize())
      await connection.confirmTransaction(sig, 'confirmed')
      setSendDone(`Confirmed: ${sig}`)
    } else {
      const signer = keys.evm.connect(new JsonRpcProvider(pinnedEthereumRpc(window.PDAO_CONFIG.ethereumRpc)))
      const tx = await signer.sendTransaction({ to: sendTo, value: parseEther(sendAmount) })
      await tx.wait()
      setSendDone(`Confirmed: ${tx.hash}`)
    }
    await refreshBalances()
  }

  async function deleteSelected() {
    if (!selected || !confirm(`Remove ${selected.label}?`)) return
    await removeWallet(selected.id)
    await reloadWallets()
    setSelectedId('')
  }

  function ModalShell({ title, subtitle, close, children }: { title:string; subtitle?:string; close:()=>void; children:React.ReactNode }) {
    return (
      <div className="modal-bg" onClick={e => { if (e.target === e.currentTarget) close() }}>
        <div className="modal-box">
          <div className="modal-head">
            <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
            <button onClick={close}><X size={18}/></button>
          </div>
          {children}
        </div>
      </div>
    )
  }

  const walletSummary = { sol: balance?.sol ? parseFloat(balance.sol) : undefined, eth: balance?.eth ? parseFloat(balance.eth) : undefined, estimatedUsd: portfolio }

  return (
    <div className="app-shell">
      <Nav active={section} onChange={setSection}/>

      <div className="app-main">
        {/* Top bar */}
        <div className="app-topbar">
          <span className="topbar-title">{SECTION_TITLES[section]}</span>
          <div className="topbar-actions">
            {wallets.length > 0 && (
              <div className="topbar-wallet-select">
                <select value={selectedId} onChange={e => setSelectedId(e.target.value)}>
                  {wallets.map(w => <option key={w.id} value={w.id}>{w.label} — {w.solanaAddress.slice(0,6)}…</option>)}
                </select>
              </div>
            )}
            <span className="topbar-network">MAINNET</span>
            {authReady && !user && window.PDAO_CONFIG.auth0Enabled && (
              <button className="topbar-sign-in" onClick={() => setModal('login')}>
                <LogIn size={14}/> Sign in
              </button>
            )}
            {user && (
              <div className="topbar-user" onClick={() => logout()}>
                <div className="topbar-avatar">{(user.name || user.email || 'P')[0].toUpperCase()}</div>
                <span className="topbar-user-name">{user.name || user.email}</span>
              </div>
            )}
          </div>
        </div>

        {notice && (
          <div className="app-notice">
            {notice}
            <button onClick={() => setNotice('')}><X size={14}/></button>
          </div>
        )}

        {/* Section routing */}
        {section === 'portfolio' && (
          <div className="section-layout">
            {/* Wallet mini-panel */}
            <div className="wallet-mini-panel">
              {!selected ? (
                <div className="wallet-mini-create">
                  <b>No wallet yet</b>
                  <button onClick={() => setModal('create')}><Plus size={14}/> Create wallet</button>
                  <button onClick={() => setModal('import')}><Download size={14}/> Import wallet</button>
                </div>
              ) : (
                <div className="wallet-mini-info">
                  <div className="wallet-mini-head">
                    <b>{selected.label}</b>
                    <div className="wallet-mini-actions">
                      <button onClick={() => { setModal('create') }}><Plus size={14}/></button>
                      <button onClick={refreshBalances}><RefreshCw size={14} className={balance?.loading ? 'spin' : ''}/></button>
                    </div>
                  </div>
                  <div className="wallet-mini-addrs">
                    <span><label>SOL</label><code onClick={() => copy(selected.solanaAddress)}>{short(selected.solanaAddress)}</code><Copy size={10}/></span>
                    <span><label>ETH</label><code onClick={() => copy(selected.ethereumAddress)}>{short(selected.ethereumAddress)}</code><Copy size={10}/></span>
                  </div>
                  <div className="wallet-mini-balances">
                    <span>{balance?.sol ?? '—'} SOL</span>
                    <span>{balance?.eth ?? '—'} ETH</span>
                  </div>
                  <div className="wallet-mini-btns">
                    <button onClick={() => setModal('send')}><Send size={12}/> Send</button>
                    <button onClick={() => setModal('receive')}><QrCode size={12}/> Receive</button>
                    <button onClick={() => setModal('swap')}><RefreshCw size={12}/> Swap</button>
                    <button onClick={() => setModal('export')}><KeyRound size={12}/> Export</button>
                    <button className="danger" onClick={deleteSelected}><Trash2 size={12}/></button>
                  </div>
                </div>
              )}
            </div>
            <Portfolio wallet={selected} prices={prices} onSwap={() => setModal('swap')} onSend={() => setModal('send')} onReceive={() => setModal('receive')}/>
            <ConnectedWallets
              notify={setNotice}
              onTradeSolana={addr => { setExternalSwapAddress(addr); setModal('swap') }}
            />
          </div>
        )}

        {section === 'exchange' && (
          <div className="section-pad">
            <AgentExchange payer={selected?.solanaAddress} wallet={selected}/>
          </div>
        )}

        {section === 'payments' && (
          <Payments
            wallets={wallets}
            selected={selected}
            onSelectWallet={setSelectedId}
            user={user}
          />
        )}

        {section === 'bots' && (
          <div className="section-pad">
            <TradingBots wallet={selected} onManualTrade={() => setModal('swap')}/>
          </div>
        )}

        {section === 'markets' && (
          <div className="section-pad">
            <Markets onTrade={() => setModal('swap')}/>
          </div>
        )}

        {section === 'ask' && (
          <div className="section-pad">
            <AskPDAO walletSummary={walletSummary}/>
          </div>
        )}
      </div>

      {/* Modals */}
      {modal === 'login' && (
        <ModalShell title="Welcome" subtitle="Social identity never controls your wallet keys." close={() => setModal(null)}>
          <div className="social-stack">
            <button onClick={() => login('google-oauth2', 'signup')}><b className="google">G</b> Continue with Google</button>
            <button onClick={() => login(undefined, 'signup')}><b>@</b> Continue with email</button>
            <button onClick={() => login(window.PDAO_CONFIG.xConnection, 'signup')}><b>𝕏</b> Continue with X</button>
          </div>
          <div className="divider"><i/> OR <i/></div>
          <button className="passkey-login" onClick={() => setModal(null)}><Fingerprint/> Use wallet without an account</button>
        </ModalShell>
      )}

      {modal === 'create' && (
        <ModalShell title="Create wallet" close={() => setModal(null)}>
          <form onSubmit={doCreate} className="wallet-form">
            <label>Label<input name="label" placeholder="My Wallet" defaultValue="My Wallet"/></label>
            <label>Passphrase<input name="pp" type="password" placeholder="Strong passphrase" required value={passphrase} onChange={e => setPassphrase(e.target.value)}/></label>
            {passphraseError && <span className="form-error">{passphraseError}</span>}
            <button type="submit" className="primary">Create wallet</button>
          </form>
        </ModalShell>
      )}

      {modal === 'import' && (
        <ModalShell title="Import wallet" close={() => setModal(null)}>
          <form onSubmit={doImport} className="wallet-form">
            <label>Backup bundle<textarea name="bundle" rows={4} placeholder="Paste your encrypted backup bundle"/></label>
            <label>Passphrase<input name="pp" type="password" placeholder="Passphrase" required/></label>
            {passphraseError && <span className="form-error">{passphraseError}</span>}
            <button type="submit" className="primary">Import wallet</button>
          </form>
        </ModalShell>
      )}

      {modal === 'send' && selected && (
        <ModalShell title="Send" close={() => { setModal(null); setSendDone('') }}>
          {!sendDone ? (
            <div className="wallet-form">
              <div className="network-tabs">
                <button className={sendNetwork==='solana'?'active':''} onClick={() => setSendNetwork('solana')}>Solana</button>
                <button className={sendNetwork==='ethereum'?'active':''} onClick={() => setSendNetwork('ethereum')}>Ethereum</button>
              </div>
              <label>To<input value={sendTo} onChange={e => setSendTo(e.target.value)} placeholder="Address"/></label>
              <label>Amount<input value={sendAmount} onChange={e => setSendAmount(e.target.value)} placeholder={sendNetwork === 'solana' ? 'SOL' : 'ETH'} type="number" step="any"/></label>
              <label>Passphrase<input type="password" value={passphrase} onChange={e => setPassphrase(e.target.value)} placeholder="Wallet passphrase"/></label>
              <button className="primary" onClick={doSend}>Send</button>
            </div>
          ) : (
            <div className="send-success">
              <Check size={32} color="#4ade80"/>
              <b>Transaction confirmed</b>
              <code>{sendDone.slice(0, 60)}...</code>
            </div>
          )}
        </ModalShell>
      )}

      {modal === 'receive' && selected && (
        <ModalShell title="Receive" close={() => setModal(null)}>
          <div className="receive-addrs">
            <div><label>Solana</label><code onClick={() => copy(selected.solanaAddress)}>{selected.solanaAddress}</code><button onClick={() => copy(selected.solanaAddress)}><Copy size={14}/></button></div>
            <div><label>Ethereum / EVM</label><code onClick={() => copy(selected.ethereumAddress)}>{selected.ethereumAddress}</code><button onClick={() => copy(selected.ethereumAddress)}><Copy size={14}/></button></div>
          </div>
        </ModalShell>
      )}

      {modal === 'export' && selected && (
        <ModalShell title="Export secrets" close={() => setModal(null)}>
          <div className="wallet-form">
            <label>Passphrase<input type="password" value={passphrase} onChange={e => setPassphrase(e.target.value)} placeholder="Wallet passphrase"/></label>
            <button className="primary" onClick={async () => {
              const vault = await unlockWallet(selected, passphrase)
              const secrets = exportSecrets(vault.mnemonic)
              const lines = [`Phrase: ${secrets.phrase}`, `ETH key: ${secrets.ethereumPrivateKey}`]
              setNotice(lines.join('\n'))
              setModal(null)
            }}>Reveal secrets</button>
          </div>
        </ModalShell>
      )}

      {modal === 'swap' && (
        <ModalShell title="Swap" close={() => { setModal(null); setExternalSwapAddress('') }}>
          <SolanaSwap externalAddress={externalSwapAddress} wallet={selected} close={() => setModal(null)} done={msg => { setNotice(msg); setModal(null) }}/>
        </ModalShell>
      )}
    </div>
  )
}
