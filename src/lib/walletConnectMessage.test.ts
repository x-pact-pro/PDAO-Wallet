import { describe, expect, it } from 'vitest'
import { previewWalletConnectMessage, walletConnectMessageBytes } from './walletConnectMessage'

describe('WalletConnect message review', () => {
  it('renders all bytes of a binary message instead of truncating the approval preview', () => {
    const bytes = Uint8Array.from({ length: 1_300 }, (_, index) => index % 2 ? 0x61 : 0xff)
    const value = `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
    const preview = previewWalletConnectMessage(value)

    expect(walletConnectMessageBytes(value)).toEqual(bytes)
    expect(preview).toContain('Binary message · 1300 bytes')
    expect(preview).toContain(`0x${'ff61'.repeat(650)}`)
    expect(preview).not.toContain('…')
  })

  it('shows a complete readable UTF-8 message', () => {
    expect(previewWalletConnectMessage('Approve this exact text')).toBe('Approve this exact text')
  })

  it('does not hide a BOM or bidi formatting in an EVM message preview', () => {
    expect(previewWalletConnectMessage('0xefbbbf416363657074')).toContain('0xefbbbf416363657074')
    expect(previewWalletConnectMessage('Accept\u202e123')).toContain('Binary message')
  })
})
