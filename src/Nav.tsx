import { Bot, ChartNoAxesCombined, CreditCard, LayoutDashboard, MessageCircle, Wallet } from 'lucide-react'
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

export default function Nav({ active, onChange }: { active: Section; onChange: (s: Section) => void }) {
  return (
    <>
      {/* Sidebar — desktop */}
      <aside className="pdao-sidebar">
        <div className="sidebar-brand">
          <div className="sidebar-logo">P</div>
          <div>
            <span>PDAO</span>
            <small>WALLET · MAINNET</small>
          </div>
        </div>

        <nav className="sidebar-nav">
          {items.map(item => (
            <button
              key={item.id}
              className={`sidebar-item${active === item.id ? ' active' : ''}`}
              onClick={() => onChange(item.id)}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge && <span className="sidebar-badge live">{item.badge}</span>}
            </button>
          ))}
        </nav>

        {/* Network chips */}
        <div className="sidebar-networks">
          {NETS.map(n => (
            <div key={n.id} className={`net-chip ${n.id}`} title={n.title}>{n.label}</div>
          ))}
        </div>

        <div className="sidebar-footer">
          <span className="sidebar-version">v2.0 · All rights reserved</span>
        </div>
      </aside>

      {/* Bottom bar — mobile */}
      <nav className="pdao-bottomnav">
        {items.map(item => (
          <button
            key={item.id}
            className={`bottomnav-item${active === item.id ? ' active' : ''}`}
            onClick={() => onChange(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
    </>
  )
}
