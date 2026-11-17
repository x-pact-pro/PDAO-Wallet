import { useEffect, useRef, useState } from 'react'
import { Bot, ChevronRight, Compass, CreditCard, LoaderCircle, MessageCircle, Send, ShieldCheck, Sparkles, X } from 'lucide-react'
import { pinnedWalletApi } from './trustedEndpoints'
import { listAgentServices } from './marketplace'
import './AskPDAO.css'

type Message = { role: 'user' | 'assistant'; content: string }
const prompts = [
  { title: 'Trading strategy', text: 'Compare DCA, grid and momentum strategies for a beginner and explain their risks', target: '#trading-bots' },
  { title: 'Agent Exchange', text: 'Explain what I can accomplish with PrivateDAO Agent Exchange and how to select a service', target: '#agent-exchange' },
  { title: 'PrivatePAY x402', text: 'Explain PrivatePAY x402 and how to pay safely using a link or recipient', target: '#privatepay' },
  { title: 'Portfolio help', text: 'How can I connect my wallet and check balances for Solana, Base, and Ethereum?', target: '#wallet' },
] as const

interface WalletSummary { sol?: number; eth?: number; estimatedUsd?: number }
function RenderAnswer({ value }: { value: string }) {
  return <div className="ask-answer">{value.split('\n').map((line, lineNumber) => {
    const trimmed = line.trim()
    if (!trimmed) return <div className="ask-answer-gap" key={lineNumber}/>
    const heading = /^#{1,4}\s+/.test(trimmed)
    const lineText = trimmed.replace(/^#{1,4}\s+/, '')
    return <p className={heading ? 'ask-answer-heading' : ''} key={lineNumber}>
      {lineText.split(/(\*\*[^*]+\*\*)/g).map((part, index) =>
        part.startsWith('**') && part.endsWith('**')
          ? <strong key={index}>{part.slice(2, -2)}</strong>
          : <span key={index}>{part}</span>)}
    </p>
  })}</div>
}
export default function AskPDAO({ walletSummary }: { walletSummary?: WalletSummary }) {
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [shareContext, setShareContext] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (open) bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) }, [messages, open])
  useEffect(() => {
    const openAssistant = () => setOpen(true)
    window.addEventListener('pdao:open-ask', openAssistant)
    return () => window.removeEventListener('pdao:open-ask', openAssistant)
  }, [])
  useEffect(() => { if (open) composer.current?.focus() }, [open])

  async function submit(text: string) {
    const prompt = text.trim()
    if (!prompt || busy || prompt.length > 1200) return
    setBusy(true)
    setError('')
    const conversation = messages.slice(-6)
    setMessages(current => [...current, { role: 'user', content: prompt }])
    setInput('')
    try {
      // Catalog names are hints only. The backend independently protects its system prompt.
      let services: Array<{ title: string; category?: string; summary?: string; price?: number | null; currency?: string }> = []
      try {
        const catalog = await Promise.race([
          listAgentServices(12),
          new Promise<never>((_, reject) => setTimeout(() => reject(Error('Catalog timeout')), 2200)),
        ])
        services = catalog.filter(x => x.status !== 'unavailable').slice(0, 12).map(x => ({
          title: x.title.slice(0, 80),
          category: x.category?.slice(0, 60),
          summary: x.summary?.slice(0, 160),
          price: x.price,
          currency: x.currency?.slice(0, 12),
        }))
      } catch { /* Assistant remains usable when the marketplace is unavailable. */ }
      const response = await fetch(pinnedWalletApi(window.PDAO_CONFIG.apiUrl) + '/v1/ai/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: prompt,
          history: conversation.map(x => ({ role: x.role, content: x.content.slice(0, 700) })),
          services,
          walletSummary: shareContext ? walletSummary : undefined,
        }),
      })
      const data = await response.json() as { answer?: string; error?: string }
      if (!response.ok || !data.answer) throw Error(data.error || 'Ask PDAO is unavailable')
      setMessages(current => [...current, { role: 'assistant', content: data.answer! }])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Ask PDAO cannot connect right now')
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button className="ask-pdao-launch" onClick={() => setOpen(value => !value)}
      aria-label={open ? 'Close Ask PDAO' : 'Open Ask PDAO'} aria-expanded={open}>
      <Sparkles size={19}/><span>Ask PDAO</span><span className="ask-live-dot"/>
    </button>
    {open && <div className="ask-pdao-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false) }}>
      <section className="ask-pdao-window" role="dialog" aria-modal="true" aria-label="Ask PDAO intelligent assistant">
        <header className="ask-pdao-header">
          <div className="ask-avatar"><Sparkles size={23}/></div>
          <div><b>Ask PDAO</b><small>Wallet · Markets · Bots · Agents · PrivatePAY</small></div>
          <span className="ask-status"><i/> AWS Bedrock AI</span>
          <button className="ask-close" onClick={() => setOpen(false)} title="Close"><X size={19}/></button>
        </header>
        <div className="ask-pdao-messages" aria-live="polite">
          {messages.length === 0 && <div className="ask-welcome">
            <div className="ask-welcome-icon"><Bot size={31}/></div>
            <p className="ask-eyebrow">YOUR FINANCIAL COPILOT</p>
            <h2>Think bigger.<br/><span>Ask PDAO.</span></h2>
            <p>Understand your wallet, compare trading approaches, discover real agent services and navigate PrivatePAY — all in one conversation.</p>
            <div className="ask-suggestions">
              {prompts.map(p => <button key={p.title} onClick={() => void submit(p.text)}>
                <Sparkles size={16}/><span>{p.title}</span><ChevronRight size={14}/>
              </button>)}
            </div>
          </div>}
          {messages.map((message, index) => <div key={index} className={'ask-msg '+message.role}>
            {message.role === 'assistant' && <span className="ask-msg-icon"><Sparkles size={13}/></span>}
            <RenderAnswer value={message.content}/>
          </div>)}
          {busy && <div className="ask-typing"><LoaderCircle size={17} className="spin"/> PDAO is thinking with live AI…</div>}
          {error && <div className="ask-error" role="alert">{error}<button onClick={() => { if (messages.at(-1)?.role === 'user') setInput(messages.at(-1)!.content) }}>Retry text</button></div>}
          <div ref={bottom}/>
        </div>
        <div className="ask-fast-actions">
          <a href="#markets" onClick={() => setOpen(false)}><Compass size={14}/> Markets</a>
          <a href="#trading-bots" onClick={() => setOpen(false)}><Bot size={14}/> Bots</a>
          <a href="#agent-exchange" onClick={() => setOpen(false)}><MessageCircle size={14}/> Agents</a>
          <a href="#privatepay" onClick={() => setOpen(false)}><CreditCard size={14}/> PrivatePAY</a>
        </div>
        {walletSummary && <label className="ask-context"><input type="checkbox" checked={shareContext}
          onChange={e => setShareContext(e.target.checked)}/> Share read-only balance summary for personalized insight. Never share keys or addresses.</label>}
        <form className="ask-composer" onSubmit={e => { e.preventDefault(); void submit(input) }}>
          <textarea ref={composer} rows={2} maxLength={1200} value={input}
            onChange={e => setInput(e.target.value)} placeholder="Ask about markets, a strategy, agents or PrivatePAY…"
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(input) } }}/>
          <button type="submit" disabled={busy || !input.trim()} aria-label="Send to Ask PDAO"><Send size={18}/></button>
        </form>
        <p className="ask-privacy"><ShieldCheck size={12}/> Private keys never enter the chat. AI suggestions are not trade orders.</p>
      </section>
    </div>}
  </>
}
