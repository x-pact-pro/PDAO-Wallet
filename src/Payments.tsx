import './Payments.css'
import { useCallback, useEffect, useState } from 'react'
import {
  AlertCircle, ArrowLeftRight, ChevronDown, CreditCard, ExternalLink,
  Lock, QrCode, RefreshCw, Send, Shield, ShieldCheck, Sparkles, Users, X
} from 'lucide-react'
import type { WalletRecord } from './types'
import { inspectPrivatePayChallenge } from './privatepayValidation'
import { getAccessToken } from './auth'

type PayTab = 'payment' | 'swap' | 'shield' | 'request'
type SendDest = 'wallet' | 'shielded'

interface Props {
  wallets: WalletRecord[]
  selected?: WalletRecord
  onSelectWallet: (id: string) => void
  user?: { name?: string; email?: string }
}

const COMING_SOON_NETWORKS = ['Base', 'Robinhood', 'Ethereum', 'Tempo', 'BNB']

function ShieldedBalance() {
  return (
    <aside className="shielded-sidebar">
      <div className="shielded-sidebar-head">
        <Shield size={14}/>
        <span>Shielded Balance</span>
      </div>
      <div className="shielded-sidebar-row">
        <span className="usdc-icon">◎</span>
        <span className="usdc-label">USDC</span>
        <span className="usdc-amount">—</span>
      </div>
      <div className="shielded-sidebar-note">
        <AlertCircle size={12}/>
        <span>Shielded payments beta — security audit in progress</span>
      </div>
    </aside>
  )
}

function PaymentForm({ wallet, wallets, onSelectWallet }: {
  wallet?: WalletRecord
  wallets: WalletRecord[]
  onSelectWallet: (id: string) => void
}) {
  const [dest, setDest] = useState<SendDest>('wallet')
  const [token, setToken] = useState('USDC')
  const [amount, setAmount] = useState('')
  const [recipient, setRecipient] = useState('')
  const [shielded, setShielded] = useState(true)
  const [advanced, setAdvanced] = useState(false)
  const [memo, setMemo] = useState('')
  const [exactOut, setExactOut] = useState(false)
  const [gasless, setGasless] = useState(false)
  const [working, setWorking] = useState(false)
  const [status, setStatus] = useState('')

  const send = useCallback(async () => {
    if (!amount || !recipient) { setStatus('Enter amount and recipient'); return }
    setWorking(true); setStatus('')
    try {
      // PrivatePAY x402 path
      const token_access = await getAccessToken()
      const headers: Record<string,string> = { 'content-type': 'application/json' }
      if (token_access) headers['authorization'] = `Bearer ${token_access}`
      const r = await fetch('https://agents.privatedao.org/api/privatepay/x402', {
        method: 'POST', headers,
        body: JSON.stringify({
          payer: wallet?.solanaAddress,
          amount_base_units: String(Math.round(parseFloat(amount) * 1_000_000)),
          recipient,
          memo: memo || undefined,
          shielded,
        })
      })
      if (r.status === 402) {
        const ch = await r.json()
        const amount_units = String(Math.round(parseFloat(amount) * 1_000_000))
        const result = inspectPrivatePayChallenge(ch, amount_units, '')
        setStatus(result.paymentId ? '✓ Challenge ready — sign in wallet to complete' : '✗ Invalid challenge response')
      } else if (r.ok) {
        const data = await r.json()
        setStatus(`✓ Paid — receipt: ${String(data.receipt_id || '').slice(0,16)}...`)
      } else {
        setStatus(`Error: ${r.status}`)
      }
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Request failed')
    } finally { setWorking(false) }
  }, [amount, recipient, wallet, memo, shielded])

  return (
    <div className="pay-form">
      {/* Wallet selector */}
      {wallets.length > 1 && (
        <div className="pay-wallet-select">
          <Sparkles size={14}/>
          <select value={wallet?.id} onChange={e => onSelectWallet(e.target.value)}>
            {wallets.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select>
          <ChevronDown size={14}/>
        </div>
      )}

      {/* You send */}
      <div className="pay-card">
        <div className="pay-card-head">
          <span>You send</span>
          <div className="pay-dest-toggle">
            <button className={dest==='wallet'?'active':''} onClick={()=>setDest('wallet')}>Wallet</button>
            <button className={dest==='shielded'?'active':''} onClick={()=>setDest('shielded')}>Shielded</button>
          </div>
        </div>
        <div className="pay-token-row">
          <div className="pay-token-selector">
            <span className="usdc-icon">◎</span>
            <span>{token}</span>
            <ChevronDown size={14}/>
          </div>
          <input
            className="pay-amount-input"
            type="number"
            placeholder="0.00"
            value={amount}
            onChange={e => setAmount(e.target.value)}
          />
        </div>
        <div className="pay-balances">
          <span>Public: {wallet ? `${wallet.solanaAddress.slice(0,6)}...` : '—'}</span>
          <span className="separator">|</span>
          <span>Shielded: —</span>
        </div>
      </div>

      {/* Recipient */}
      <div className="pay-card">
        <div className="pay-card-head"><span>Recipient</span></div>
        <div className="pay-recipient-row">
          <Users size={16}/>
          <input
            placeholder="Solana address or .sol domain"
            value={recipient}
            onChange={e => setRecipient(e.target.value)}
          />
          <button className="pay-qr-btn" title="Scan QR"><QrCode size={16}/></button>
        </div>
        <div className="pay-dest-toggle full-width">
          <button className={dest==='wallet'?'active':''} onClick={()=>setDest('wallet')}>
            Wallet
          </button>
          <button className={dest==='shielded'?'active':''} onClick={()=>setDest('shielded')}>
            <Shield size={12}/> Shielded balance
          </button>
        </div>
      </div>

      {/* Shielded transfer toggle */}
      <div className="pay-card shielded-row">
        <div className="shielded-row-left">
          <ShieldCheck size={16}/>
          <div>
            <b>Shielded transfer</b>
            <small>1 split across 3 sec–30 sec</small>
          </div>
        </div>
        <div className="shielded-row-right">
          <div className="shielded-splits">
            {[1,2,4,1].map((n,i) => <span key={i} className={i===0?'active':''}>{n}</span>)}
          </div>
          <button
            className={`toggle-btn ${shielded ? 'on' : ''}`}
            onClick={() => setShielded(!shielded)}
          >
            <span/>
          </button>
        </div>
      </div>

      {/* Advanced */}
      <div className="pay-advanced">
        <button className="pay-advanced-toggle" onClick={()=>setAdvanced(!advanced)}>
          <ArrowLeftRight size={14}/>
          <span>Advanced</span>
          <ChevronDown size={14} className={advanced ? 'rotated' : ''}/>
        </button>
        {advanced && (
          <div className="pay-advanced-fields">
            <label>
              <span>Memo</span>
              <input placeholder="Add a memo (optional)" value={memo} onChange={e=>setMemo(e.target.value)}/>
            </label>
            <label className="pay-toggle-row">
              <div>
                <b>Exact out</b>
                <small>Recipient gets exact amount. Fees charged to sender.</small>
              </div>
              <button className={`toggle-btn ${exactOut ? 'on' : ''}`} onClick={()=>setExactOut(!exactOut)}><span/></button>
            </label>
            <label className="pay-toggle-row">
              <div>
                <b>Gasless sponsor</b>
                <small>Sponsor pays SOL. Transfer still charges token fees.</small>
              </div>
              <button className={`toggle-btn ${gasless ? 'on' : ''}`} onClick={()=>setGasless(!gasless)}><span/></button>
            </label>
          </div>
        )}
      </div>

      {status && <div className={`pay-status ${status.startsWith('✓') ? 'ok' : 'err'}`}>{status}</div>}

      <button className="pay-submit" onClick={send} disabled={working || !amount}>
        {working ? <RefreshCw size={16} className="spin"/> : <Send size={16}/>}
        {amount ? `Send ${amount} USDC` : 'Enter an amount'}
      </button>
    </div>
  )
}

function PDCAOCard() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [submitted, setSubmitted] = useState(false)
  return (
    <div className="pdao-card-section">
      <div className="coming-soon-badge">Coming Soon</div>
      <div className="pdao-card-visual">
        {/* Blue glow edge */}
        <div className="card-glow-edge"/>
        {/* Circuit line art */}
        <svg className="card-circuit-art" viewBox="0 0 320 180" fill="none">
          <path d="M180 0 L220 30 L280 30 L320 70" stroke="rgba(0,120,255,.25)" strokeWidth="1.5"/>
          <path d="M220 30 L220 90 L280 90 L320 110" stroke="rgba(0,120,255,.18)" strokeWidth="1"/>
          <path d="M200 180 L240 150 L290 150 L320 150" stroke="rgba(9,212,250,.2)" strokeWidth="1"/>
          <path d="M240 90 L240 150" stroke="rgba(9,212,250,.12)" strokeWidth="1"/>
          <circle cx="220" cy="30" r="2.5" fill="rgba(0,120,255,.5)"/>
          <circle cx="220" cy="90" r="2" fill="rgba(0,120,255,.4)"/>
          <circle cx="240" cy="150" r="2" fill="rgba(9,212,250,.4)"/>
          <circle cx="280" cy="30" r="1.5" fill="rgba(0,120,255,.3)"/>
          <circle cx="280" cy="90" r="1.5" fill="rgba(0,120,255,.3)"/>
        </svg>
        {/* Top: PDAO brand */}
        <div className="card-brand-row">
          <div className="card-brand-icon">
            <img src="/pdao-logo.svg" alt="PDAO" style={{width:18,height:18,objectFit:'contain'}}/>
          </div>
          <div>
            <div className="card-brand-name">PrivateDAO</div>
            <div className="card-brand-sub">PDAO WALLET</div>
          </div>
        </div>
        {/* Middle: chip + NFC */}
        <div className="card-chip-row">
          <div className="card-chip"/>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{opacity:.5}}>
            <path d="M6.1 8.5C4.8 9.6 4 11.2 4 13s.8 3.4 2.1 4.5" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
            <path d="M9 10.9C8.4 11.5 8 12.2 8 13s.4 1.5 1 2.1" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
            <path d="M12 12v2" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
            <path d="M15 10.9c.6.6 1 1.3 1 2.1s-.4 1.5-1 2.1" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
            <path d="M17.9 8.5C19.2 9.6 20 11.2 20 13s-.8 3.4-2.1 4.5" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        </div>
        {/* Card number */}
        <div className="card-number">•••• •••• •••• ••••</div>
        {/* Footer */}
        <div className="card-footer-row">
          <div className="card-holder">YOUR NAME</div>
          <div className="card-network-badge">VISA</div>
        </div>
      </div>
      <h3>PDAO Card</h3>
      <p>A first look at the PDAO Card concept. Availability and issuer details are not yet confirmed.<br/><small style={{color:'var(--text-2)'}}>CONCEPT DESIGN · NOT ISSUED</small></p>
      {!submitted ? (
        <div className="card-waitlist">
          <input placeholder="Your name" value={name} onChange={e=>setName(e.target.value)}/>
          <input placeholder="Email address" type="email" value={email} onChange={e=>setEmail(e.target.value)}/>
          <button disabled={!name||!email} onClick={()=>setSubmitted(true)}>
            <CreditCard size={14}/> Join Waitlist
          </button>
        </div>
      ) : (
        <div className="card-waitlist-success">
          <ShieldCheck size={20}/>
          <span>You're on the list! We'll notify you at {email}</span>
        </div>
      )}
    </div>
  )
}

function P2PFiat() {
  return (
    <div className="p2p-section">
      <div className="coming-soon-badge">Coming Soon</div>
      <div className="p2p-icon">⇄</div>
      <h3>P2P Fiat ↔ Crypto</h3>
      <p>Buy and sell crypto directly with other users using local payment methods.</p>
      <div className="p2p-features">
        <span>✓ No KYC for small amounts</span>
        <span>✓ Local payment methods</span>
        <span>✓ Escrow protection</span>
        <span>✓ Multi-chain support</span>
      </div>
    </div>
  )
}

export default function Payments({ wallets, selected, onSelectWallet, user }: Props) {
  const [tab, setTab] = useState<PayTab>('payment')

  return (
    <div className="payments-container">
      <div className="payments-main">
        {/* Header */}
        <div className="payments-header">
          <div className="payments-title">
            <Lock size={16}/>
            <span>Onchain Payment Made Simple</span>
          </div>
          {/* Tabs */}
          <div className="payments-tabs">
            {(['payment','swap','shield','request'] as PayTab[]).map(t => (
              <button key={t} className={`pay-tab ${tab===t?'active':''}`} onClick={()=>setTab(t)}>
                {t === 'payment' && <Send size={14}/>}
                {t === 'swap' && <ArrowLeftRight size={14}/>}
                {t === 'shield' && <Shield size={14}/>}
                {t === 'request' && <QrCode size={14}/>}
                <span>{t.charAt(0).toUpperCase() + t.slice(1)}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Content */}
        <div className="payments-content">
          {tab === 'payment' && (
            <PaymentForm wallet={selected} wallets={wallets} onSelectWallet={onSelectWallet}/>
          )}
          {tab === 'swap' && (
            <div className="pay-coming-panel">
              <ArrowLeftRight size={32}/>
              <b>Cross-chain Swap</b>
              <p>Bridge and swap between Solana, Ethereum, Base and more</p>
              <div className="coming-soon-badge">Coming Soon</div>
            </div>
          )}
          {tab === 'shield' && (
            <div className="pay-coming-panel">
              <Shield size={32}/>
              <b>Shield Balance</b>
              <p>Deposit USDC into your shielded balance for private transfers</p>
              <div className="coming-soon-badge">Coming Soon</div>
            </div>
          )}
          {tab === 'request' && (
            <div className="pay-coming-panel">
              <QrCode size={32}/>
              <b>Payment Request</b>
              <p>Generate a payment link for others to send you funds</p>
              <div className="coming-soon-badge">Coming Soon</div>
            </div>
          )}
        </div>

        {/* Coming soon networks */}
        <div className="payments-networks-soon">
          <span>Coming soon:</span>
          {COMING_SOON_NETWORKS.map(n => (
            <span key={n} className="network-pill">{n}</span>
          ))}
        </div>
      </div>

      {/* Sidebar */}
      <div className="payments-sidebar-col">
        <ShieldedBalance/>
        <div className="payments-other-sections">
          <PDCAOCard/>
          <P2PFiat/>
        </div>
      </div>
    </div>
  )
}


