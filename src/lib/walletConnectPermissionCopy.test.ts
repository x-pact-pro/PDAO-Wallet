import { describe, expect, it } from 'vitest'
import { displayWalletKitActions, displayWalletKitNetwork, displayWalletKitNetworks } from './walletConnectPermissionCopy'
import { PDAO_WALLETKIT_CHAINS } from './walletConnectWalletKit'

describe('customer-facing app permission copy', () => {
  it('uses network names instead of protocol chain identifiers', () => {
    expect(displayWalletKitNetworks(['eip155:1', 'eip155:8453', PDAO_WALLETKIT_CHAINS.solana]))
      .toBe('Ethereum, Base, Solana')
    expect(displayWalletKitNetwork('eip155:11155111')).toBe('Unsupported network')
    expect(displayWalletKitNetwork('vendor:secret-value')).not.toContain('vendor:')
  })

  it('describes supported actions in plain language and hides unknown action names', () => {
    expect(displayWalletKitActions(['eth_accounts', 'personal_sign', 'eth_sendTransaction']))
      .toBe('View the selected wallet address; Ask you to sign a message; Ask you to review and approve a transaction')
    expect(displayWalletKitActions(['provider_internal_action']))
      .toBe('Unsupported action')
    expect(displayWalletKitActions([])).toBe('No additional actions requested')
  })
})
