export type TeamBot = {
  id: string
  name: string
  role: string
  strategy: string
  scope: string
  enabled: boolean
  routeId?: string
}

const defaultTeamBots: TeamBot[] = [
  { id: 'scout', name: 'Market Scout', role: 'Research', strategy: 'Momentum watch', scope: 'Public market signals', enabled: false },
  { id: 'risk', name: 'Risk Analyst', role: 'Risk review', strategy: 'Liquidity & holder review', scope: 'Read-only evidence', enabled: false },
]

export function teamBotsKey(accountScope: string) {
  return `pdao-team-bots-v1:${encodeURIComponent(accountScope)}`
}

function cloneDefaults() {
  return defaultTeamBots.map(bot => ({ ...bot }))
}

function isTeamBot(value: unknown): value is TeamBot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const bot = value as Partial<TeamBot>
  return typeof bot.id === 'string' && bot.id.trim().length > 0
    && typeof bot.name === 'string'
    && typeof bot.role === 'string'
    && typeof bot.strategy === 'string'
    && typeof bot.scope === 'string'
    && typeof bot.enabled === 'boolean'
    && (bot.routeId === undefined || typeof bot.routeId === 'string')
}

export function readTeamBots(accountScope: string): TeamBot[] {
  try {
    const raw = localStorage.getItem(teamBotsKey(accountScope))
    if (raw === null) return cloneDefaults()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every(isTeamBot)) return cloneDefaults()
    const ids = parsed.map(bot => bot.id)
    if (new Set(ids).size !== ids.length) return cloneDefaults()
    // A restored preference is never a trading permission; profiles need a route
    // and each eventual transaction still requires its own wallet approval.
    return parsed.map(bot => ({
      ...bot,
      enabled: bot.enabled && Boolean(bot.routeId?.trim()),
      ...(bot.routeId === undefined ? {} : { routeId: bot.routeId }),
    }))
  } catch {
    return cloneDefaults()
  }
}

export function saveTeamBots(accountScope: string, bots: TeamBot[]) {
  if (!Array.isArray(bots) || !bots.every(isTeamBot) || new Set(bots.map(bot => bot.id)).size !== bots.length) {
    throw new Error('Invalid team bot preferences.')
  }
  localStorage.setItem(teamBotsKey(accountScope), JSON.stringify(bots))
}
