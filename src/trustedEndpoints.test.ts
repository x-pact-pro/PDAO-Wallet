import { describe, expect, it } from 'vitest'
import { assertTrustedAuth0, pinnedEthereumRpc, pinnedSolanaRpc, pinnedWalletApi } from './trustedEndpoints'

describe('compile-time pinned production trust roots', () => {
  it('permits the current deployed API and Mainnet RPC destinations', () => {
    expect(pinnedWalletApi('https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com')).toBe('https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com')
    expect(pinnedSolanaRpc('https://solana-rpc.publicnode.com')).toBe('https://solana-rpc.publicnode.com')
    expect(pinnedEthereumRpc('https://ethereum-rpc.publicnode.com')).toBe('https://ethereum-rpc.publicnode.com')
  })
  it('rejects credential redirection, fake subdomains and insecure endpoints', () => {
    expect(() => pinnedWalletApi('https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com.evil.example')).toThrow()
    expect(() => pinnedWalletApi('http://rhp4rjefsk.execute-api.us-east-1.amazonaws.com')).toThrow()
    expect(() => pinnedWalletApi('https://foo:bar@rhp4rjefsk.execute-api.us-east-1.amazonaws.com')).toThrow()
    expect(() => pinnedWalletApi('https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com/?apiKey=leak')).toThrow()
    expect(() => pinnedSolanaRpc('https://evil.example')).toThrow()
    expect(() => pinnedEthereumRpc('http://localhost:8545')).toThrow()
  })
  it('pins Auth0 tenant and OAuth client identity', () => {
    expect(() => assertTrustedAuth0('dev-xojmajo443e15z7n.us.auth0.com', 'AA7B5GNSIJiqYlgnzVbTrMIZcK3VYzbc')).not.toThrow()
    expect(() => assertTrustedAuth0('other.auth0.com', 'AA7B5GNSIJiqYlgnzVbTrMIZcK3VYzbc')).toThrow()
    expect(() => assertTrustedAuth0('dev-xojmajo443e15z7n.us.auth0.com', 'attacker-client')).toThrow()
  })
})
