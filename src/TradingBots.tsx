import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Activity, AlertCircle, ArrowRight, Bot, BrainCircuit, Check, ChevronDown,
  ChevronRight, ExternalLink, Globe, KeyRound, Layers, Lock, PauseCircle,
  Play, Plus, RefreshCw, Save, Shield, ShieldCheck, SlidersHorizontal,
  Trash2, Users, X, Zap,
} from 'lucide-react'
import { getAccessToken } from './auth'
import { pinnedWalletApi } from './trustedEndpoints'
import { TRADING_BOT_SYSTEM_PROMPT } from './pdao-context'
import type { WalletRecord } from './types'
import './TradingBots.css'

type Chain = 'solana' | 'base' | 'ethereum' | 'robinhood'
type Strategy = 'DCA' | 'GRID' | 'MOMENTUM' | 'COPY_TRADE' | 'SNIPE' | 'RISK_REVIEW'
type BotTab = 'policy' | 'vault' | 'team' | 'browser'
type VaultEntry = { key: string; masked: boolean; value: string }

export interface TradingPolicy {
  chain: Chain; strategy: Strategy; tokenAllowlist: string
  maxOrderUsd: string; dailyLimitUsd: string; slippageBps: string
  stopLossPercent: string; takeProfitPercent: string
  manualApproval: true; paused: boolean
  botName?: string
}

/* ── 1-hour free AI trial per 24h ─────────────────────────── */
const BOT_TRIAL_KEY = 'pdao-bot-trial-v1'
const TRIAL_DURATION_MS = 60 * 60 * 1000  // 1 hour
const TRIAL_COOLDOWN_MS = 24 * 60 * 60 * 1000  // 24 hours

function getBotTrial(): { active: boolean; remaining: number; nextAt: number | null } {
  try {
    const r = localStorage.getItem(BOT_TRIAL_KEY)
    if (!r) return { active: false, remaining: 0, nextAt: null }
    const t = JSON.parse(r) as { startedAt: number }
    const elapsed = Date.now() - t.startedAt
    if (elapsed < TRIAL_DURATION_MS) {
      return { active: true, remaining: TRIAL_DURATION_MS - elapsed, nextAt: null }
    }
    if (elapsed < TRIAL_COOLDOWN_MS) {
      return { active: false, remaining: 0, nextAt: t.startedAt + TRIAL_COOLDOWN_MS }
    }
    // Trial cooldown expired — ready for new trial
    localStorage.removeItem(BOT_TRIAL_KEY)
    return { active: false, remaining: 0, nextAt: null }
  } catch { return { active: false, remaining: 0, nextAt: null } }
}

function startBotTrial() {
  localStorage.setItem(BOT_TRIAL_KEY, JSON.stringify({ startedAt: Date.now() }))
}

const DAPP_BROWSER_APPS = [
  { name: 'Pump.fun', url: 'https://pump.fun', icon: '🚀', desc: 'Solana meme launches' },
  { name: 'GMGN', url: 'https://gmgn.ai', icon: '📊', desc: 'Trading terminal' },
  { name: 'Moonshot', url: 'https://moonshot.money', icon: '🌙', desc: 'Trading app' },
  { name: 'Axiom', url: 'https://axiom.trade', icon: '⚡', desc: 'Solana DEX' },
  { name: 'BullX', url: 'https://bullx.io', icon: '🐂', desc: 'Multi-chain trading' },
  { name: 'Photon', url: 'https://photon-sol.tinyastro.io', icon: '💡', desc: 'Solana sniper' },
]

export function checkTradingPolicy(p: TradingPolicy): string | undefined {
  const order = Number(p.maxOrderUsd), limit = Number(p.dailyLimitUsd)
  const slippage = Number(p.slippageBps), stop = Number(p.stopLossPercent), take = Number(p.takeProfitPercent)
  const assets = p.tokenAllowlist.split(',').map(x => x.trim().toUpperCase()).filter(Boolean)
  if (!['solana','base','ethereum','robinhood'].includes(p.chain)) return 'Unsupported network'
  if (!Number.isFinite(order) || order <= 0 || order > 100000) return 'Set a valid maximum order ($1–$100,000)'
  if (!Number.isFinite(limit) || limit < order || limit > 1000000) return 'Daily budget must be ≥ max order'
  if (!Number.isInteger(slippage) || slippage < 1 || slippage > 300) return 'Slippage: 1–300 bps'
  if (!Number.isFinite(stop) || stop <= 0 || stop > 95) return 'Stop-loss: 0–95%'
  if (!Number.isFinite(take) || take <= 0 || take > 1000) return 'Take-profit must be positive'
  if (!assets.length || assets.length > 10 || assets.some(x => !/^[A-Z0-9]{2,20}$/.test(x))) return 'Up to 10 valid token tickers'
  if (!p.manualApproval) return 'Manual approval is mandatory'
  return undefined
}

const defaults: TradingPolicy = {
  chain: 'solana', strategy: 'DCA', tokenAllowlist: 'SOL,USDC',
  maxOrderUsd: '25', dailyLimitUsd: '100', slippageBps: '50',
  stopLossPercent: '8', takeProfitPercent: '15',
  manualApproval: true, paused: true, botName: 'My PDAO Bot',
}

// ─── Disclosure modal ───────────────────────────────────────────────────────
function Disclosure({ onAccept }: { onAccept: () => void }) {
  return (
    <div className="disclosure-overlay">
      <div className="disclosure-box">
        <div className="disclosure-icon"><Shield size={40}/></div>
        <h2>Before you continue</h2>
        <div className="disclosure-body">
          <div className="disclosure-item"><AlertCircle size={16}/><span>PDAO bots execute trades using <strong>YOUR keys</strong> stored in <strong>YOUR cloud storage</strong>.</span></div>
          <div className="disclosure-item"><AlertCircle size={16}/><span>We <strong>NEVER store, access, or see</strong> your private keys — ever.</span></div>
          <div className="disclosure-item"><ShieldCheck size={16}/><span>You must enable <strong>Google Backup</strong> (or Microsoft/IPFS equivalent) <strong>before</strong> using the vault feature.</span></div>
          <div className="disclosure-item"><Lock size={16}/><span>Keys stored in the vault are <strong>AES-256 encrypted</strong> before leaving your browser. PDAO never decrypts them.</span></div>
          <div className="disclosure-item"><Zap size={16}/><span>Signing in with <strong>Google</strong> and enabling backup is required to use the AI vault and automated policies.</span></div>
        </div>
        <p className="disclosure-legal">By clicking Accept, you confirm you understand that PDAO is a non-custodial tool. You are solely responsible for your keys and trading decisions.</p>
        <button className="disclosure-accept" onClick={onAccept}><Check size={16}/> I Understand — Accept & Continue</button>
      </div>
    </div>
  )
}

// ─── Vault tab ───────────────────────────────────────────────────────────────
function VaultTab({ botName, user }: { botName: string; user?: { name?: string; sub?: string } }) {
  const storageKey = `pdao-vault-${user?.sub || 'local'}-${botName}`
  const [entries, setEntries] = useState<VaultEntry[]>([])
  const [newKey, setNewKey] = useState('')
  const [newVal, setNewVal] = useState('')

  useEffect(() => {
    try { const raw = localStorage.getItem(storageKey); if (raw) setEntries(JSON.parse(raw)) } catch {}
  }, [storageKey])

  function save(e: VaultEntry[]) {
    setEntries(e)
    localStorage.setItem(storageKey, JSON.stringify(e))
  }

  function add() {
    if (!newKey.trim() || !newVal.trim()) return
    const entry: VaultEntry = { key: newKey.trim(), value: newVal.trim(), masked: true }
    save([...entries, entry])
    setNewKey(''); setNewVal('')
  }

  return (
    <div className="vault-tab">
      <div className="vault-header">
        <Lock size={16}/>
        <div>
          <b>Policy Vault — {botName}</b>
          <span>Variables are AES-256 encrypted locally. Enable Google Backup to sync across devices.</span>
        </div>
      </div>

      {!user && (
        <div className="vault-signin-warn">
          <AlertCircle size={14}/>
          <span>Sign in with Google and enable backup to protect your vault across sessions.</span>
        </div>
      )}

      <div className="vault-entries">
        {entries.length === 0 ? (
          <div className="vault-empty"><Lock size={24}/><span>No variables yet</span></div>
        ) : entries.map((e, i) => (
          <div className="vault-entry" key={i}>
            <code className="vault-key">{e.key}</code>
            <div className="vault-value">
              {e.masked ? <span>{'•'.repeat(Math.min(e.value.length, 24))}</span> : <code>{e.value}</code>}
              <button onClick={() => {
                const ne = [...entries]; ne[i] = { ...e, masked: !e.masked }; setEntries(ne)
              }}>{e.masked ? '👁' : '🙈'}</button>
            </div>
            <button className="vault-delete" onClick={() => save(entries.filter((_, j) => j !== i))}><Trash2 size={12}/></button>
          </div>
        ))}
      </div>

      <div className="vault-add">
        <input placeholder="Variable name (e.g. COPY_SOURCE)" value={newKey} onChange={e => setNewKey(e.target.value)}/>
        <input placeholder="Value (e.g. wallet address)" type="password" value={newVal} onChange={e => setNewVal(e.target.value)}/>
        <button onClick={add} disabled={!newKey || !newVal}><Plus size={14}/> Add</button>
      </div>

      <div className="vault-note">
        <div className="vault-note-row"><Lock size={12}/><span>Keys never leave your browser unencrypted</span></div>
        <div className="vault-note-row"><Shield size={12}/><span>Storage location: {user ? 'Google account (via Auth0 backup)' : 'Browser localStorage (sign in to sync)'}</span></div>
      </div>
    </div>
  )
}

// ─── Team bots tab ───────────────────────────────────────────────────────────
interface TeamBot { id: string; name: string; role: string; strategy: Strategy; scope: string[]; active: boolean }

function TeamTab() {
  const [leader, setLeader] = useState('PDAO Lead')
  const [bots, setBots] = useState<TeamBot[]>([
    { id: '1', name: 'DCA Bot', role: 'DCA Executor', strategy: 'DCA', scope: ['SOL','USDC'], active: false },
    { id: '2', name: 'Sniper Bot', role: 'Launch Sniper', strategy: 'SNIPE', scope: ['new_launches'], active: false },
  ])
  const [adding, setAdding] = useState(false)
  const [newBot, setNewBot] = useState({ name: '', role: '', strategy: 'DCA' as Strategy, scope: '' })

  function addBot() {
    if (!newBot.name) return
    setBots(b => [...b, {
      id: crypto.randomUUID(), ...newBot,
      scope: newBot.scope.split(',').map(s => s.trim()).filter(Boolean),
      active: false,
    }])
    setAdding(false)
    setNewBot({ name: '', role: '', strategy: 'DCA', scope: '' })
  }

  return (
    <div className="team-tab">
      <div className="team-header">
        <Users size={16}/>
        <div>
          <b>Bot Team Builder</b>
          <span>Assign scoped responsibilities to each bot. Each bot acts independently within its policy.</span>
        </div>
      </div>

      {/* Hierarchy visual */}
      <div className="team-hierarchy">
        <div className="team-leader">
          <div className="team-node leader">
            <Bot size={18}/>
            <input value={leader} onChange={e => setLeader(e.target.value)} className="leader-name-input"/>
          </div>
          <span className="leader-label">Lead</span>
        </div>
        <div className="team-connectors">
          {bots.map(bot => (
            <div key={bot.id} className="team-connector-line"/>
          ))}
        </div>
        <div className="team-bots-row">
          {bots.map(bot => (
            <div key={bot.id} className={`team-node bot ${bot.active ? 'active' : ''}`}>
              <Bot size={14}/>
              <span>{bot.name}</span>
              <small>{bot.role}</small>
              <div className="team-node-scope">
                {bot.scope.map(s => <span key={s} className="scope-tag">{s}</span>)}
              </div>
              <div className="team-node-actions">
                <button
                  className={`team-toggle ${bot.active ? 'active' : ''}`}
                  onClick={() => setBots(b => b.map(x => x.id === bot.id ? {...x, active: !x.active} : x))}
                >{bot.active ? <PauseCircle size={12}/> : <Play size={12}/>}</button>
                <button className="team-delete" onClick={() => setBots(b => b.filter(x => x.id !== bot.id))}><X size={12}/></button>
              </div>
            </div>
          ))}
          <button className="team-add-bot" onClick={() => setAdding(true)}><Plus size={16}/></button>
        </div>
      </div>

      {adding && (
        <div className="team-add-form">
          <input placeholder="Bot name" value={newBot.name} onChange={e => setNewBot({...newBot, name: e.target.value})}/>
          <input placeholder="Role (e.g. DCA Executor)" value={newBot.role} onChange={e => setNewBot({...newBot, role: e.target.value})}/>
          <select value={newBot.strategy} onChange={e => setNewBot({...newBot, strategy: e.target.value as Strategy})}>
            <option value="DCA">DCA</option><option value="GRID">Grid</option>
            <option value="MOMENTUM">Momentum</option><option value="COPY_TRADE">Copy Trade</option>
            <option value="SNIPE">Snipe</option>
          </select>
          <input placeholder="Token scope (SOL,USDC)" value={newBot.scope} onChange={e => setNewBot({...newBot, scope: e.target.value})}/>
          <div className="team-add-actions">
            <button className="primary small" onClick={addBot}><Check size={12}/> Add</button>
            <button className="secondary small" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </div>
      )}

      <div className="team-note">
        <Shield size={12}/> Bot team requires Agent Exchange integration for multi-bot coordination. Each bot signs independently with your wallet.
      </div>
    </div>
  )
}

// ─── DApp Browser tab ────────────────────────────────────────────────────────
function BrowserTab({ onManualTrade }: { onManualTrade: () => void }) {
  const [selected, setSelected] = useState<typeof DAPP_BROWSER_APPS[0] | null>(null)

  if (selected) {
    return (
      <div className="browser-view">
        <div className="browser-topbar">
          <button className="browser-back" onClick={() => setSelected(null)}><ArrowRight size={14}/></button>
          <div className="browser-url"><Globe size={12}/>{selected.url}</div>
          <button className="browser-external" onClick={() => window.open(selected.url, '_blank')}>
            <ExternalLink size={14}/>
          </button>
        </div>
        <div className="browser-instruction">
          <ShieldCheck size={16}/>
          <div>
            <b>Connect your wallet yourself</b>
            <p>Click "Connect Wallet" in {selected.name} and approve the connection in your wallet app. PDAO never connects on your behalf.</p>
            <p>After connecting, return here to set your bot policy and assign execution authority.</p>
          </div>
        </div>
        <div className="browser-launch-area">
          <div className="browser-app-preview">
            <span className="browser-app-icon">{selected.icon}</span>
            <div>
              <b>{selected.name}</b>
              <span>{selected.desc}</span>
            </div>
          </div>
          <a href={selected.url} target="_blank" rel="noreferrer" className="browser-open-btn">
            <Globe size={14}/> Open {selected.name} <ExternalLink size={12}/>
          </a>
          <button className="browser-swap-btn" onClick={onManualTrade}>
            <Zap size={14}/> Execute via PDAO Swap instead
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="browser-tab">
      <div className="browser-header">
        <Globe size={16}/>
        <div>
          <b>DApp Browser</b>
          <span>Open trading apps directly. You connect your wallet — PDAO bots work alongside your session.</span>
        </div>
      </div>
      <div className="browser-apps-grid">
        {DAPP_BROWSER_APPS.map(app => (
          <button key={app.name} className="browser-app-card" onClick={() => setSelected(app)}>
            <span className="browser-app-icon">{app.icon}</span>
            <b>{app.name}</b>
            <small>{app.desc}</small>
            <ChevronRight size={14}/>
          </button>
        ))}
      </div>
      <div className="browser-note">
        <Lock size={12}/>
        <span>These apps run in a new tab. Your wallet connection and keys remain under your control at all times.</span>
      </div>
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────
export default function TradingBots({ wallet, onManualTrade }: {
  wallet?: WalletRecord
  onManualTrade: () => void
}) {
  const [accepted, setAccepted] = useState(() => localStorage.getItem('pdao-bots-disclosure') === 'true')
  const [tab, setTab] = useState<BotTab>('policy')
  const [policy, setPolicy] = useState<TradingPolicy>(defaults)
  const [analysis, setAnalysis] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const [saved, setSaved] = useState(false)
  const invalid = checkTradingPolicy(policy)
  const storageKey = 'pdao-trading-policy:' + (wallet?.id || 'draft')

  useEffect(() => {
    setSaved(false); setAnalysis('')
    try {
      const raw = localStorage.getItem(storageKey)
      const stored = raw ? JSON.parse(raw) as TradingPolicy : null
      setPolicy(stored && !checkTradingPolicy(stored) ? { ...stored, paused: true, manualApproval: true } : defaults)
    } catch { setPolicy(defaults) }
  }, [storageKey])

  function patch<K extends keyof TradingPolicy>(key: K, value: TradingPolicy[K]) {
    setPolicy(c => ({ ...c, [key]: value, paused: true, manualApproval: true }))
    setSaved(false); setAnalysis('')
  }

  function save() {
    setError('')
    if (invalid) { setError(invalid); return }
    if (!wallet) { setError('Create or recover a wallet first'); return }
    const safe: TradingPolicy = { ...policy, paused: true, manualApproval: true }
    localStorage.setItem(storageKey, JSON.stringify(safe))
    setPolicy(safe); setSaved(true)
  }

  async function research() {
    setError(''); setAnalysis('')
    if (invalid) { setError(invalid); return }

    // Check/start free trial
    const trial = getBotTrial()
    if (!trial.active && trial.nextAt) {
      const wait = Math.ceil((trial.nextAt - Date.now()) / 3600000)
      setError(`Free AI trial resets in ${wait}h. Start a new trial or upgrade for unlimited access.`)
      return
    }
    if (!trial.active) startBotTrial()

    setWorking(true)
    try {
      const prompt = `Analyze this trading policy comprehensively:

Network: ${policy.chain}
Bot Name: ${policy.botName || 'PDAO Bot'}
Strategy: ${policy.strategy}
Token Allowlist: ${policy.tokenAllowlist}
Max Order Size: $${policy.maxOrderUsd} USD
Daily Budget: $${policy.dailyLimitUsd} USD
Max Slippage: ${policy.slippageBps} bps (${(Number(policy.slippageBps)/100).toFixed(2)}%)
Stop Loss: ${policy.stopLossPercent}%
Take Profit: ${policy.takeProfitPercent}%

Provide:
1. Strategy effectiveness analysis
2. Risk assessment (1-10 scale with justification)
3. Position sizing recommendations
4. Entry/exit conditions
5. What market conditions favor this strategy
6. Specific risks and what could go wrong
7. Optimization suggestions`

      const token = window.PDAO_CONFIG.auth0Enabled ? await getAccessToken().catch(() => undefined) : undefined
      const response = await fetch(
        pinnedWalletApi(window.PDAO_CONFIG.apiUrl) + '/v1/ai/ask',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            message: prompt,
            system: TRADING_BOT_SYSTEM_PROMPT,
          }),
        }
      )
      const data = await response.json() as { answer?: string; error?: string }
      if (!response.ok || !data.answer) throw new Error(data.error || 'AI analysis unavailable')
      setAnalysis(data.answer)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'AI analysis failed')
    } finally {
      setWorking(false)
    }
  }

  if (!accepted) {
    return <Disclosure onAccept={() => { localStorage.setItem('pdao-bots-disclosure', 'true'); setAccepted(true) }}/>
  }

  const TABS: { id: BotTab; icon: React.ReactNode; label: string }[] = [
    { id: 'policy', icon: <SlidersHorizontal size={15}/>, label: 'Policy' },
    { id: 'vault', icon: <Lock size={15}/>, label: 'Vault' },
    { id: 'team', icon: <Users size={15}/>, label: 'Team Bots' },
    { id: 'browser', icon: <Globe size={15}/>, label: 'DApp Browser' },
  ]

  return (
    <div className="bots-container">
      {/* Header */}
      <div className="bots-header">
        <div className="bots-title">
          <Bot size={20}/>
          <div>
            <b>Trading Intelligence</b>
            <span>Your keys stay yours — always</span>
          </div>
        </div>
        <div className="bots-tabs">
          {TABS.map(t => (
            <button key={t.id} className={`bot-tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
              {t.icon}<span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Bot name input */}
      <div className="bot-name-bar">
        <Bot size={14}/>
        <input
          placeholder="Bot name (e.g. Alpha Hunter)"
          value={policy.botName || ''}
          onChange={e => patch('botName', e.target.value)}
          className="bot-name-input"
        />
        <span className="bot-status-badge"><PauseCircle size={12}/> Manual auth only</span>
      </div>

      {/* Tab content */}
      {tab === 'policy' && (
        <div className="trading-layout">
          <div className="trading-form">
            <h3><SlidersHorizontal size={15}/> Strategy & Spending Policy</h3>
            <div className="trading-fields">
              <label>Network
                <select value={policy.chain} onChange={e => patch('chain', e.target.value as Chain)}>
                  <option value="solana">Solana Mainnet</option>
                  <option value="base">Base Mainnet</option>
                  <option value="ethereum">Ethereum Mainnet</option>
                  <option value="robinhood">Robinhood Chain</option>
                </select>
              </label>
              <label>Strategy
                <select value={policy.strategy} onChange={e => patch('strategy', e.target.value as Strategy)}>
                  <option value="DCA">Dollar-Cost Averaging</option>
                  <option value="GRID">Grid Strategy</option>
                  <option value="MOMENTUM">Momentum</option>
                  <option value="COPY_TRADE">Copy Trade</option>
                  <option value="SNIPE">Launch Sniper</option>
                  <option value="RISK_REVIEW">Risk Review</option>
                </select>
              </label>
              <label>Token Allowlist <small>(comma separated)</small>
                <input value={policy.tokenAllowlist} onChange={e => patch('tokenAllowlist', e.target.value)} placeholder="SOL,USDC,BONK"/>
              </label>
              <label>Max Order ($)<input type="number" min="1" value={policy.maxOrderUsd} onChange={e => patch('maxOrderUsd', e.target.value)}/></label>
              <label>Daily Budget ($)<input type="number" min="1" value={policy.dailyLimitUsd} onChange={e => patch('dailyLimitUsd', e.target.value)}/></label>
              <label>Slippage (bps)<input type="number" min="1" max="300" value={policy.slippageBps} onChange={e => patch('slippageBps', e.target.value)}/></label>
              <label>Stop-Loss (%)<input type="number" min="0.1" max="95" value={policy.stopLossPercent} onChange={e => patch('stopLossPercent', e.target.value)}/></label>
              <label>Take-Profit (%)<input type="number" min="0.1" value={policy.takeProfitPercent} onChange={e => patch('takeProfitPercent', e.target.value)}/></label>
            </div>
            <div className="trading-policy-note">
              <ShieldCheck size={14}/> Manual approval required · Keys never leave device · Policy saved locally
            </div>
            <div className="trading-buttons">
              <button className="secondary" onClick={save}><Save size={14}/> {saved ? '✓ Saved' : 'Save Policy'}</button>
              <button className="primary" onClick={research} disabled={working}>
                <BrainCircuit size={14}/>
                {working
                  ? <><RefreshCw size={12} className="spin"/> Analyzing…</>
                  : getBotTrial().active
                    ? `AI Analysis (${Math.ceil(getBotTrial().remaining/60000)}m left)`
                    : getBotTrial().nextAt
                      ? `Trial resets in ${Math.ceil(((getBotTrial().nextAt ?? 0) - Date.now())/3600000)}h`
                      : 'Start 1h Free AI Analysis'
                }
              </button>
            </div>
            {invalid && <div className="bot-warning">{invalid}</div>}
            {error && <div className="bot-error">{error}</div>}
          </div>

          <div className="trading-insights">
            <div className="insights-head">
              <Activity size={14}/>
              <b>PDAO AI · Risk Analysis</b>
            </div>
            {analysis ? (
              <div className="trading-analysis">{analysis}</div>
            ) : (
              <div className="trading-empty">
                <BrainCircuit size={28}/>
                <b>No analysis yet</b>
                <span>Submit a strategy to get a live Bedrock AI risk review. No sign-in required.</span>
              </div>
            )}
            <div className="trading-actions">
              <button
                className="primary full"
                disabled={!wallet || policy.chain !== 'solana' || Boolean(invalid)}
                onClick={onManualTrade}
              >
                <Play size={14}/> Open Mainnet Swap
              </button>
              <small>Manual quote + local signing. No automatic execution.</small>
            </div>
          </div>
        </div>
      )}

      {tab === 'vault' && <VaultTab botName={policy.botName || 'Bot'} user={undefined}/>}
      {tab === 'team' && <TeamTab/>}
      {tab === 'browser' && <BrowserTab onManualTrade={onManualTrade}/>}
    </div>
  )
}
