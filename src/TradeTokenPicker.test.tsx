import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TradeTokenPicker } from './TradeTokenPicker'

vi.mock('@auth0/auth0-react', () => ({
  useAuth0: () => ({
    isAuthenticated: true,
    getAccessTokenSilently: vi.fn(),
    loginWithRedirect: vi.fn(),
  }),
}))

describe('TradeTokenPicker customer copy', () => {
  it('shows plain-language token signals without provider scores or catalog jargon', () => {
    const html = renderToStaticMarkup(<TradeTokenPicker
      chains={['solana']}
      tokens={[
        {
          chain: 'solana',
          address: 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump',
          symbol: 'PDAO',
          name: 'PDAO Token',
          verified: true,
          recent: true,
          organicScoreLabel: 'high',
          riskFlag: true,
        },
        {
          chain: 'solana',
          address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          symbol: 'USDC',
          name: 'USD Coin',
        },
      ]}
      onSelect={vi.fn()}
      onClose={vi.fn()}
    />)

    expect(html).toContain('Verified listing')
    expect(html).toContain('Official')
    expect(html).toContain('Recently added')
    expect(html).toContain('Review risk')
    expect(html).not.toContain('Jupiter')
    expect(html).not.toContain('organicScoreLabel')
    expect(html).toContain('D6Qn4G…pump')
    expect(html).toContain('address D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump')
  })
})
