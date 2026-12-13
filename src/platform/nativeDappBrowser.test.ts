import { describe, expect, it } from 'vitest'
import { validDappBrowserUrl } from './nativeDappBrowser'

describe('validDappBrowserUrl', () => {
  it('normalizes a hostname to HTTPS', () => {
    expect(validDappBrowserUrl('app.example')).toBe('https://app.example/')
    expect(validDappBrowserUrl(' https://app.example/trade ')).toBe('https://app.example/trade')
  })

  it.each([
    'http://app.example',
    'javascript:alert(1)',
    'https://user:password@app.example',
    'ftp://app.example',
    'https://',
    `https://${'a'.repeat(2048)}`,
  ])('rejects an unsafe or invalid address: %s', value => {
    expect(validDappBrowserUrl(value)).toBeUndefined()
  })
})
