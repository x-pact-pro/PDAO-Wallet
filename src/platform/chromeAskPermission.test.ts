import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { checkChromeAskAccess, hasChromeAskAccess, isChromeAskPage, requestChromeAskAccess } from './chromeAskPermission'

const origin = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
const exact = { origins: [origin + '/*'] }

function fixture(granted: boolean) {
  const contains = vi.fn(async () => granted)
  const request = vi.fn(async () => granted)
  return { contains, request }
}

describe('Chrome Ask host permission', () => {
  it('keeps initial host grants empty and declares the exact API origin as optional', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../platforms/chrome/manifest.json', import.meta.url), 'utf8'))
    expect(manifest.host_permissions ?? []).toEqual([])
    expect(manifest.optional_host_permissions).toContain(exact.origins[0])
    expect(manifest.optional_host_permissions.some((p: string) => p.includes('*://') || p.startsWith('https://*.'))).toBe(false)
  })
  it('runs only in an extension page', () => {
    for (const protocol of ['http:', 'https:', 'capacitor:', 'chrome-extension:']) {
      vi.stubGlobal('location', { protocol })
      try { expect(isChromeAskPage()).toBe(protocol === 'chrome-extension:') } finally { vi.unstubAllGlobals() }
    }
  })
  it.each([false, true])('checks without requesting and passes browser consent through (%s)', async granted => {
    const permissions = fixture(granted)
    await expect(hasChromeAskAccess(permissions)).resolves.toBe(granted)
    expect(permissions.contains).toHaveBeenCalledWith(exact)
    expect(permissions.request).not.toHaveBeenCalled()
    await expect(requestChromeAskAccess(permissions)).resolves.toBe(granted)
    expect(permissions.request).toHaveBeenCalledWith(exact)
  })
  it('blocks an edited endpoint and requires fresh access on each send', async () => {
    const permissions = fixture(true)
    await expect(checkChromeAskAccess(origin + '.invalid', permissions)).rejects.toThrow('address')
    expect(permissions.contains).not.toHaveBeenCalled()
    await expect(checkChromeAskAccess(origin, permissions)).resolves.toBeUndefined()
    permissions.contains.mockResolvedValue(false)
    await expect(checkChromeAskAccess(origin, permissions)).rejects.toThrow('Allow Wallet API access')
    expect(permissions.request).not.toHaveBeenCalled()
  })
})
