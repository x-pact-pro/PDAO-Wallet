import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { botLimitErrors, botLimitFields, botPolicyKey, defaultBotPolicy, readBotPolicy, readBotPolicyState, saveBotPolicy } from './botPolicy'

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

it.each(botLimitFields)('validates both inclusive bounds for $label and preserves an existing policy', ({ key, maximum }) => {
  saveBotPolicy('owner', defaultBotPolicy)
  for (const invalid of ['-1', 'not-a-number', '0x10', 'Infinity', '1e9999', String(maximum + 0.01)]) {
    const draft = { ...defaultBotPolicy, [key]: invalid }
    expect(botLimitErrors(draft)[key]).toBeTruthy()
    expect(() => saveBotPolicy('owner', draft)).toThrow()
    expect(readBotPolicyState('owner')).toEqual({ value: defaultBotPolicy, saved: true })
  }
  for (const allowed of ['0', '.125', '', '   ', ' 1.5e1 ', String(maximum)]) {
    const draft = { ...defaultBotPolicy, [key]: allowed }
    saveBotPolicy('owner', draft)
    expect(readBotPolicyState('owner')).toEqual({ value: draft, saved: true })
  }
})

it('opens legacy invalid limits for correction without rewriting stored data or labelling them saved', () => {
  const damaged = { ...defaultBotPolicy, maxOrder: 'no', dailyBudget: '-1', name: 'Existing bot', privacyMode: 'private_only' }
  const raw = JSON.stringify(damaged)
  for (const key of [botPolicyKey('owner'), 'pdao-bot-policy-v1']) {
    values.clear()
    values.set(key, raw)
    const state = readBotPolicyState('owner')
    expect(state.saved).toBe(false)
    expect(state.value).toMatchObject({ name: 'Existing bot', maxOrder: 'no', dailyBudget: '-1' })
    expect(Object.keys(botLimitErrors(state.value))).toEqual(['maxOrder', 'dailyBudget'])
    expect([...values.entries()]).toEqual([[key, raw]])
    saveBotPolicy('owner', { ...state.value, maxOrder: '2', dailyBudget: '' })
    expect(readBotPolicyState('owner').saved).toBe(true)
  }
})

it('avoids defaulting malformed stored amounts to a spending limit and retains valid old numeric data for review', () => {
  for (const amount of [null, {}, false]) {
    values.set(botPolicyKey('owner'), JSON.stringify({ ...defaultBotPolicy, maxOrder: amount, dailyBudget: 0 }))
    expect(readBotPolicyState('owner')).toMatchObject({ saved: false, value: { maxOrder: '', dailyBudget: '0' } })
  }
})
