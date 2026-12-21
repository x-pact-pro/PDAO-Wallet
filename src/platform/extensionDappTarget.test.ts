import { afterEach, describe, expect, it, vi } from 'vitest'
import { extensionBackgroundUrl, extensionDappTarget } from './extensionDappTarget'

afterEach(() => vi.unstubAllGlobals())

describe('extension dApp target', () => {
  it('uses the Firefox toolbar opener instead of the wallet tab', async () => {
    const site = { id: 7, url: 'https://dapp.example/' }
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9, openerTabId: 7 })), get: vi.fn(async () => site), query: vi.fn() }
    expect(await extensionDappTarget(tabs as never, 'moz-extension:')).toBe(site)
    expect(tabs.get).toHaveBeenCalledWith(7)
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it('requires a toolbar source instead of guessing another open tab', async () => {
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9 })), get: vi.fn(), query: vi.fn() }
    await expect(extensionDappTarget(tabs as never, 'moz-extension:')).rejects.toThrow('toolbar button')
    expect(tabs.get).not.toHaveBeenCalled()
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it('propagates a closed original tab without selecting a replacement', async () => {
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9, openerTabId: 7 })), get: vi.fn(async () => { throw Error('Tab closed') }), query: vi.fn() }
    await expect(extensionDappTarget(tabs as never, 'moz-extension:')).rejects.toThrow('Tab closed')
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it('keeps Chrome side panel selection unchanged', async () => {
    const site = { id: 7, url: 'https://dapp.example/' }
    const tabs = { getCurrent: vi.fn(async () => undefined), get: vi.fn(), query: vi.fn(async () => [site]) }
    expect(await extensionDappTarget(tabs as never, 'chrome-extension:')).toBe(site)
    expect(tabs.query).toHaveBeenCalledWith({ active: true, lastFocusedWindow: true })
    expect(tabs.get).not.toHaveBeenCalled()
  })

  it('uses the Firefox SDK background window URL for the privileged sender', async () => {
    vi.stubGlobal('chrome', { runtime: { getBackgroundPage: (callback: (page: unknown) => void) => callback({ location: { href: 'moz-extension://fixture/_generated_background_page.html' } }) } })
    expect(await extensionBackgroundUrl('moz-extension:')).toBe('moz-extension://fixture/_generated_background_page.html')
  })

  it('does not authorize a missing or unavailable Firefox background page', async () => {
    vi.stubGlobal('chrome', { runtime: { lastError: { message: 'unavailable' }, getBackgroundPage: (callback: (page: unknown) => void) => callback(undefined) } })
    expect(await extensionBackgroundUrl('moz-extension:')).toBeUndefined()
  })
})
