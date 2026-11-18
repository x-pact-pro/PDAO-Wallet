import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Bot, ChevronRight, Clock, CreditCard, LoaderCircle,
  MessageCircle, Send, ShieldCheck, Sparkles, Timer, X,
} from 'lucide-react'
import { pinnedWalletApi } from './trustedEndpoints'
import { listAgentServices } from './marketplace'
import './AskPDAO.css'

type Message = { role: 'user' | 'assistant'; content: string }

// ─── Quota system ────────────────────────────────────────────────────────────
const QUOTA_KEY = 'pdao-ai-quota'
const COOLDOWN_MS = 30 * 60 * 1000   // 30 min cooldown
const WINDOW_MS   = 3 * 60 * 60 * 1000 // 3-hour window
const MAX_QUESTIONS = 5
const MAX_MINUTES   = 5

interface QuotaState {
  windowStart: number    // timestamp of window start
  questions: number      // questions used in window
  minutesUsed: number    // minutes used in window
  cooldownStart?: number // when cooldown started
}

function loadQuota(): QuotaState {
  try {
    const raw = localStorage.getItem(QUOTA_KEY)
    if (!raw) return { windowStart: Date.now(), questions: 0, minutesUsed: 0 }
    const q = JSON.parse(raw) as QuotaState
    // Reset window if expired
    if (Date.now() - q.windowStart > WINDOW_MS) {
      return { windowStart: Date.now(), questions: 0, minutesUsed: 0 }
    }
    // Clear cooldown if expired
    if (q.cooldownStart && Date.now() - q.cooldownStart > COOLDOWN_MS) {
      return { ...q, cooldownStart: undefined }
    }
    return q
  } catch { return { windowStart: Date.now(), questions: 0, minutesUsed: 0 } }
}

function saveQuota(q: QuotaState) {
  localStorage.setItem(QUOTA_KEY, JSON.stringify(q))
}

function quotaExhausted(q: QuotaState): boolean {
  return q.questions >= MAX_QUESTIONS || q.minutesUsed >= MAX_MINUTES
}

function inCooldown(q: QuotaState): boolean {
  if (!q.cooldownStart) return false
  return Date.now() - q.cooldownStart < COOLDOWN_MS
}

function cooldownRemaining(q: QuotaState): number {
  if (!q.cooldownStart) return 0
  return Math.max(0, COOLDOWN_MS - (Date.now() - q.cooldownStart))
}

function formatMs(ms: number): string {
  const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000)
  return `${m}:${s.toString().padStart(2, '0')}`
}

// ─── Suggested prompts ───────────────────────────────────────────────────────
const QUICK_PROMPTS = [
  { title: 'Trading strategy', text: 'Compare DCA, grid and momentum strategies for a beginner — risks and rewards' },
  { title: 'PrivatePAY x402', text: 'How does PrivatePAY x402 work and what makes it private?' },
  { title: 'Agent Exchange', text: 'What can I do with the PDAO Agent Exchange? Show me the best services' },
  { title: 'Portfolio tracking', text: 'How do I track my Solana and EVM tokens in PDAO wallet without seed phrase?' },
] as const

function RenderAnswer({ value }: { value: string }) {
  return (
    <div className="ask-answer">
      {value.split('\n').map((line, i) => {
        const t = line.trim()
        if (!t) return <div className="ask-answer-gap" key={i}/>
        const isH = /^#{1,4}\s+/.test(t)
        const text = t.replace(/^#{1,4}\s+/, '')
        return <p className={isH ? 'ask-answer-heading' : ''} key={i}>
          {text.split(/(\*\*[^*]+\*\*)/g).map((p, j) =>
            p.startsWith('**') ? <strong key={j}>{p.slice(2,-2)}</strong> : <span key={j}>{p}</span>)}
        </p>
      })}
    </div>
  )
}

interface WalletSummary { sol?: number; eth?: number; estimatedUsd?: number }

export default function AskPDAO({ walletSummary }: { walletSummary?: WalletSummary }) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [quota, setQuota] = useState<QuotaState>(loadQuota)
  const [cooldownTick, setCooldownTick] = useState(0)
  const [sessionStart, setSessionStart] = useState<number | null>(null)
  const endRef = useRef<HTMLDivElement>(null)

  // Cooldown countdown ticker
  useEffect(() => {
    if (!inCooldown(quota)) return
    const id = setInterval(() => {
      setCooldownTick(t => t + 1)
      const q = loadQuota()
      setQuota(q)
      if (!inCooldown(q)) clearInterval(id)
    }, 1000)
    return () => clearInterval(id)
  }, [quota.cooldownStart])

  // Track session time
  useEffect(() => {
    if (!loading || !sessionStart) return
    const id = setInterval(() => {
      const elapsed = (Date.now() - sessionStart) / 60000
      setQuota(q => {
        const updated = { ...q, minutesUsed: q.minutesUsed + elapsed / 60 }
        saveQuota(updated)
        return updated
      })
    }, 10000)
    return () => clearInterval(id)
  }, [loading, sessionStart])

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages])

  const exhausted = quotaExhausted(quota)
  const cooling   = inCooldown(quota)
  const remaining = cooldownRemaining(quota)
  const questionsLeft = Math.max(0, MAX_QUESTIONS - quota.questions)
  const minutesLeft   = Math.max(0, MAX_MINUTES - quota.minutesUsed)

  const isCryptoQuestion = useCallback((text: string): boolean => {
    const kw = /solana|ethereum|bitcoin|crypto|defi|nft|token|wallet|swap|trade|pdao|agent|privatepay|x402|usdc|sol|eth|bnb|meme|pump|dex|yield|staking|blockchain|web3|magicblock/i
    return kw.test(text)
  }, [])

  const send = useCallback(async (text?: string) => {
    const msg = (text || input).trim()
    if (!msg) return
    if (cooling) return

    // Quota check
    if (exhausted && !cooling) {
      const q = loadQuota()
      const updated = { ...q, cooldownStart: Date.now() }
      saveQuota(updated)
      setQuota(updated)
      return
    }

    // Crypto topic check (cooldown mode: only PDAO questions)
    const isPdaoQ = /pdao|privatepay|agent exchange|wallet|magicblock|x402/i.test(msg)
    if (exhausted && !isPdaoQ) {
      setError('Cooldown mode: only PDAO-specific questions are answered. Ask about PrivatePAY, Agent Exchange, or PDAO Wallet.')
      return
    }

    if (!isCryptoQuestion(msg) && !exhausted) {
      setError('PDAO focuses on crypto topics. Ask about trading, DeFi, wallets, or PDAO services.')
      return
    }

    setInput('')
    setError('')
    setMessages(m => [...m, { role: 'user', content: msg }])
    setLoading(true)
    setSessionStart(Date.now())

    // Update quota
    const q = loadQuota()
    const updated = { ...q, questions: q.questions + 1 }
    saveQuota(updated)
    setQuota(updated)

    try {
      const context = walletSummary?.estimatedUsd
        ? `User portfolio: ~$${walletSummary.estimatedUsd.toFixed(0)} (${walletSummary.sol?.toFixed(2)} SOL + ${walletSummary.eth?.toFixed(4)} ETH). `
        : ''
      const systemNote = isPdaoQ
        ? 'You are PDAO AI — expert on PDAO Wallet, PrivatePAY x402, Agent Exchange, and crypto. Be helpful, concise, and promotional of PDAO services.'
        : 'You are PDAO AI — a crypto trading assistant. Focus on crypto, DeFi, trading, and PDAO services. Keep responses under 300 words.'

      const response = await fetch(pinnedWalletApi(window.PDAO_CONFIG.apiUrl) + '/v1/ai/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: context + msg, system: systemNote }),
      })
      const data = await response.json() as { answer?: string; error?: string }
      if (!response.ok || !data.answer) throw new Error(data.error || 'AI unavailable')
      setMessages(m => [...m, { role: 'assistant', content: data.answer! }])

      // Check if quota exhausted after this question
      const qAfter = loadQuota()
      if (quotaExhausted(qAfter)) {
        const withCooldown = { ...qAfter, cooldownStart: Date.now() }
        saveQuota(withCooldown)
        setQuota(withCooldown)
      } else {
        setQuota(qAfter)
      }
    } catch (e) {
      setMessages(m => [...m, { role: 'assistant', content: e instanceof Error ? e.message : 'Something went wrong' }])
    } finally {
      setLoading(false)
      setSessionStart(null)
    }
  }, [input, cooling, exhausted, isCryptoQuestion, walletSummary])

  return (
    <section id="ask-pdao" className="ask-pdao">
      {/* Header */}
      <div className="ask-header">
        <div className="ask-header-left">
          <div className="ask-avatar"><Sparkles size={16}/></div>
          <div>
            <b>PDAO AI</b>
            <span>Crypto expert · promotes PDAO services</span>
          </div>
        </div>
        <div className="ask-quota-display">
          {!exhausted && !cooling ? (
            <>
              <span className="quota-pill"><MessageCircle size={11}/> {questionsLeft} questions</span>
              <span className="quota-pill"><Timer size={11}/> {minutesLeft.toFixed(1)}m left</span>
            </>
          ) : cooling ? (
            <span className="quota-pill cooldown"><Clock size={11}/> Cooldown: {formatMs(remaining)}</span>
          ) : (
            <span className="quota-pill exhausted"><Clock size={11}/> Cooldown active</span>
          )}
        </div>
      </div>

      {/* Cooldown mode banner */}
      {cooling && (
        <div className="ask-cooldown-banner">
          <Clock size={14}/>
          <div>
            <b>Free quota used — Cooldown mode</b>
            <p>PDAO answers only PDAO-specific questions during cooldown. Ask about PrivatePAY, Agent Exchange, Trading Bots, or Wallet. Full chat resumes in {formatMs(remaining)}.</p>
          </div>
          <button className="ask-upgrade-btn" onClick={() => {}}>
            <CreditCard size={12}/> Upgrade quota
          </button>
        </div>
      )}

      {/* Chat */}
      <div className="ask-chat">
        {messages.length === 0 && (
          <div className="ask-welcome">
            <div className="ask-welcome-icon"><Bot size={32}/></div>
            <b>Ask PDAO anything about crypto</b>
            <p>Trading strategies, DeFi, PrivatePAY x402, Agent Exchange, wallet security...</p>
            <div className="ask-quick-prompts">
              {QUICK_PROMPTS.map((p, i) => (
                <button key={i} className="ask-prompt-btn" onClick={() => send(p.text)}>
                  <ChevronRight size={12}/>
                  <span><b>{p.title}</b> — {p.text.slice(0, 50)}…</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) => (
          <div key={i} className={`ask-message ${m.role}`}>
            {m.role === 'assistant' && <div className="ask-msg-avatar"><Sparkles size={12}/></div>}
            <div className="ask-msg-bubble">
              {m.role === 'assistant' ? <RenderAnswer value={m.content}/> : <p>{m.content}</p>}
            </div>
          </div>
        ))}

        {loading && (
          <div className="ask-message assistant">
            <div className="ask-msg-avatar"><Sparkles size={12}/></div>
            <div className="ask-msg-bubble ask-typing">
              <LoaderCircle size={14} className="spin"/> Thinking…
            </div>
          </div>
        )}

        {error && (
          <div className="ask-error">
            <X size={12}/> {error}
            <button onClick={() => setError('')}><X size={10}/></button>
          </div>
        )}

        <div ref={endRef}/>
      </div>

      {/* Input */}
      <div className="ask-input-area">
        <div className="ask-input-box">
          <input
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
            placeholder={cooling ? 'Ask about PDAO services only…' : 'Ask about crypto, trading, or PDAO…'}
            disabled={loading}
          />
          <button
            className="ask-send-btn"
            onClick={() => send()}
            disabled={loading || !input.trim()}
          >
            {loading ? <LoaderCircle size={16} className="spin"/> : <Send size={16}/>}
          </button>
        </div>
        <div className="ask-input-meta">
          <span><ShieldCheck size={11}/> Crypto & PDAO topics only</span>
          <span>{MAX_QUESTIONS} questions / {MAX_MINUTES} min free per 3 hours · <button className="ask-link">Upgrade for unlimited</button></span>
        </div>
      </div>
    </section>
  )
}
