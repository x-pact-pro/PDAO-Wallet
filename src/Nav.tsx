import { Bot, ChartNoAxesCombined, CreditCard, Fingerprint, LayoutDashboard, MessageCircle, Wallet } from 'lucide-react'
export type Section = 'portfolio' | 'exchange' | 'payments' | 'bots' | 'markets' | 'ask'

const items: { id: Section; icon: React.ReactNode; label: string; badge?: string }[] = [
  { id: 'portfolio', icon: <Wallet size={16}/>, label: 'Portfolio' },
  { id: 'exchange', icon: <LayoutDashboard size={16}/>, label: 'Exchange' },
  { id: 'payments', icon: <CreditCard size={16}/>, label: 'Payments', badge: 'LIVE' },
  { id: 'bots', icon: <Bot size={16}/>, label: 'Bots' },
  { id: 'markets', icon: <ChartNoAxesCombined size={16}/>, label: 'Markets' },
  { id: 'ask', icon: <MessageCircle size={16}/>, label: 'Ask PDAO' },
]

const NETS = [
  { id: 'sol',  label: 'S', title: 'Solana' },
  { id: 'eth',  label: 'Ξ', title: 'Ethereum' },
  { id: 'bnb',  label: 'B', title: 'BNB Chain' },
  { id: 'base', label: 'b', title: 'Base' },
  { id: 'trx',  label: 'T', title: 'TRON' },
]

export default function Nav({ active, onChange, onLegal }: { active: Section; onChange: (s: Section) => void; onLegal: () => void }) {
  return (
    <>
      <aside className="pdao-sidebar">
        <div className="sidebar-brand">
          {/* Real PrivateDAO P logo */}
          <div className="sidebar-logo-wrap">
            <img src="/pdao-logo.svg" alt="PrivateDAO" className="sidebar-logo-img"/>
          </div>
          <div>
            <span className="sidebar-brand-name">PrivateDAO</span>
            <small className="sidebar-brand-sub">WALLET · MAINNET</small>
          </div>
        </div>

        <nav className="sidebar-nav">
          {items.map(item => (
            <button
              key={item.id}
              className={`sidebar-item${active === item.id ? ' active' : ''}`}
              onClick={() => onChange(item.id)}
              aria-current={active === item.id ? 'page' : undefined}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge && <span className="sidebar-badge live">{item.badge}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-networks">
          {NETS.map(n => (
            <div key={n.id} className={`net-chip ${n.id}`} title={n.title}>{n.label}</div>
          ))}
        </div>

        <div className="sidebar-footer-block">
          <div className="sidebar-pvt">
            <Fingerprint size={11} style={{color:'rgba(255,255,255,.2)',flexShrink:0}}/>
            <div>
              <div className="sidebar-version">Private by design</div>
              <div style={{fontSize:8,color:'rgba(255,255,255,.12)',fontFamily:"'JetBrains Mono',monospace",letterSpacing:'.06em',marginTop:1}}>Your world of finance · Your decisions to make</div>
            </div>
          </div>
          <button className="sidebar-guide-btn" onClick={() => onChange('ask')}>
            <span>◎</span> Wallet guide
          </button>
          <button className="sidebar-guide-btn" onClick={onLegal}>Privacy &amp; terms</button>
        </div>
      </aside>

      <nav className="pdao-bottomnav">
        {items.map(item => (
          <button
            key={item.id}
            className={`bottomnav-item${active === item.id ? ' active' : ''}`}
            onClick={() => onChange(item.id)}
            aria-current={active === item.id ? 'page' : undefined}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
    </>
  )
}
