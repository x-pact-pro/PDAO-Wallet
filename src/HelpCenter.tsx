import { useEffect, useState } from 'react'
import { BookOpen, ExternalLink, LifeBuoy, ShieldCheck, UserRoundX } from 'lucide-react'
import './HelpCenter.css'

type HelpDocument = 'support' | 'privacy' | 'terms' | 'deletion'

const documents: Record<HelpDocument, { title: string; description: string; file: string; icon: typeof LifeBuoy }> = {
  support: {
    title: 'Support center',
    description: 'Product guidance and ways to contact the PDAO Wallet support team.',
    file: 'support.html',
    icon: LifeBuoy,
  },
  privacy: {
    title: 'Privacy policy',
    description: 'What information the wallet handles and how connected services are used.',
    file: 'privacy.html',
    icon: ShieldCheck,
  },
  terms: {
    title: 'Terms of use',
    description: 'The terms that apply when you use PDAO Wallet and its connected features.',
    file: 'terms.html',
    icon: BookOpen,
  },
  deletion: {
    title: 'Delete your account',
    description: 'Request removal of your PDAO account and associated service data.',
    file: 'account-deletion.html',
    icon: UserRoundX,
  },
}

function documentFromHash(hash: string): HelpDocument {
  const requested = /^#help\?(support|privacy|terms|deletion)$/.exec(hash)?.[1]
  return requested === 'privacy' || requested === 'terms' || requested === 'deletion' ? requested : 'support'
}

export function HelpCenter() {
  const [selected, setSelected] = useState<HelpDocument>(() => documentFromHash(window.location.hash))
  const document = documents[selected]
  const Icon = document.icon

  useEffect(() => {
    const syncDocument = () => setSelected(documentFromHash(window.location.hash))
    window.addEventListener('hashchange', syncDocument)
    return () => window.removeEventListener('hashchange', syncDocument)
  }, [])

  const selectDocument = (id: HelpDocument) => {
    setSelected(id)
    if (window.location.hash !== `#help?${id}`) window.location.hash = `help?${id}`
  }
  const syncFrameNavigation = (frame: HTMLIFrameElement) => {
    const path = frame.contentWindow?.location.pathname
    const destination = (Object.entries(documents) as [HelpDocument, typeof documents[HelpDocument]][])
      .find(([, item]) => path?.endsWith(`/${item.file}`))?.[0]
    if (destination && destination !== selected) {
      setSelected(destination)
      window.history.replaceState(null, '', `#help?${destination}`)
    }
  }

  return (
    <section className="help-center" aria-label="Help, privacy, terms, and account deletion">
      <div className="help-center-intro">
        <div className="help-center-mark"><Icon size={22} aria-hidden="true" /></div>
        <div>
          <span className="help-center-kicker">PDAO WALLET RESOURCES</span>
          <h2>{document.title}</h2>
          <p>{document.description}</p>
        </div>
        <a className="help-center-open" href={`${import.meta.env.BASE_URL}${document.file}`} target="_blank" rel="noopener noreferrer">
          Open separately <ExternalLink size={14} aria-hidden="true" />
        </a>
      </div>

      <nav className="help-center-cards" aria-label="Help center topics">
        {(Object.entries(documents) as [HelpDocument, typeof documents[HelpDocument]][]).map(([id, item]) => {
          const TopicIcon = item.icon
          return (
            <button key={id} type="button" className={`help-center-card ${selected === id ? 'selected' : ''}`}
              aria-pressed={selected === id} onClick={() => selectDocument(id)}>
              <span className="help-center-card-icon"><TopicIcon size={17} aria-hidden="true" /></span>
              <span><b>{item.title}</b><small>{item.description}</small></span>
            </button>
          )
        })}
      </nav>

      <div className="help-center-document">
        <iframe
          key={document.file}
          title={document.title}
          src={`${import.meta.env.BASE_URL}${document.file}`}
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={event => syncFrameNavigation(event.currentTarget)}
        />
      </div>
    </section>
  )
}
