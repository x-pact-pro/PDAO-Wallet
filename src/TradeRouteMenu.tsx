import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeftRight, Check, ChevronDown, Diamond, Layers, Route, Sprout } from 'lucide-react'

const routes = [
  { id: 'jupiter', name: 'Swap', label: 'Solana', detail: 'Jupiter', Icon: Layers },
  { id: 'ethereum', name: 'Ethereum swap', label: 'Ethereum', detail: 'ETH and USDC', Icon: Diamond },
  { id: 'evm-multichain', name: 'Multi-chain EVM trade', label: 'Multi-chain', detail: 'EVM Mainnets · LI.FI', Icon: Route },
  { id: 'pump', name: 'Pump.fun', label: 'Pump.fun', detail: 'Solana bonding curves', Icon: Sprout },
  { id: 'bridge-usdc', name: 'Bridge USDC', label: 'Bridge USDC', detail: 'Solana and Ethereum', Icon: ArrowLeftRight },
  { id: 'cross-swap', name: 'ETH ↔ SOL', label: 'ETH ↔ SOL', detail: 'Cross-chain swap', Icon: ArrowLeftRight },
] as const

export type TradeVenue = typeof routes[number]['id']

export function TradeRouteMenu({ venue, onChange }: { venue: TradeVenue; onChange: (venue: TradeVenue) => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const id = useId()
  const current = routes.find(route => route.id === venue)!
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  return <div className="swap-route-menu" ref={box}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => { if (open && event.key === 'Escape') { setOpen(false); button.current?.focus() } }}>
    <button type="button" ref={button} className="swap-route-trigger" aria-label={`Trading desk, ${current.label}`}
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <current.Icon size={18} aria-hidden="true" /><span>{current.label}</span><ChevronDown size={16} aria-hidden="true" />
    </button>
    <button type="button" className="swap-evm-shortcut" aria-current={venue === 'evm-multichain' ? 'page' : undefined}
      onClick={() => onChange('evm-multichain')}>
      <Route size={16} aria-hidden="true" /><span>EVM swap / bridge</span>
    </button>
    {open && <nav className="swap-route-list" id={id} aria-label="Trading desk">
      {routes.map(({ id: route, name, label, detail, Icon }) => <button type="button" key={route} aria-label={name}
        aria-pressed={route === venue} onClick={() => { setOpen(false); button.current?.focus(); onChange(route) }}>
        <Icon size={20} aria-hidden="true" /><span><strong>{label}</strong><small>{detail}</small></span>
        {route === venue && <Check size={17} aria-hidden="true" />}
      </button>)}
    </nav>}
  </div>
}
