import { afterEach, describe, expect, it, vi } from 'vitest'
import { extensionBackgroundUrl, extensionDappTarget } from './extensionDappTarget'

afterEach(() => vi.unstubAllGlobals())

describe('extension dApp target', () => {
  it('uses the Firefox toolbar association even when the wallet has no opener', async () => {
    const site = { id: 7, url: 'https://dapp.example/' }
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9 })), get: vi.fn(async () => site), query: vi.fn() }
    const runtime = { sendMessage: vi.fn(async () => ({ tabId: 7 })) }
    expect(await extensionDappTarget(tabs as never, 'moz-extension:', runtime as never)).toBe(site)
    expect(runtime.sendMessage).toHaveBeenCalledWith({ type: 'PDAO_FIREFOX_DAPP_TARGET' })
    expect(tabs.get).toHaveBeenCalledWith(7)
    expect(tabs.getCurrent).not.toHaveBeenCalled()
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it.each([undefined, {}, { tabId: null }, { tabId: '7' }, { tabId: -1 }, { tabId: 7.5 }])(
    'requires a recorded toolbar source and does not guess another open tab: %j', async target => {
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9, openerTabId: 8 })), get: vi.fn(), query: vi.fn() }
    const runtime = { sendMessage: vi.fn(async () => target) }
    await expect(extensionDappTarget(tabs as never, 'moz-extension:', runtime as never)).rejects.toThrow('toolbar button')
    expect(tabs.get).not.toHaveBeenCalled()
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it('propagates a closed original tab without selecting a replacement', async () => {
    const tabs = { getCurrent: vi.fn(async () => ({ id: 9, openerTabId: 7 })), get: vi.fn(async () => { throw Error('Tab closed') }), query: vi.fn() }
    const runtime = { sendMessage: vi.fn(async () => ({ tabId: 7 })) }
    await expect(extensionDappTarget(tabs as never, 'moz-extension:', runtime as never)).rejects.toThrow('Tab closed')
    expect(tabs.query).not.toHaveBeenCalled()
  })

  it('propagates a failed background lookup instead of selecting the current tab', async () => {
    const tabs = { getCurrent: vi.fn(), get: vi.fn(), query: vi.fn() }
    const runtime = { sendMessage: vi.fn(async () => { throw Error('Background unavailable') }) }
    await expect(extensionDappTarget(tabs as never, 'moz-extension:', runtime as never)).rejects.toThrow('Background unavailable')
    expect(tabs.get).not.toHaveBeenCalled()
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
