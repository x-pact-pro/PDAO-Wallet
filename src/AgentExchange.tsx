import { useEffect, useMemo, useState } from 'react'
import { Bot, CheckCircle2, CreditCard, LoaderCircle, Play, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react'
import { callAgentExchange, listAgentServices, type AgentService } from './marketplace'

function JsonResult({ value }: { value: unknown }) { return <pre className="result-json">{JSON.stringify(value, null, 2)}</pre> }

export default function AgentExchange({ payer }: { payer?: string }) {
  const [services, setServices] = useState<AgentService[]>([])
  const [selectedId, setSelectedId] = useState('swap.quote')
  const [input, setInput] = useState('{\n  "network": "solana-mainnet-beta",\n  "inputMint": "So11111111111111111111111111111111111111112",\n  "outputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",\n  "amount": "1000000",\n  "slippageBps": 50\n}')
  const [result, setResult] = useState<unknown>()
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const selected = useMemo(() => services.find((service) => service.id === selectedId), [services, selectedId])

  async function load() {
    setWorking(true); setError('')
    try { setServices(await listAgentServices(30)) } catch (reason) { setError(reason instanceof Error ? reason.message : 'Catalog failed') } finally { setWorking(false) }
  }
  useEffect(() => { load() }, [])

  async function createJob() {
    setWorking(true); setError(''); setResult(undefined)
    try {
      if (!selected) throw new Error('Choose a service')
      const parsed = JSON.parse(input) as Record<string, unknown>
      if (payer && selected.privatepay_x402_available) parsed.payer = payer
      const value = selected.free
        ? await callAgentExchange('discover_agents', { query: `${selected.title}: ${JSON.stringify(parsed)}`, limit: 5 })
        : await callAgentExchange('create_paid_job', { service_id: selected.id, input: parsed, payment_mode: selected.privatepay_x402_available ? 'privatepay' : 'direct' })
      setResult(value)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Request failed') } finally { setWorking(false) }
  }

  return <section className="exchange-workspace" id="agent-exchange">
    <div className="workspace-head"><div><span><Bot/> AGENT EXCHANGE · LIVE CATALOG</span><h2>Hire and pay agents inside PDAO Wallet.</h2><p>The catalog, schemas, quote and job receipt are loaded from the live PrivateDAO exchange. No redirect and no simulated result.</p></div><button onClick={load} disabled={working}><RefreshCw className={working ? 'spin' : ''}/></button></div>
    <div className="exchange-layout"><aside className="service-list">{services.map((service) => <button key={service.id} className={selectedId === service.id ? 'active' : ''} onClick={() => setSelectedId(service.id)}><span><b>{service.title}</b><small>{service.category} · {service.status}</small></span><strong>{service.free ? 'FREE' : `${service.price ?? 'Quote'} ${service.currency}`}</strong></button>)}</aside><div className="job-builder">{selected ? <><div className="job-title"><div><span>{selected.category}</span><h3>{selected.title}</h3><p>{selected.summary}</p></div>{selected.privatepay_x402_available && <i><ShieldCheck/> PrivatePAY</i>}</div><label>Service input JSON<textarea rows={10} value={input} onChange={(event) => setInput(event.target.value)} spellCheck={false}/></label><button className="primary full" onClick={createJob} disabled={working}><Play/> {working ? 'Contacting exchange…' : selected.free ? 'Discover matching agents' : 'Create exact quote'}</button>{error && <div className="form-error">{error}</div>}{result !== undefined && <div className="job-result"><b><CheckCircle2/> Exchange response</b><JsonResult value={result}/></div>}</> : <div className="workspace-loading"><LoaderCircle className="spin"/> Loading live catalog…</div>}</div></div>
  </section>
}

export function PrivatePay({ payer }: { payer?: string }) {
  const [resource, setResource] = useState('https://agents.privatedao.org/services/token-intelligence')
  const [provider, setProvider] = useState('privatedao-agent-exchange')
  const [amount, setAmount] = useState('0.10')
  const [challenge, setChallenge] = useState<Record<string, unknown>>()
  const [prepared, setPrepared] = useState<unknown>()
  const [status, setStatus] = useState<Record<string, unknown>>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { callAgentExchange<Record<string, unknown>>('privatepay_status').then(setStatus).catch(() => {}) }, [])
  async function quote() {
    setWorking(true); setError(''); setPrepared(undefined)
    try {
      if (!resource.startsWith('https://')) throw new Error('Recipient resource must use HTTPS')
      const units = Math.round(Number(amount) * 1_000_000)
      if (!Number.isSafeInteger(units) || units <= 0) throw new Error('Enter a valid USDC amount')
      setChallenge(await callAgentExchange('privatepay_challenge', { resource, provider_id: provider, amount_base_units: String(units) }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Challenge failed') } finally { setWorking(false) }
  }
  async function prepare() {
    setWorking(true); setError('')
    try {
      if (!payer) throw new Error('Create or recover a PDAO Solana wallet first')
      const requestId = challenge?.request_id
      if (typeof requestId !== 'string') throw new Error('Create a fresh payment challenge first')
      setPrepared(await callAgentExchange('privatepay_prepare', { phase: 'transfer', request_id: requestId, payer, amount_base_units: String(Math.round(Number(amount) * 1_000_000)), gasless: true }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Preparation failed') } finally { setWorking(false) }
  }

  return <section className="privatepay-workspace" id="privatepay"><div className="privatepay-copy"><span><Sparkles/> PRIVATEPAY x402</span><h2>Private payment, without leaving the wallet.</h2><p>Create the exact x402 v2 challenge for the recipient URL or service, inspect the provider-visible terms, then prepare the unsigned MagicBlock Mainnet operation for local authorization.</p><div className="rail-status"><i className={status?.operational ? 'live' : ''}/><b>{status?.operational ? 'Solana Mainnet private rail operational' : 'Checking Mainnet rail…'}</b><small>Base and Robinhood confidential rails are not represented as active until independently available.</small></div></div><div className="privatepay-form"><label>Recipient service or payment link<input value={resource} onChange={(event) => setResource(event.target.value)}/></label><label>Provider ID<input value={provider} onChange={(event) => setProvider(event.target.value)}/></label><label>Amount (USDC)<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)}/></label><button className="primary full" onClick={quote} disabled={working}><CreditCard/> Create exact x402 challenge</button>{challenge && <><div className="challenge-summary"><b>Challenge ready</b><span>Request: {String(challenge.request_id)}</span><span>Expires: {String(challenge.expires_at)}</span></div><button className="secondary full" onClick={prepare} disabled={working}><ShieldCheck/> Prepare local wallet authorization</button></>}{error && <div className="form-error">{error}</div>}{prepared !== undefined && <JsonResult value={prepared}/>}</div></section>
}
