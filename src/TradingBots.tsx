import { useEffect, useState } from 'react'
import { Activity, Bot, BrainCircuit, PauseCircle, Play, Save, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { getAccessToken } from './auth'
import { pinnedWalletApi } from './trustedEndpoints'
import type { WalletRecord } from './types'
import './TradingBots.css'

type Chain = 'solana' | 'base' | 'ethereum' | 'robinhood'
type Strategy = 'DCA' | 'GRID' | 'MOMENTUM' | 'RISK_REVIEW'

export interface TradingPolicy {
  chain: Chain
  strategy: Strategy
  tokenAllowlist: string
  maxOrderUsd: string
  dailyLimitUsd: string
  slippageBps: string
  stopLossPercent: string
  takeProfitPercent: string
  manualApproval: true
  paused: boolean
}

export function checkTradingPolicy(p: TradingPolicy): string | undefined {
  const order = Number(p.maxOrderUsd)
  const limit = Number(p.dailyLimitUsd)
  const slippage = Number(p.slippageBps)
  const stop = Number(p.stopLossPercent)
  const take = Number(p.takeProfitPercent)
  const assets = p.tokenAllowlist.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)
  if (!['solana', 'base', 'ethereum', 'robinhood'].includes(p.chain)) return 'Unsupported Mainnet network'
  if (!Number.isFinite(order) || order <= 0 || order > 100000) return 'Set a valid maximum order value (up to $100,000)'
  if (!Number.isFinite(limit) || limit < order || limit > 1000000) return 'Daily budget must cover one order and stay below $1,000,000'
  if (!Number.isInteger(slippage) || slippage < 1 || slippage > 300) return 'Slippage must be between 1 and 300 basis points'
  if (!Number.isFinite(stop) || stop <= 0 || stop > 95) return 'Stop loss must be between 0 and 95 percent'
  if (!Number.isFinite(take) || take <= 0 || take > 1000) return 'Take profit must be a positive percent'
  if (!assets.length || assets.length > 10 || assets.some((x) => !/^[A-Z0-9]{2,20}$/.test(x))) return 'Enter at most 10 valid token tickers'
  if (!p.manualApproval) return 'Every Mainnet trade must require a local wallet approval'
  return undefined
}

const defaults: TradingPolicy = {
  chain: 'solana', strategy: 'DCA', tokenAllowlist: 'SOL,USDC',
  maxOrderUsd: '25', dailyLimitUsd: '100', slippageBps: '50',
  stopLossPercent: '8', takeProfitPercent: '15',
  manualApproval: true, paused: true,
}

export default function TradingBots({ wallet, onManualTrade }: {
  wallet?: WalletRecord
  onManualTrade: () => void
}) {
  const [policy, setPolicy] = useState<TradingPolicy>(defaults)
  const [analysis, setAnalysis] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const [saved, setSaved] = useState(false)
  const invalid = checkTradingPolicy(policy)
  const storageKey = 'pdao-trading-policy:' + (wallet?.id || 'draft')

  useEffect(() => {
    setSaved(false)
    setAnalysis('')
    try {
      const raw = localStorage.getItem(storageKey)
      const stored = raw ? JSON.parse(raw) as TradingPolicy : null
      setPolicy(stored && !checkTradingPolicy(stored) ? { ...stored, paused: true, manualApproval: true } : defaults)
    } catch { setPolicy(defaults) }
  }, [storageKey])

  function patch<K extends keyof TradingPolicy>(key: K, value: TradingPolicy[K]) {
    setPolicy((current) => ({ ...current, [key]: value, paused: true, manualApproval: true }))
    setSaved(false)
    setAnalysis('')
  }

  function save() {
    setError('')
    if (invalid) { setError(invalid); return }
    if (!wallet) { setError('Create or recover a local wallet first'); return }
    const safe: TradingPolicy = { ...policy, paused: true, manualApproval: true }
    localStorage.setItem(storageKey, JSON.stringify(safe))
    setPolicy(safe)
    setSaved(true)
  }

  async function research() {
    setError('')
    setAnalysis('')
    if (invalid) { setError(invalid); return }
    setWorking(true)
    try {
      const prompt = [
        'Review this trading policy for risks only, not as a command to trade.',
        'Network: ' + policy.chain,
        'Strategy: ' + policy.strategy,
        'Token allowlist: ' + policy.tokenAllowlist,
        'Maximum order USD: ' + policy.maxOrderUsd,
        'Daily budget USD: ' + policy.dailyLimitUsd,
        'Slippage bps: ' + policy.slippageBps,
        'Stop loss percent: ' + policy.stopLossPercent,
        'Take profit percent: ' + policy.takeProfitPercent,
        'No fresh market prices or liquidity feeds have been provided.',
        'Explain the missing inputs and the downside scenarios.'
      ].join('\n')
      // Anonymous B2C visitors can use the same real Qwen3 analysis without
      // relying on a currently unavailable social sign-in flow.
      const token = window.PDAO_CONFIG.auth0Enabled ? await getAccessToken().catch(() => undefined) : undefined
      const authenticated = Boolean(token)
      const response = await fetch(pinnedWalletApi(window.PDAO_CONFIG.apiUrl) +
        (authenticated ? '/v1/ai/analysis' : '/v1/ai/ask'), {
        method: 'POST',
        headers: authenticated
          ? { 'content-type': 'application/json', authorization: 'Bearer ' + token! }
          : { 'content-type': 'application/json' },
        body: authenticated
          ? JSON.stringify({ task: 'trade_plan_review', prompt })
          : JSON.stringify({ message: prompt }),
      })
      const data = await response.json() as { analysis?: string; answer?: string; error?: string; executable?: boolean }
      const answer = authenticated ? data.analysis : data.answer
      if (!response.ok || !answer) throw new Error(data.error || 'Ask PDAO analysis is unavailable')
      setAnalysis(answer)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'AI analysis failed') }
    finally { setWorking(false) }
  }

  return <section id="trading-bots" className="trading-workspace">
    <div className="workspace-head">
      <div><span><Bot/> TRADER'S BOT · MAINNET POLICY ENGINE</span>
        <h2>Trading intelligence. Your keys stay yours.</h2>
        <p>Set bounded trade parameters, request Qwen3 risk analysis and execute a reviewed Solana swap with local approval. Unattended trading is disabled until audited delegated-session signing is ready.</p>
      </div>
      <div className="trading-status"><PauseCircle/> Manual authorization only</div>
    </div>
    <div className="trading-layout">
      <div className="trading-form">
        <h3><SlidersHorizontal/> Bot strategy & spending policy</h3>
        <div className="trading-fields">
          <label>Network<select value={policy.chain} onChange={(e) => patch('chain', e.target.value as Chain)}>
            <option value="solana">Solana Mainnet</option><option value="base">Base Mainnet</option>
            <option value="ethereum">Ethereum Mainnet</option><option value="robinhood">Robinhood Chain</option>
          </select></label>
          <label>Strategy<select value={policy.strategy} onChange={(e) => patch('strategy', e.target.value as Strategy)}>
            <option value="DCA">Dollar-cost averaging</option><option value="GRID">Grid range strategy</option>
            <option value="MOMENTUM">Momentum signals</option><option value="RISK_REVIEW">Token risk review</option>
          </select></label>
          <label>Token allowlist<input value={policy.tokenAllowlist} onChange={(e) => patch('tokenAllowlist', e.target.value)} placeholder="SOL,USDC"/></label>
          <label>Max trade ($)<input type="number" min="1" value={policy.maxOrderUsd} onChange={(e) => patch('maxOrderUsd', e.target.value)}/></label>
          <label>Daily budget ($)<input type="number" min="1" value={policy.dailyLimitUsd} onChange={(e) => patch('dailyLimitUsd', e.target.value)}/></label>
          <label>Max slippage (bps)<input type="number" min="1" max="300" value={policy.slippageBps} onChange={(e) => patch('slippageBps', e.target.value)}/></label>
          <label>Stop-loss (%)<input type="number" min="0.1" max="95" value={policy.stopLossPercent} onChange={(e) => patch('stopLossPercent', e.target.value)}/></label>
          <label>Take-profit (%)<input type="number" min="0.1" value={policy.takeProfitPercent} onChange={(e) => patch('takeProfitPercent', e.target.value)}/></label>
        </div>
        <div className="trading-policy-note"><ShieldCheck/> Mandatory local approval · No seed phrases sent to AWS · Policy saved on this device</div>
        <div className="trading-buttons">
          <button className="secondary" onClick={save}><Save/> {saved ? 'Saved locally' : 'Save safety policy'}</button>
          <button className="primary" onClick={research} disabled={working}><BrainCircuit/> {working ? 'Analyzing…' : 'Ask PDAO to review strategy'}</button>
        </div>
        {invalid && <div className="warning">{invalid}</div>}
        {error && <div className="form-error">{error}</div>}
      </div>
      <div className="trading-insights">
        <span className="eyebrow"><Activity/> RESEARCH & EXECUTION</span>
        <h3>Ask PDAO · live Bedrock intelligence</h3>
        <p>The model analyzes policy and risk. It does not have custody, wallet keys, a live trading price feed, or permission to place trades.</p>
        {analysis ? <div className="trading-analysis">{analysis}</div> : <div className="trading-empty"><BrainCircuit/><b>No analysis requested</b><span>Submit a strategy and get an actual Bedrock Qwen3 risk review. No sign-in required.</span></div>}
        <div className="trading-actions">
          <button className="primary full" disabled={!wallet || policy.chain !== 'solana' || Boolean(invalid)} onClick={onManualTrade}><Play/> Open Mainnet swap for local signing</button>
          <small>{policy.chain === 'solana' ? 'Manual quote and confirmation via the existing Solana swap.' : 'This network requires a verified exchange executor before trading can be enabled.'}</small>
          <div className="trading-warning">Stop-loss and take-profit values are policy targets, not active exchange orders. No automatic execution occurs in this release.</div>
        </div>
      </div>
    </div>
  </section>
}
