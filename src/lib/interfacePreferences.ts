export type InterfaceDensity = 'comfortable' | 'compact'

export type InterfacePreferences = {
  density: InterfaceDensity
  reduceMotion: boolean
}

const STORAGE_KEY = 'pdao.interface-preferences.v1'
export const DEFAULT_INTERFACE_PREFERENCES: InterfacePreferences = {
  density: 'comfortable',
  reduceMotion: false,
}

export function readInterfacePreferences(storage?: Pick<Storage, 'getItem'>): InterfacePreferences {
  try {
    const raw = (storage ?? window.localStorage).getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_INTERFACE_PREFERENCES }
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { ...DEFAULT_INTERFACE_PREFERENCES }
    }
    const record = value as Record<string, unknown>
    return {
      density: record.density === 'compact' ? 'compact' : 'comfortable',
      reduceMotion: record.reduceMotion === true,
    }
  } catch {
    return { ...DEFAULT_INTERFACE_PREFERENCES }
  }
}

export function saveInterfacePreferences(
  preferences: InterfacePreferences,
  storage?: Pick<Storage, 'setItem'>,
): void {
  const target = storage ?? window.localStorage
  target.setItem(STORAGE_KEY, JSON.stringify({
    density: preferences.density === 'compact' ? 'compact' : 'comfortable',
    reduceMotion: preferences.reduceMotion === true,
  }))
}

export function applyInterfacePreferences(
  preferences: InterfacePreferences,
  root: Pick<HTMLElement, 'dataset'> = document.documentElement,
): void {
  root.dataset.density = preferences.density
  root.dataset.reduceMotion = preferences.reduceMotion ? 'true' : 'false'
}
