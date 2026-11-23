import type { PrivacyMode } from './localMandate'

export const defaultBotPolicy = {
  name: 'My PDAO Bot', network: 'Solana Mainnet', strategy: 'Momentum', tokens: 'SOL, USDC',
  maxOrder: '25', dailyBudget: '100', slippage: '50', stopLoss: '8', takeProfit: '15',
  privacyMode: 'public_only' as PrivacyMode,
}
export type BotPolicy = typeof defaultBotPolicy
const legacyKey = 'pdao-bot-policy-v1'

// These are the inclusive limits accepted by the assistant's planning contract.
export const botLimitFields = [
  { key: 'maxOrder', label: 'Maximum order (USD)', maximum: 1_000_000 },
  { key: 'dailyBudget', label: 'Daily strategy budget (USD)', maximum: 1_000_000 },
  { key: 'slippage', label: 'Slippage (basis points)', maximum: 10_000 },
  { key: 'stopLoss', label: 'Stop-loss (%)', maximum: 1_000 },
  { key: 'takeProfit', label: 'Take-profit (%)', maximum: 1_000 },
] as const
type LimitKey = typeof botLimitFields[number]['key']

export function parseBotLimit(raw: string, maximum: number): number | undefined {
  const text = raw.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined
  const value = Number(text)
  return Number.isFinite(value) && value <= maximum ? value : undefined
}

export function botLimitErrors(policy: BotPolicy): Partial<Record<LimitKey, string>> {
  const errors: Partial<Record<LimitKey, string>> = {}
  for (const { key, maximum } of botLimitFields) {
    const raw = policy[key]
    if (raw.trim() && parseBotLimit(raw, maximum) === undefined) {
      errors[key] = `Enter a number from 0 to ${maximum.toLocaleString('en-US')}, or leave this blank.`
    }
  }
  return errors
}

export function botPolicyKey(accountScope: string) {
  return `pdao-bot-policy-v2:${encodeURIComponent(accountScope)}`
}

export function readBotPolicyState(accountScope: string) {
  try {
    const scoped = localStorage.getItem(botPolicyKey(accountScope))
    const raw = scoped ?? localStorage.getItem(legacyKey)
    if (raw === null) return { value: { ...defaultBotPolicy }, saved: false }
    const parsed = JSON.parse(raw)
    const policy = { ...defaultBotPolicy }
    for (const key of Object.keys(policy) as (keyof BotPolicy)[]) {
      if (key !== 'privacyMode' && typeof parsed?.[key] === 'string') policy[key] = parsed[key]
    }
    for (const { key } of botLimitFields) {
      // Preserve old numeric values for review. A malformed value must never become a default spending limit.
      if (parsed && Object.hasOwn(parsed, key) && typeof parsed[key] !== 'string') {
        policy[key] = typeof parsed[key] === 'number' ? String(parsed[key]) : ''
      }
    }
    if (scoped !== null) {
      const mode = parsed?.privacyMode
      policy.privacyMode = mode === 'mixed' || mode === 'public_only' ? mode : 'private_only'
    }
    const saved = scoped !== null && Object.entries(policy).every(([key, v]) => parsed?.[key] === v)
      && Object.keys(botLimitErrors(policy)).length === 0
    return { value: policy, saved }
  } catch {
    return { value: { ...defaultBotPolicy, privacyMode: 'private_only' as const }, saved: false }
  }
}

export function readBotPolicy(accountScope: string): BotPolicy {
  return readBotPolicyState(accountScope).value
}

export function saveBotPolicy(accountScope: string, policy: BotPolicy) {
  const errors = botLimitErrors(policy)
  for (const { key, label } of botLimitFields) {
    if (errors[key]) throw new Error(`${label}: ${errors[key]}`)
  }
  localStorage.setItem(botPolicyKey(accountScope), JSON.stringify(policy))
}
