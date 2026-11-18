import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, CheckCircle2, CreditCard, FileCheck2, LoaderCircle, Play, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react'
import { callAgentExchange, listAgentServices, type AgentService } from './marketplace'
import { parseExactUsdcIntent, signAndSettleJobUsdc, validJobId, type PaymentApprovalDetails } from './AgentPayments'
import { inspectPrivatePayChallenge } from './privatepayValidation'
import type { WalletRecord } from './types'

const API = 'https://agents.privatedao.org'
type ObjectData = Record<string, unknown>
function obj(x: unknown): ObjectData { return x && typeof x === 'object' && !Array.isArray(x) ? x as ObjectData : {} }
function textField(x: unknown): string { return typeof x === 'string' ? x : '' }
function jobIdOf(x: unknown): string {
  const root = obj(x)
  const nested = obj(root.job)
  const id = textField(root.job_id) || textField(root.jobId) || textField(nested.job_id) || textField(nested.id)
  if (id) return validJobId(id) ? id : ''
  const payment = obj(root.payment_required)
  const resource = obj(payment.resource)
  const match = textField(resource.url).match(/\/api\/jobs\/([^/]+)\//)
  if (!match) return ''
  const decoded = decodeURIComponent(match[1])
  return validJobId(decoded) ? decoded : ''
}
function receiptIdOf(x: unknown): string {
  const root = obj(x)
  return textField(root.receipt_id) || textField(obj(root.receipt).receipt_id)
}
function JsonResult({ value }: { value: unknown }) { return <pre className="result-json">{JSON.stringify(value, null, 2)}</pre> }
async function exchangeApi(path: string, init?: RequestInit) {
  const response = await fetch(API + path, { ...init, headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const value = await response.json().catch(() => ({})) as ObjectData
  if (!response.ok && response.status !== 402) throw new Error(textField(value.message) || textField(value.error) || 'Exchange returned HTTP ' + response.status)
  return { response, value }
}
function defaultInput(service: AgentService, wallet: string) {
  const schema = obj(service.input_schema)
  const props = obj(schema.properties)
  const required = Array.isArray(schema.required) ? schema.required : []
  const value: ObjectData = {}
  for (const item of required) {
    if (typeof item !== 'string') continue
    if (item === 'wallet' || item === 'address' || item === 'payer') value[item] = wallet
    else if (item === 'network') {
      const allowed = obj(props[item]).enum
      value[item] = Array.isArray(allowed) ? allowed[0] || 'solana-mainnet-beta' : 'solana-mainnet-beta'
    } else value[item] = obj(props[item]).type === 'array' ? [] : ''
  }
  return JSON.stringify(value, null, 2)
}
function unitsFromPrice(service: AgentService): string | undefined {
  if (service.currency !== 'USDC' || typeof service.price !== 'number' || !Number.isFinite(service.price) || service.price <= 0) return
  return BigInt(Math.round(service.price * 1000000)).toString()
}

export default function AgentExchange({ payer, wallet }: { payer?: string; wallet?: WalletRecord }) {
  const [services, setServices] = useState<AgentService[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [query, setQuery] = useState('')
  const [paymentMode, setPaymentMode] = useState<'direct' | 'privatepay'>('direct')
  const [input, setInput] = useState('{}')
  const [result, setResult] = useState<unknown>()
  const [jobId, setJobId] = useState('')
  const [job, setJob] = useState<unknown>()
  const [intent, setIntent] = useState<unknown>()
  const [privateChallenge, setPrivateChallenge] = useState<unknown>()
  const [receipt, setReceipt] = useState<unknown>()
  const [signature, setSignature] = useState('')
  const [legacySecret, setLegacySecret] = useState('')
  const [confirmTerms, setConfirmTerms] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [approval, setApproval] = useState<PaymentApprovalDetails>()
  const approvalResolver = useRef<((approved: boolean) => void) | null>(null)
  const selected = useMemo(() => services.find((service) => service.id === selectedId), [services, selectedId])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return services.filter(service => {
      // Category tab filter (exact match)
      const cats = ['Verification','Intelligence','Risk','Agent Services','Transactions','Financial Services']
      const isCatFilter = cats.some(c => c.toLowerCase() === q)
      if (isCatFilter) return service.category?.toLowerCase() === q
      // Text search filter
      return (service.title + ' ' + service.category + ' ' + service.id + ' ' + service.summary).toLowerCase().includes(q)
    })
  }, [services, query])
  const exactIntent = useMemo(() => {
    if (!intent || !jobId || paymentMode !== 'direct') return undefined
    try { return parseExactUsdcIntent(intent, jobId) } catch { return undefined }
  }, [intent, jobId, paymentMode])

  async function load() {
    setWorking(true); setError('')
    try {
      const found = await listAgentServices(100)
      setServices(found)
      if (!selectedId && found[0]) { setSelectedId(found[0].id); setInput(defaultInput(found[0], payer || '')) }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Catalog failed') }
    finally { setWorking(false) }
  }
  useEffect(() => { void load() }, [])
  function choose(service: AgentService) {
    setSelectedId(service.id)
    setInput(defaultInput(service, payer || ''))
    setPaymentMode('direct')
    setJobId(''); setJob(undefined); setResult(undefined); setIntent(undefined); setPrivateChallenge(undefined); setReceipt(undefined)
    setSubmitted(false); setSignature(''); setConfirmTerms(false); setError('')
  }
  async function createJob() {
    setWorking(true); setError(''); setResult(undefined); setJob(undefined); setJobId(''); setIntent(undefined); setPrivateChallenge(undefined); setReceipt(undefined); setSubmitted(false); setSignature(''); setConfirmTerms(false)
    try {
      if (!selected) throw new Error('Select an Agent Exchange service')
      const parsed = JSON.parse(input) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Service input must be a JSON object')
      const args = { ...parsed as ObjectData }
      if (payer && selected.input_schema) {
        const fields = obj(obj(selected.input_schema).properties)
        for (const key of ['payer', 'wallet', 'address']) if (fields[key] && !args[key]) args[key] = payer
      }
      const { response, value } = await exchangeApi('/api/jobs', { method: 'POST', body: JSON.stringify({ service_id: selected.id, input: args, ...(selected.free ? {} : { payment_mode: paymentMode, ...(payer ? { payer } : {}) }) }) })
      setResult(value)
      const id = jobIdOf(value)
      setJobId(id)
      setJob(value)
      if (selected.free) {
        if (!response.ok) throw new Error('Free service did not return a successful response')
      } else if (paymentMode === 'privatepay') {
        if (response.status !== 402) throw new Error('PrivatePAY did not return an exact payment challenge; no transaction was signed')
        const required = obj(value.payment_required)
        const expected = unitsFromPrice(selected)
        if (!id || !expected) throw new Error('PrivatePAY challenge is missing job ID or exact USDC service price')
        inspectPrivatePayChallenge(required, expected, id)
        setPrivateChallenge(value.payment_required)
      } else if (id) {
        await readIntent(id)
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Quote failed') }
    finally { setWorking(false) }
  }

  async function readJob(id = jobId) {
    if (!validJobId(id)) { setError('Enter a valid job ID first'); return }
    setWorking(true); setError('')
    try {
      const { value } = await exchangeApi('/api/jobs/' + encodeURIComponent(id))
      setJob(value)
      const rid = receiptIdOf(value)
      if (rid) await readReceipt(rid)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Job status failed') }
    finally { setWorking(false) }
  }
  async function readIntent(id = jobId) {
    if (!validJobId(id)) { setError('Enter a valid job ID first'); return }
    const { value } = await exchangeApi('/api/jobs/' + encodeURIComponent(id) + '/payment-intent')
    setIntent(value)
    // Local replay barrier survives a tab restart: never resend a transfer after an uncertain RPC result.
    const broadcast = localStorage.getItem('pdao-wallet-paid-job:' + id)
    if (broadcast) { setSubmitted(true); setSignature(broadcast === 'initiated' ? '' : broadcast) }
  }
  async function readReceipt(id: string) {
    const { value } = await exchangeApi('/api/receipts/' + encodeURIComponent(id))
    setReceipt(value)
  }
  async function payDirect() {
    setWorking(true); setError('')
    try {
      if (submitted) throw new Error('This payment proof was already submitted. Refresh the job status; never replay.')
      if (!wallet || !exactIntent || !jobId || !confirmTerms) throw new Error('Review the exact payment intent and confirm the terms before signing')
      const expected = selected ? unitsFromPrice(selected) : undefined
      if (!selected || !expected) throw new Error('This service does not publish an exact USDC price; direct settlement cannot proceed')
      if (expected !== exactIntent.amountBaseUnits)
        throw new Error('Exact quoted payment does not match the selected service price')
      const barrierKey = 'pdao-wallet-paid-job:' + jobId
      if (localStorage.getItem(barrierKey)) throw new Error('This job already has a payment attempt. Refresh its status; do not pay twice.')
      localStorage.setItem(barrierKey, 'initiated')
      setSubmitted(true) // Fail closed on uncertain broadcast or confirmation errors.
      const sig = await signAndSettleJobUsdc({
        wallet, intent: exactIntent, secret: legacySecret,
        approve: (details) => new Promise<boolean>((resolve) => {
          approvalResolver.current = resolve
          setApproval(details)
        }),
        onBroadcast: (value) => { setSignature(value); localStorage.setItem(barrierKey, value) }
      })
      setSignature(sig)
      localStorage.setItem(barrierKey, sig)
      const { response, value } = await exchangeApi('/api/jobs/' + encodeURIComponent(jobId) + '/payment', { method: 'POST', body: JSON.stringify({ signature: sig }) })
      setResult(value)
      if (!response.ok || value.recovery_required === true || value.status === 'recovery_required')
        throw new Error('Payment was submitted. Recovery or confirmation may be pending. Do not pay again: ' + sig)
      setJob(value)
      const rid = receiptIdOf(value)
      if (rid) await readReceipt(rid)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Payment did not complete') }
    finally { setWorking(false) }
  }

  function decidePayment(approved: boolean) {
    approvalResolver.current?.(approved)
    approvalResolver.current = null
    setApproval(undefined)
  }

  return <section className="exchange-workspace" id="agent-exchange">
    {approval && <div className="modal-backdrop"><div className="modal payment-approval" role="dialog" aria-modal="true" aria-labelledby="payment-approval-title">
      <h2 id="payment-approval-title">{approval.title}</h2>
      <div className="approval-grid">
        <span>Network</span><strong>{approval.network}</strong>
        <span>Visibility</span><strong>{approval.visibility}</strong>
        <span>Amount</span><strong>{approval.amount}</strong>
        <span>Recipient</span><code>{approval.recipient}</code>
        <span>Job</span><code>{approval.jobId}</code>
        <span>Expires</span><strong>{approval.expiresAt}</strong>
      </div>
      <p className="warning">This structured screen is bound to the exact transaction. PDAO Wallet will not alter the recipient or amount.</p>
      <div className="approval-actions"><button className="secondary" onClick={() => decidePayment(false)}>Cancel</button><button className="primary" onClick={() => decidePayment(true)}><ShieldCheck/> Approve exact payment</button></div>
    </div></div>}
    <div className="exchange-hero-banner">
      <div className="exchange-hero-left">
        <div className="ehb-label"><span className="ehb-dot"/><span>CONNECTED TO AGENT EXCHANGE</span></div>
        <h2 className="ehb-heading">Intelligence at your service</h2>
        <p className="ehb-sub">Specialized services that turn questions into actionable insights.</p>
        <div className="ehb-meta">
          <span className="ehb-meta-item"><span className="ehb-meta-dot"/><span>Live MCP connection</span></span>
          <span className="ehb-sep">·</span>
          <span className="ehb-meta-item">Free read-only tools</span>
          <span className="ehb-sep">·</span>
          <span className="ehb-meta-item">PrivatePAY x402 access</span>
        </div>
      </div>
      <div className="exchange-hero-art">
        <div className="eha-circle">
          <div className="eha-bot"><Bot size={28}/></div>
          <div className="eha-orbit eha-orbit-1">
            <div className="eha-orb-item"><ShieldCheck size={12}/></div>
          </div>
          <div className="eha-orbit eha-orbit-2">
            <div className="eha-orb-item"><RefreshCw size={10}/></div>
          </div>
        </div>
      </div>
      <button className="ehb-refresh" onClick={() => void load()} disabled={working} title="Refresh catalog">
        <RefreshCw size={14} className={working ? 'spin' : ''}/>
      </button>
    </div>
    <div className="exchange-layout">
      <aside className="service-list">
        <input aria-label="Search Agent Exchange" className="exchange-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search live services…"/>
        {filtered.map((service) => <button key={service.id} className={selectedId === service.id ? 'active' : ''} onClick={() => choose(service)}>
          <span>
            <b>{service.title}</b>
            <small>{service.category} · {service.status}</small>
          </span>
          <strong className={service.free ? 'price-free' : 'price-paid'}>
            {service.free ? '✦ FREE' : `${service.price} ${service.currency}`}
          </strong>
        </button>)}
        {!filtered.length && !working && !error && <p className="exchange-hint">{services.length ? 'No services match this filter' : 'No live services are available yet'}</p>}
        {!filtered.length && working && <p className="exchange-hint"><LoaderCircle className="spin" size={14}/> Loading live services…</p>}
        {!filtered.length && error && <div className="exchange-catalog-error" role="alert"><p>{error}</p><button className="secondary" onClick={() => void load()} disabled={working}><RefreshCw size={14}/> Retry</button></div>}
      </aside>
      <div className="job-builder">
        {!selected ? (
          <div className="exchange-catalog-wrap">
            {/* Connected status */}
            <div className="exchange-connected-bar">
              <span className="exchange-connected-dot"/><span>CONNECTED TO AGENT EXCHANGE</span>
              <span className="exchange-connected-sep">·</span>
              <span>Live MCP connection</span>
              <span className="exchange-connected-sep">·</span>
              <span>Free read-only tools</span>
              <span className="exchange-connected-sep">·</span>
              <span>PrivatePAY x402 access</span>
            </div>
            {/* Quick action cards */}
            <div className="exchange-quick-cards">
              <button className="exchange-quick-card" onClick={() => choose(filtered.find(s=>s.free) || filtered[0])}>
                <div className="eqc-icon"><ShieldCheck size={16}/></div>
                <div className="eqc-text"><b>Verify a record</b><span>Run a real free digest check</span></div>
                <span className="eqc-arrow">↗</span>
              </button>
              <button className="exchange-quick-card" onClick={() => choose(filtered[1])}>
                <div className="eqc-icon"><Sparkles size={16}/></div>
                <div className="eqc-text"><b>Check a provider receipt</b><span>Use an actual rec_receipt ID</span></div>
                <span className="eqc-arrow">↗</span>
              </button>
            </div>
            {/* Category filter tabs */}
            <div className="exchange-cat-tabs">
              {['All','Verification','Intelligence','Risk','Agent Services','Transactions','Financial Services'].map(cat => (
                <button key={cat}
                  className={`exc-tab${(!query && cat==='All')||(query===cat) ? ' active' : ''}`}
                  onClick={() => setQuery(cat==='All' ? '' : cat)}
                >{cat==='All' ? 'All services' : cat}</button>
              ))}
            </div>
            {/* Service grid — matches PrivateDAO Core reference */}
            <div className="service-cards-grid">
              {filtered.map(service => (
                <button key={service.id} className="sc-card" onClick={() => choose(service)}>
                  <div className="sc-top">
                    <div className="sc-bot"><Bot size={15}/></div>
                    <div className="sc-tags">
                      {service.free && <span className="sc-tag free">Free live tool</span>}
                      {!service.free && service.category && <span className={`sc-tag cat-${(service.category||'').toLowerCase().replace(/\s+/g,'-')}`}>{service.category}</span>}
                    </div>
                  </div>
                  <span className="sc-id">{service.id}</span>
                  <b className="sc-name">{service.title}</b>
                  <p className="sc-desc">{service.summary}</p>
                  <div className="sc-bottom">
                    <div className="sc-price-row">
                      <span className="sc-price-lbl">Published price</span>
                      <span className={service.free ? 'sc-price-free' : 'sc-price-paid'}>
                        {service.free ? '0 USDC' : `${service.price} USDC`}
                      </span>
                      {service.privatepay_x402_available && (
                        <span className="sc-x402"><ShieldCheck size={8}/> x402</span>
                      )}
                    </div>
                    <div className="sc-cta">
                      {service.free ? 'Run free verification' : 'Explore live service'} <span>↗</span>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        ) : (<>
          <div className="job-title"><div><span>{selected.category}</span><h3>{selected.title}</h3><p>{selected.summary}</p></div>{selected.privatepay_x402_available && <i><ShieldCheck/> PrivatePAY available</i>}</div>
          <label>Service input JSON<textarea rows={7} spellCheck={false} value={input} onChange={(e) => setInput(e.target.value)}/></label>
          {selected.input_schema && <details className="exchange-schema"><summary>View accepted input schema</summary><JsonResult value={selected.input_schema}/></details>}
          {!selected.free && <label>Payment rail<select className="exchange-select" value={paymentMode} onChange={(e) => { setPaymentMode(e.target.value as 'direct' | 'privatepay'); setIntent(undefined); setPrivateChallenge(undefined) }}>
            <option value="direct">Direct public USDC Mainnet settlement</option>
            {selected.privatepay_x402_available && <option value="privatepay">PrivatePAY x402 · MagicBlock Mainnet private rail</option>}
          </select></label>}
          <button className="primary full" onClick={() => void createJob()} disabled={working}><Play/> {working ? 'Processing…' : selected.free ? 'Run free job' : 'Create exact job quote'}</button>
          {jobId && <div className="exchange-job-status"><label>Current job ID<input value={jobId} onChange={(e) => setJobId(e.target.value)}/></label><button className="secondary" onClick={() => void readJob()} disabled={working}><RefreshCw/> Refresh job</button></div>}
          {job && <div className="job-result"><b><FileCheck2/> Job status</b><JsonResult value={job}/></div>}
          {paymentMode === 'direct' && intent && <div className="exchange-payment-box"><h3>Exact USDC payment intent</h3><JsonResult value={intent}/>
            {exactIntent ? <><p>Network: Solana Mainnet · {(Number(BigInt(exactIntent.amountBaseUnits)) / 1000000).toFixed(6)} USDC · Recipient: {exactIntent.recipient} · Expires {exactIntent.expiresAt}</p>
              {wallet?.version === 1 && <label>Legacy recovery password<input type="password" value={legacySecret} onChange={(e) => setLegacySecret(e.target.value)}/></label>}
              <label className="exchange-confirm"><input type="checkbox" checked={confirmTerms} onChange={(e) => setConfirmTerms(e.target.checked)}/> I verified the recipient, exact amount and public-network visibility.</label>
              <button className="primary full" onClick={() => void payDirect()} disabled={working || !confirmTerms || submitted || !wallet}><CreditCard/> Sign, submit and verify Mainnet USDC</button>
            </> : <div className="warning">This payment intent does not have all required verified USDC Mainnet fields. Signing is disabled.</div>}
            {submitted && <p className="exchange-hint">Payment attempt locked against replays. {signature ? 'Broadcast signature: ' + signature : 'Signature not confirmed; check job status before further action.'} Never send another transfer to the same job.</p>}
          </div>}
          {privateChallenge && <div className="exchange-payment-box"><h3>PrivatePAY x402 challenge</h3><JsonResult value={privateChallenge}/><div className="warning">The private transaction must pass an independent MagicBlock transaction review and gasless sponsor check before local signing. No unsigned or unverified provider payload is broadcast automatically.</div><a className="secondary" href="#privatepay">Open embedded PrivatePAY review</a></div>}
          {result !== undefined && !job && <JsonResult value={result}/>}
          {receipt !== undefined && <div className="job-result"><b><CheckCircle2/> Verified receipt response</b><JsonResult value={receipt}/></div>}
          {error && <div className="form-error">{error}</div>}
        </>)}
        {!services.length && !selected && working && !error && <div className="workspace-loading"><LoaderCircle className="spin"/> Loading Agent Exchange catalog…</div>}
        {!services.length && !selected && error && <div className="workspace-loading exchange-catalog-error" role="alert"><p>Could not load the live catalog. {error}</p><button className="secondary" onClick={() => void load()} disabled={working}><RefreshCw size={14}/> Try again</button></div>}
        {!services.length && !selected && !working && !error && <div className="workspace-loading">The live catalog is currently empty.</div>}
      </div>
    </div>
  </section>
}

export function PrivatePay({ payer }: { payer?: string }) {
  const [resource, setResource] = useState('https://agents.privatedao.org/services/token-intelligence')
  const [paymentLink, setPaymentLink] = useState('')
  const [linkResponse, setLinkResponse] = useState<unknown>()
  const [linkKey, setLinkKey] = useState('')
  const [linkWorking, setLinkWorking] = useState(false)
  const [provider, setProvider] = useState('privatedao-agent-exchange')
  const [amount, setAmount] = useState('0.10')
  const [challenge, setChallenge] = useState<Record<string, unknown>>()
  const [prepared, setPrepared] = useState<unknown>()
  const [status, setStatus] = useState<Record<string, unknown>>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { void callAgentExchange<Record<string, unknown>>('privatepay_status').then(setStatus).catch(() => {}) }, [])

  async function beginPaymentLink() {
    setError(''); setLinkWorking(true)
    try {
      if (!payer) throw new Error('Select a Solana Mainnet wallet first')
      const raw = new URL(paymentLink)
      if (raw.protocol !== 'https:' || raw.origin !== 'https://agents.privatedao.org') throw new Error('Payment link must belong to the verified Agent Exchange host')
      const match = raw.pathname.match(/^\/api\/privatepay\/payment-links\/([1-9A-HJ-NP-Za-km-z]{32,44})\/([a-f0-9]{64})\/?$/)
      if (!match) throw new Error('Unsupported payment link; expected /api/privatepay/payment-links/{merchantId}/{linkId}')
      const stateKey = 'pdao-payment-link:' + match[1] + ':' + match[2] + ':' + payer
      const old = sessionStorage.getItem(stateKey)
      const key = old || crypto.randomUUID()
      if (!old) sessionStorage.setItem(stateKey, key)
      setLinkKey(key)
      const response = await fetch('https://agents.privatedao.org/api/privatepay/x402/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ phase: 'buyer', merchant_id: match[1], link_id: match[2], payer }),
      })
      const payload = await response.json().catch(() => ({}))
      setLinkResponse(payload)
      if (!response.ok && response.status !== 202) throw new Error('Checkout returned HTTP ' + response.status)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Payment link checkout failed') }
    finally { setLinkWorking(false) }
  }

  async function quote() {
    setWorking(true); setError(''); setPrepared(undefined); setChallenge(undefined)
    try {
      const url = new URL(resource)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Recipient x402 resource must be a secure HTTPS link')
      if (!/^\d+(?:\.\d{1,6})?$/.test(amount)) throw new Error('Enter a valid USDC amount with up to six decimals')
      const [whole, fraction = ''] = amount.split('.')
      const units = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'))
      if (units <= 0n) throw new Error('USDC amount must be greater than zero')
      setChallenge(await callAgentExchange('privatepay_challenge', { resource, provider_id: provider, amount_base_units: units.toString() }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Challenge failed') }
    finally { setWorking(false) }
  }
  async function prepare() {
    setWorking(true); setError('')
    try {
      if (!payer) throw new Error('Create or recover a PDAO Solana wallet first')
      const requestId = challenge?.request_id
      if (typeof requestId !== 'string') throw new Error('Create a fresh challenge first')
      setPrepared(await callAgentExchange('privatepay_prepare', {
        phase: 'transfer', request_id: requestId, payer,
        amount_base_units: (() => { const [a, b = ''] = amount.split('.'); return (BigInt(a) * 1000000n + BigInt(b.padEnd(6, '0'))).toString() })(),
        gasless: true,
      }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Preparation failed') }
    finally { setWorking(false) }
  }
  return <section className="privatepay-workspace" id="privatepay">
    <div className="privatepay-copy"><span><Sparkles/> PRIVATEPAY x402</span><h2>Private payment, from inside your wallet.</h2>
      <p>Request a fresh x402 v2 challenge, inspect the MagicBlock private-rail terms, and prepare the unsigned transaction locally. This workflow does not claim a settled payment until an authenticated facilitator confirms it.</p>
      <div className="rail-status"><i className={status?.operational ? 'live' : ''}/><b>{status?.operational ? 'Solana Mainnet private rail operational' : 'Checking the Mainnet rail…'}</b><small>Base and Robinhood private rails remain unavailable until separately verified. PrivatePAY is not equivalent to a public SPL USDC transfer.</small></div>
    </div>
    <div className="privatepay-form">
      <label>Recipient x402 resource link<input type="url" value={resource} onChange={(e) => { setResource(e.target.value); setChallenge(undefined) }}/></label>
      <label>Provider ID<input value={provider} onChange={(e) => { setProvider(e.target.value); setChallenge(undefined) }}/></label>
      <label>Amount (USDC)<input inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setChallenge(undefined) }}/></label>
      <button className="primary full" disabled={working} onClick={() => void quote()}><CreditCard/> {working ? 'Checking…' : 'Create exact x402 Mainnet challenge'}</button>
      {challenge && <><div className="challenge-summary"><b>Quote received · no funds moved</b><span>Request: {String(challenge.request_id)}</span><span>Expires: {String(challenge.expires_at)}</span></div>
        <button className="secondary full" disabled={working || !payer} onClick={() => void prepare()}><ShieldCheck/> Prepare private transfer for review</button></>}
      <div className="exchange-payment-box">
        <h3>Existing PrivatePAY payment link</h3>
        <label>Agent Exchange payment link<input type="url" value={paymentLink} onChange={(e) => { setPaymentLink(e.target.value); setLinkResponse(undefined); setLinkKey('') }} placeholder="https://agents.privatedao.org/api/privatepay/payment-links/…"/></label>
        <button className="secondary full" disabled={linkWorking || !payer} onClick={() => void beginPaymentLink()}><CreditCard/> {linkWorking ? 'Checking link…' : 'Check payment link with idempotency protection'}</button>
        {linkResponse !== undefined && <><p className="exchange-hint">Provider checkout response. A pending or paid response does not prove that this wallet signed or sent money. Rechecks reuse the same Idempotency-Key for this tab.</p><JsonResult value={linkResponse}/></>}
        {linkKey && <small className="exchange-hint">Idempotent checkout initiated; avoid creating new checkout IDs for a pending payment.</small>}
      </div>
      {prepared !== undefined && <div className="exchange-payment-box"><b>Unsigned provider response — NOT SETTLED</b><JsonResult value={prepared}/><p className="exchange-hint">Local signature, facilitator verification and settlement evidence are still required before marking payment complete.</p></div>}
      {error && <div className="form-error">{error}</div>}
    </div>
  </section>
}
