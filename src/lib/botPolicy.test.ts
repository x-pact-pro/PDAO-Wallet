import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botPolicyKey, defaultBotPolicy, readBotPolicy, saveBotPolicy } from './botPolicy'

let values: Map<string, string>
beforeEach(() => {
  values = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  })
})
afterEach(() => vi.unstubAllGlobals())

it('starts public and preserves existing strategy fields without importing a legacy privacy permission', () => {
  expect(readBotPolicy('guest')).toEqual(defaultBotPolicy)
  values.set('pdao-bot-policy-v1', JSON.stringify({ maxOrder: '12', name: 'Scout', privacyMode: 'mixed' }))
  expect(readBotPolicy('customer/a')).toEqual({ ...defaultBotPolicy, name: 'Scout', maxOrder: '12' })
  expect(values.size).toBe(1)
})

it('restores the selected privacy mode only for the customer who saved the policy', () => {
  saveBotPolicy('customer/a', { ...defaultBotPolicy, privacyMode: 'private_only' })
  saveBotPolicy('customer%2Fa', { ...defaultBotPolicy, privacyMode: 'mixed' })
  expect(readBotPolicy('customer/a').privacyMode).toBe('private_only')
  expect(readBotPolicy('customer%2Fa').privacyMode).toBe('mixed')
  expect(readBotPolicy('guest').privacyMode).toBe('public_only')
})

it('cannot broaden a corrupt or unrecognized saved privacy choice', () => {
  for (const damaged of ['', '{', 'null', '{}', '{"privacyMode":"automatic"}']) {
    values.set(botPolicyKey('customer'), damaged)
    expect(readBotPolicy('customer').privacyMode).toBe('private_only')
  }
})

it('surfaces a failed write and preserves the previous private policy', () => {
  saveBotPolicy('customer', { ...defaultBotPolicy, privacyMode: 'private_only' })
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('storage full') })
  expect(() => saveBotPolicy('customer', { ...defaultBotPolicy, privacyMode: 'mixed' })).toThrow('storage full')
  expect(readBotPolicy('customer').privacyMode).toBe('private_only')
})
