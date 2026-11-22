import type { PrivacyMode } from './localMandate'

export const defaultBotPolicy = {
  name: 'My PDAO Bot', network: 'Solana Mainnet', strategy: 'Momentum', tokens: 'SOL, USDC',
  maxOrder: '25', dailyBudget: '100', slippage: '50', stopLoss: '8', takeProfit: '15',
  privacyMode: 'public_only' as PrivacyMode,
}
export type BotPolicy = typeof defaultBotPolicy
const legacyKey = 'pdao-bot-policy-v1'

export function botPolicyKey(accountScope: string) {
  return `pdao-bot-policy-v2:${encodeURIComponent(accountScope)}`
}

export function readBotPolicy(accountScope: string): BotPolicy {
  try {
    const scoped = localStorage.getItem(botPolicyKey(accountScope))
    const raw = scoped ?? localStorage.getItem(legacyKey)
    if (raw === null) return { ...defaultBotPolicy }
    const parsed = JSON.parse(raw)
    const policy = { ...defaultBotPolicy }
    for (const key of Object.keys(policy) as (keyof BotPolicy)[]) {
      if (key !== 'privacyMode' && typeof parsed?.[key] === 'string') policy[key] = parsed[key]
    }
    if (scoped !== null) {
      const mode = parsed?.privacyMode
      policy.privacyMode = mode === 'mixed' || mode === 'public_only' ? mode : 'private_only'
    }
    return policy
  } catch {
    return { ...defaultBotPolicy, privacyMode: 'private_only' }
  }
}

export function saveBotPolicy(accountScope: string, policy: BotPolicy) {
  localStorage.setItem(botPolicyKey(accountScope), JSON.stringify(policy))
}
