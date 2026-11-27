import { describe, expect, it } from 'vitest'
import {
  applyInterfacePreferences,
  DEFAULT_INTERFACE_PREFERENCES,
  readInterfacePreferences,
  saveInterfacePreferences,
} from './interfacePreferences'

function memoryStorage(initial?: string) {
  let value = initial ?? null
  return {
    getItem: (_key: string) => value,
    setItem: (_key: string, next: string) => { value = next },
    read: () => value,
  }
}

describe('interface preferences', () => {
  it('uses defaults for missing or malformed local preferences', () => {
    expect(readInterfacePreferences(memoryStorage())).toEqual(DEFAULT_INTERFACE_PREFERENCES)
    expect(readInterfacePreferences(memoryStorage('{broken'))).toEqual(DEFAULT_INTERFACE_PREFERENCES)
  })

  it('accepts only supported density and boolean motion settings', () => {
    expect(readInterfacePreferences(memoryStorage(JSON.stringify({
      density: 'compact',
      reduceMotion: true,
      rpcUrl: 'https://must-not-be-preserved.invalid',
    })))).toEqual({ density: 'compact', reduceMotion: true })
    expect(readInterfacePreferences(memoryStorage(JSON.stringify({
      density: 'unexpected',
      reduceMotion: 'yes',
    })))).toEqual(DEFAULT_INTERFACE_PREFERENCES)
  })

  it('saves only the two local presentation preferences', () => {
    const storage = memoryStorage()
    saveInterfacePreferences({ density: 'compact', reduceMotion: true }, storage)
    expect(JSON.parse(storage.read()!)).toEqual({ density: 'compact', reduceMotion: true })
  })

  it('applies presentation preferences to the document root', () => {
    const root = { dataset: {} as Record<string, string> }
    applyInterfacePreferences({ density: 'compact', reduceMotion: true }, root)
    expect(root.dataset).toEqual({ density: 'compact', reduceMotion: 'true' })
  })
})
