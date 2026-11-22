import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PumpTradeDeskView, PumpTradeQuoteDetails, pumpTradeReviewCurrent, type PumpDeskQuote } from './PumpTradeDesk'

const mint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
const payer = '11111111111111111111111111111111'
const expiresAt = 1_800_000_025_000
const quote: PumpDeskQuote = {
  selection: { mint, payer, side: 'buy', amount: '0.000000001' },
  expiresAt,
  route: 'Pump bonding curve',
  input: { units: 1n, decimals: 9, asset: 'SOL' },
  output: { units: 844n, decimals: 6, asset: 'token' },
  minimum: { units: 836n, decimals: 6, asset: 'token' },
  slippageBps: 100,
  fees: [{ label: 'Network fee ceiling', amount: { units: 5000n, decimals: 9, asset: 'SOL' } }],
}

describe('PumpTradeDesk review', () => {
  it('renders the user-selected mint, wallet, exact raw amounts, minimum and fee ceiling', () => {
    const html = renderToStaticMarkup(<PumpTradeQuoteDetails quote={quote} expired={false} />)
    for (const text of [mint, payer, quote.route, '0.000000001 SOL', '0.000844 tokens',
      '0.000836 tokens', '1%', 'Network fee ceiling', '0.000005 SOL']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('This quote expired')
  })

  it('flags expiration in an accessible alert and rejects the exact expiry boundary', () => {
    const html = renderToStaticMarkup(<PumpTradeQuoteDetails quote={quote} expired />)
    expect(html).toContain('role="alert">This quote expired. Request a fresh quote.')
    expect(pumpTradeReviewCurrent(quote, quote.selection, expiresAt - 1)).toBe(true)
    expect(pumpTradeReviewCurrent(quote, quote.selection, expiresAt)).toBe(false)
  })

  it.each([
    { mint: 'different' }, { payer: 'different' }, { side: 'sell' as const }, { amount: '0.000000002' },
  ])('invalidates authority when the selection changes: %o', change => {
    expect(pumpTradeReviewCurrent(quote, { ...quote.selection, ...change }, expiresAt - 1)).toBe(false)
  })

  it('offers the wallet route without preparing, signing or submitting on the initial render', () => {
    const adapter = { quote: vi.fn(), execute: vi.fn(), readReceipt: vi.fn(), readStatus: vi.fn() }
    const html = renderToStaticMarkup(<PumpTradeDeskView adapter={adapter} connectedWallets={[]} onOpenWallets={vi.fn()} />)
    expect(html).toContain('Open Wallets')
    expect(html).toContain('Amount in SOL')
    expect(html).not.toMatch(/Approve in wallet|Solscan|Ask PDAO to review/)
    for (const call of Object.values(adapter)) expect(call).not.toHaveBeenCalled()
  })
})
