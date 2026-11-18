import { Bot, ChartNoAxesCombined, CreditCard, LayoutDashboard, MessageCircle, Wallet } from 'lucide-react'

export type Section = 'portfolio' | 'exchange' | 'payments' | 'bots' | 'markets' | 'ask'

interface NavProps {
  active: Section
  onChange: (s: Section) => void
  unread?: boolean
}

const items: { id: Section; icon: React.ReactNode; label: string }[] = [
  { id: 'portfolio', icon: <Wallet size={20}/>, label: 'Portfolio' },
  { id: 'exchange', icon: <LayoutDashboard size={20}/>, label: 'Exchange' },
  { id: 'payments', icon: <CreditCard size={20}/>, label: 'Payments' },
  { id: 'bots', icon: <Bot size={20}/>, label: 'Bots' },
  { id: 'markets', icon: <ChartNoAxesCombined size={20}/>, label: 'Markets' },
  { id: 'ask', icon: <MessageCircle size={20}/>, label: 'Ask PDAO' },
]

export default function Nav({ active, onChange }: NavProps) {
  return (
    <>
      {/* Sidebar — desktop */}
      <aside className="pdao-sidebar">
        <div className="sidebar-brand">
          <div className="sidebar-logo">P</div>
          <span>PDAO</span>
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
              {item.id === 'payments' && <span className="sidebar-badge live">LIVE</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className="sidebar-version">PDAO Wallet · Mainnet</span>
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
