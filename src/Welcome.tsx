import { useState } from 'react'
import { ArrowUpRight, Fingerprint, Globe2, ShieldCheck } from 'lucide-react'

const experiences = [
  { title: 'A quieter world of finance.', description: 'Your assets, your decisions. A considered space for everything you hold.', icon: Fingerprint },
  { title: 'See the market clearly.', description: 'Explore prices, research assets and move from insight to action in one place.', icon: Globe2 },
  { title: 'Control stays with you.', description: 'Review every transaction. Keep your wallet keys under your control.', icon: ShieldCheck },
]

export default function Welcome({ onEnter, onWarmup }: { onEnter: () => void; onWarmup?: () => void }) {
  const [experience, setExperience] = useState(0)
  const current = experiences[experience]
  const Icon = current.icon
  return <main className="welcome-screen">
    <header className="welcome-brand"><img src="/pdao-logo.svg" alt="" width="38" height="44"/><span>PrivateDAO <small>Wallet</small></span></header>
    <div className="welcome-layout">
      <section className="welcome-copy">
        <span className="welcome-label">Private by design</span>
        <h1>{current.title}</h1>
        <p>{current.description}</p>
        <button className="welcome-enter" onClick={onEnter} onPointerEnter={onWarmup} onFocus={onWarmup}>Enter your wallet <ArrowUpRight size={20}/></button>
        <div className="welcome-choices" role="tablist" aria-label="Welcome stories">
          {experiences.map((item, index) => <button key={item.title} id={`welcome-story-${index}`} role="tab" aria-label={item.title} aria-selected={experience === index} tabIndex={experience === index ? 0 : -1} onClick={() => setExperience(index)} onKeyDown={event => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            const next = (index + (event.key === 'ArrowRight' ? 1 : experiences.length - 1)) % experiences.length
            setExperience(next)
            document.getElementById(`welcome-story-${next}`)?.focus()
          }}><span/></button>)}
        </div>
      </section>
      <div className="welcome-object" aria-hidden="true">
        <div className="welcome-orbit"/>
        <div className="welcome-sculpture"><img src="/pdao-logo.svg" alt=""/><span>PrivateDAO</span><small>Your world. In your hands.</small></div>
        <div className="welcome-seal"><Icon size={18}/> Self-custody</div>
      </div>
    </div>
    <footer className="welcome-footer"><span>Intelligence. Ownership. Possibility.</span><span>Built for your next chapter.</span></footer>
  </main>
}
