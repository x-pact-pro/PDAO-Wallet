import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTeamBots, saveTeamBots, teamBotsKey, type TeamBot } from './teamBots'

let values: Map<string, string>

beforeEach(() => {
  values = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  })
})

afterEach(() => vi.unstubAllGlobals())

const bot: TeamBot = {
  id: 'scout-custom',
  name: 'Market Scout',
  role: 'Research',
  strategy: 'Momentum',
  scope: 'Read-only signals',
  enabled: true,
  routeId: 'research.asset',
}

describe('account-scoped team bot preferences', () => {
  it('keeps one account’s team profiles out of another account', () => {
    saveTeamBots('customer/a', [bot])
    expect(teamBotsKey('customer/a')).not.toBe(teamBotsKey('customer/b'))
    expect(readTeamBots('customer/a')).toEqual([bot])
    expect(readTeamBots('customer/b').map(item => item.id)).toEqual(['scout', 'risk'])
  })

  it('does not restore an enabled preference without a catalog route', () => {
    values.set(teamBotsKey('customer'), JSON.stringify([{ ...bot, routeId: undefined }]))
    expect(readTeamBots('customer')).toEqual([{ ...bot, routeId: undefined, enabled: false }])
  })

  it('falls back to safe defaults for malformed or ambiguous stored profiles', () => {
    const defaults = ['scout', 'risk']
    for (const damaged of ['{', 'null', JSON.stringify([{ ...bot }, { ...bot }]), JSON.stringify([{ ...bot, enabled: 'yes' }])]) {
      values.set(teamBotsKey('customer'), damaged)
      expect(readTeamBots('customer').map(item => item.id)).toEqual(defaults)
      expect(readTeamBots('customer').every(item => !item.enabled)).toBe(true)
    }
  })
})
