const sections = [
  'overview', 'markets', 'prediction-launchpad', 'trade', 'alpha', 'exchange', 'wallet',
  'bots', 'payments', 'cards', 'identity', 'settings', 'help', 'ask',
] as const

export type Section = typeof sections[number]

const aliases = new Map<string, Section>([
  ['trading-bots', 'bots'], ['agent-exchange', 'exchange'],
  ['privatepay', 'payments'], ['security', 'identity'],
])

export function sectionFromHash(hash: string): Section {
  const name = hash.replace(/^#/, '')
  const entry = /^(trade|wallet|payments|help)\?/.exec(name)
  if (entry) return entry[1] as Section
  return sections.find(section => section === name) ?? aliases.get(name) ?? 'overview'
}
