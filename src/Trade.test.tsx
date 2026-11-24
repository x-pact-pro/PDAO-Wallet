import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WalletAccount } from '@wallet-standard/base'
import { Trade } from './App'
import type { ConnectedExternalWallet } from './lib/externalWallets'

vi.mock('./lib/portfolio', () => ({ readPortfolioBalances: vi.fn(), readSolanaTokenBalances: vi.fn() }))
vi.mock('./authNativeRuntime', () => ({ openNativeAuthUrl: vi.fn() }))

const mint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
const address = '11111111111111111111111111111111'

function fixtureWallet(name: string, version: 0 | 'legacy', chain: 'solana:mainnet' | 'solana:devnet', canSign = true) {
  const signer = vi.fn()
  const account: WalletAccount = { address, publicKey: new Uint8Array(32), chains: [chain], features: canSign ? ['solana:signTransaction'] : [] }
  const wallet = {
    id: name, name, chain: 'solana', address, solanaChain: chain, icon: 'data:image/svg+xml;base64,',
    account, wallet: {
      version: '1.0.0', icon: 'data:image/svg+xml;base64,', name, chains: [chain], accounts: [account],
      features: canSign ? { 'solana:signTransaction': { signTransaction: signer, supportedTransactionVersions: [version] } } : {},
    },
  } satisfies ConnectedExternalWallet
  return { wallet, signer }
}

describe('routed Trade wallet entry', () => {
  it('offers wallet selection for an empty custom amount with no implicit quote or navigation', () => {
    const navigate = vi.fn()
    const props = { prices: [], priceState: 'unavailable' as const, connectedWallets: [],
      onNavigate: navigate, initialToken: { mint, side: 'buy' as const } }
    const html = renderToStaticMarkup(<Trade {...props} />)
    expect(html).toContain('aria-label="Amount to trade" placeholder="0" value=""')
    expect(html).toContain('<option value="0">Quoted price or better (0%)</option>')
    expect(html).toContain('<option value="50" selected="">Allow up to 0.5% worse</option>')
    expect(html).toContain('<option value="100">Allow up to 1% worse</option>')
    expect(html).toContain('Create a PDAO wallet')
    expect(html).toContain('Restore a PDAO wallet')
    expect(html).toContain('<details class="routed-trade-help">')
    expect(html).not.toContain('Approve in wallet')
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each([0, 50, 100] as const)('retains a Pump draft’s chosen %i bps when opening Swap', slippageBps => {
    const html = renderToStaticMarkup(<Trade prices={[]} priceState="unavailable" onNavigate={vi.fn()} connectedWallets={[]}
      initialToken={{ mint, side: 'buy', amount: '0.005', slippageBps }} />)
    expect(html).toContain('aria-label="Amount to trade" placeholder="0" value="0.005"')
    expect(html).toContain(`<option value="${slippageBps}" selected="">`)
    expect(html).toContain(mint)
  })

  it('offers only connected Solana Mainnet v0 signers', () => {
    const accounts = [
      fixtureWallet('Mainnet signer', 0, 'solana:mainnet'),
      fixtureWallet('Watch only', 0, 'solana:mainnet', false),
      fixtureWallet('Legacy only', 'legacy', 'solana:mainnet'),
      fixtureWallet('Devnet signer', 0, 'solana:devnet'),
    ]
    const html = renderToStaticMarkup(<Trade prices={[]} priceState="unavailable" onNavigate={vi.fn()}
      connectedWallets={accounts.map(({ wallet }) => wallet)} />)
    expect(html).toContain('Mainnet signer')
    expect(html).not.toMatch(/Watch only|Legacy only|Devnet signer/)
    expect(html).toContain('Create a PDAO wallet')
    expect(html).toContain('Restore a PDAO wallet')
    expect(html).not.toContain('<summary>Use a PDAO wallet</summary>')
    expect(html).toContain('Connect another wallet')
    for (const { signer } of accounts) expect(signer).not.toHaveBeenCalled()
  })
})
