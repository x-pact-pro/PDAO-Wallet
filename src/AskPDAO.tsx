import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Bot, ChevronRight, Clock, CreditCard, LoaderCircle,
  MessageCircle, Send, ShieldCheck, Sparkles, Timer, X,
} from 'lucide-react'
import { pinnedWalletApi } from './trustedEndpoints'
import { PDAO_SYSTEM_PROMPT, detectLanguage, PDAO_ECOSYSTEM } from './pdao-context'
import './AskPDAO.css'

type Message = { role: 'user' | 'assistant'; content: string; lang?: string }

/* ── Quota ── */
const QUOTA_KEY = 'pdao-ai-quota-v2'
const COOLDOWN_MS = 30 * 60 * 1000
const WINDOW_MS   = 3 * 60 * 60 * 1000
const MAX_Q = 5
const MAX_MIN = 5

interface QuotaState { windowStart: number; questions: number; minutesUsed: number; cooldownStart?: number }

function loadQuota(): QuotaState {
  try {
    const r = localStorage.getItem(QUOTA_KEY)
    if (!r) return { windowStart: Date.now(), questions: 0, minutesUsed: 0 }
    const q = JSON.parse(r) as QuotaState
    if (Date.now() - q.windowStart > WINDOW_MS) return { windowStart: Date.now(), questions: 0, minutesUsed: 0 }
    if (q.cooldownStart && Date.now() - q.cooldownStart > COOLDOWN_MS) return { ...q, cooldownStart: undefined }
    return q
  } catch { return { windowStart: Date.now(), questions: 0, minutesUsed: 0 } }
}
function saveQuota(q: QuotaState) { localStorage.setItem(QUOTA_KEY, JSON.stringify(q)) }
function quotaExhausted(q: QuotaState) { return q.questions >= MAX_Q || q.minutesUsed >= MAX_MIN }
function inCooldown(q: QuotaState) { return !!q.cooldownStart && Date.now() - q.cooldownStart < COOLDOWN_MS }
function cooldownLeft(q: QuotaState) { return !q.cooldownStart ? 0 : Math.max(0, COOLDOWN_MS - (Date.now() - q.cooldownStart)) }
function fmt(ms: number) { const m = Math.floor(ms/60000), s = Math.floor((ms%60000)/1000); return `${m}:${s.toString().padStart(2,'0')}` }

/* ── Quick prompts ── */
const QUICK_PROMPTS = [
  { title: 'What is PDAO?', text: 'What is PDAO token and the PrivateDAO ecosystem? Tell me everything.' },
  { title: 'PrivatePAY x402', text: 'How does PrivatePAY x402 work? What makes it private and secure?' },
  { title: 'Trading strategy', text: 'Explain the best DCA and momentum strategies for Solana memecoins with risk management.' },
  { title: 'Agent Exchange', text: 'Show me what I can do with the Agent Exchange. What are the most useful services?' },
  { title: 'Portfolio tips', text: 'How do I build a balanced crypto portfolio across Solana, Ethereum and Base?' },
  { title: 'Wallet security', text: 'How is my wallet secured? Explain Auth0, passkeys, and self-custody in simple terms.' },
] as const

/* ── Answer renderer ── */
function RenderAnswer({ value }: { value: string }) {
  return (
    <div className="ask-answer">
      {value.split('\n').map((line, i) => {
        const t = line.trim()
        if (!t) return <div key={i} style={{ height: 6 }} />
        const isH = /^#{1,4}\s/.test(t)
        const isBold = t.startsWith('**') && t.endsWith('**')
        const text = t.replace(/^#{1,4}\s/, '').replace(/^\*\*|\*\*$/g, '')
        const parts = text.split(/(\*\*[^*]+\*\*)/g)
        return (
          <p key={i} className={isH || isBold ? 'ask-answer-heading' : ''}>
            {parts.map((p, j) =>
              p.startsWith('**') && p.endsWith('**')
                ? <strong key={j}>{p.slice(2, -2)}</strong>
                : <span key={j}>{p}</span>
            )}
          </p>
        )
      })}
    </div>
  )
}

/* ── Main ── */
interface WalletSummary { sol?: number; eth?: number; estimatedUsd?: number }

export default function AskPDAO({ walletSummary }: { walletSummary?: WalletSummary }) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [quota, setQuota] = useState<QuotaState>(loadQuota)
  const [tick, setTick] = useState(0)
  const endRef = useRef<HTMLDivElement>(null)

  /* Cooldown ticker */
  useEffect(() => {
    if (!inCooldown(quota)) return
    const id = setInterval(() => {
      setTick(t => t + 1)
      const q = loadQuota()
      setQuota(q)
      if (!inCooldown(q)) clearInterval(id)
    }, 1000)
    return () => clearInterval(id)
  }, [quota.cooldownStart])

  useEffect(() => {
    if (!messages.length) return
    const chat = endRef.current?.parentElement
    if (chat) chat.scrollTo({ top: chat.scrollHeight, behavior: 'smooth' })
  }, [messages])

  const exhausted = quotaExhausted(quota)
  const cooling   = inCooldown(quota)
  const remaining = cooldownLeft(quota)

  const send = useCallback(async (text?: string) => {
    const msg = (text || input).trim()
    if (!msg || loading || cooling) return

    if (exhausted) {
      const q = loadQuota()
      const u = { ...q, cooldownStart: Date.now() }
      saveQuota(u); setQuota(u); return
    }

    const lang = detectLanguage(msg)

    /* Cooldown mode: only PDAO questions */
    const isPdaoQ = /pdao|privatepay|agent exchange|wallet|magicblock|x402|solana|ethereum|crypto|defi|token|swap|trade|bitcoin|نجل|مح|تداول|عملة/i.test(msg)
    if (exhausted && !isPdaoQ) {
      setError('Free quota used — only crypto & PDAO questions accepted now.')
      return
    }

    setInput('')
    setError('')
    const userMsg: Message = { role: 'user', content: msg, lang }
    setMessages(m => [...m, userMsg])
    setLoading(true)

    /* Update quota */
    const q = loadQuota()
    const updated = { ...q, questions: q.questions + 1 }
    saveQuota(updated); setQuota(updated)

    try {
      const systemPrompt = PDAO_SYSTEM_PROMPT(lang, walletSummary)

      const response = await fetch(
        pinnedWalletApi(window.PDAO_CONFIG.apiUrl) + '/v1/ai/ask',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            message: msg,
            system: systemPrompt,
            context: walletSummary ? {
              portfolio_usd: walletSummary.estimatedUsd,
              sol_balance: walletSummary.sol,
              eth_balance: walletSummary.eth,
            } : undefined,
          }),
        }
      )

      const data = await response.json() as { answer?: string; error?: string }
      if (!response.ok || !data.answer) throw new Error(data.error || 'AI unavailable')
      setMessages(m => [...m, { role: 'assistant', content: data.answer!, lang }])

      /* Check if quota exhausted */
      const qAfter = loadQuota()
      if (quotaExhausted(qAfter)) {
        const withCooldown = { ...qAfter, cooldownStart: Date.now() }
        saveQuota(withCooldown); setQuota(withCooldown)
      } else {
        setQuota(qAfter)
      }
    } catch (e) {
      setMessages(m => [...m, { role: 'assistant', content: e instanceof Error ? e.message : 'Something went wrong. Please try again.' }])
    } finally {
      setLoading(false)
    }
  }, [input, loading, cooling, exhausted, walletSummary])

  return (
    <section id="ask-pdao" className="ask-pdao">
      {/* Header */}
      <div className="ask-header">
        <div className="ask-header-left">
          <div className="ask-avatar">
            <img src="/pdao-logo.svg" alt="PDAO AI" />
          </div>
          <div>
            <b>PDAO Assistant</b>
            <span>Crypto expert · multilingual · real-time portfolio aware</span>
          </div>
        </div>
        <div className="ask-quota-display">
          {!exhausted && !cooling ? (
            <>
              <span className="quota-pill">
                <MessageCircle size={10} /> {MAX_Q - quota.questions} questions
              </span>
              <span className="quota-pill">
                <Timer size={10} /> {(MAX_MIN - quota.minutesUsed).toFixed(1)}m free
              </span>
            </>
          ) : cooling ? (
            <span className="quota-pill cooldown">
              <Clock size={10} /> {fmt(remaining)}
            </span>
          ) : (
            <span className="quota-pill exhausted"><Clock size={10} /> Cooldown</span>
          )}
        </div>
      </div>

      {/* Cooldown banner */}
      {cooling && (
        <div className="ask-cooldown-banner">
          <Clock size={14} />
          <div>
            <b>Free quota used — cooldown mode</b>
            <p>PDAO answers crypto & PDAO questions only. Full chat resumes in {fmt(remaining)}.</p>
          </div>
          <button className="ask-upgrade-btn">
            <CreditCard size={12} /> Upgrade
          </button>
        </div>
      )}

      {/* Chat area */}
      <div className="ask-chat">
        {messages.length === 0 && (
          <div className="ask-welcome">
            <div className="ask-welcome-icon">
              <img src="/pdao-logo.svg" alt="PDAO" />
            </div>
            <b>Ask PDAO anything</b>
            <p>
              Crypto expert • Trading strategies • PrivateDAO ecosystem<br />
              Portfolio analysis • Multilingual • Available 24/7
            </p>
            {walletSummary?.estimatedUsd && walletSummary.estimatedUsd > 0 && (
              <div style={{ background: 'rgba(0,102,255,.08)', border: '1px solid rgba(0,102,255,.2)', borderRadius: 8, padding: '8px 14px', fontSize: 12, color: 'rgba(255,255,255,.7)', marginBottom: 4 }}>
                <ShieldCheck size={12} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6, color: '#22C55E' }} />
                Portfolio connected: ~${walletSummary.estimatedUsd.toFixed(2)} — I can analyze your holdings
              </div>
            )}
            <div className="ask-quick-prompts">
              {QUICK_PROMPTS.map((p, i) => (
                <button key={i} className="ask-prompt-btn" onClick={() => send(p.text)}>
                  <ChevronRight size={11} style={{ color: '#0066FF', flexShrink: 0 }} />
                  <div>
                    <b>{p.title}</b>
                    <span>{p.text.slice(0, 55)}…</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) => (
          <div key={i} className={`ask-message ${m.role}`}>
            {m.role === 'assistant' && (
              <div className="ask-msg-avatar">
                <img src="/pdao-logo.svg" alt="PDAO" />
              </div>
            )}
            <div className="ask-msg-bubble">
              {m.role === 'assistant'
                ? <RenderAnswer value={m.content} />
                : <p>{m.content}</p>
              }
            </div>
          </div>
        ))}

        {loading && (
          <div className="ask-message assistant">
            <div className="ask-msg-avatar"><img src="/pdao-logo.svg" alt="PDAO" /></div>
            <div className="ask-msg-bubble ask-typing">
              <LoaderCircle size={14} className="spin" /> Thinking…
            </div>
          </div>
        )}

        {error && (
          <div className="ask-error">
            <X size={12} /> {error}
            <button onClick={() => setError('')}><X size={10} /></button>
          </div>
        )}

        <div ref={endRef} />
      </div>

      {/* Input */}
      <div className="ask-input-area">
        <div className="ask-input-box">
          <input
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
            placeholder={cooling
              ? 'Ask about crypto or PDAO…'
              : 'Ask anything about crypto, trading, or PrivateDAO…'
            }
            disabled={loading}
          />
          <button
            className="ask-send-btn"
            onClick={() => send()}
            disabled={loading || !input.trim()}
          >
            {loading ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />}
          </button>
        </div>
        <div className="ask-input-meta">
          <span><ShieldCheck size={10} /> Crypto & PDAO · All languages · Portfolio-aware</span>
          <span>
            {MAX_Q}q / {MAX_MIN}min free per 3h ·{' '}
            <button className="ask-link">Upgrade for unlimited</button>
          </span>
        </div>
      </div>
    </section>
  )
}
