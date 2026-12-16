import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PumpTradeDeskView, PumpTradeQuoteDetails, pumpTradeReviewCurrent, type PumpDeskQuote } from './PumpTradeDesk'

const mint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
const payer = '11111111111111111111111111111111'
const expiresAt = 1_800_000_025_000
const quote: PumpDeskQuote = {
  selection: { mint, payer, side: 'buy', amount: '0.000000001', slippageMode: 'auto' },
  expiresAt,
  route: 'Pump bonding curve',
  input: { units: 1n, decimals: 9, asset: 'SOL' },
  output: { units: 844n, decimals: 6, asset: 'token' },
  minimum: { units: 836n, decimals: 6, asset: 'token' },
  slippageBps: 100,
  priceImpactBps: 125,
  fees: [{ label: 'Network fee ceiling', amount: { units: 5000n, decimals: 9, asset: 'SOL' } }],
}

describe('PumpTradeDesk review', () => {
  it('renders the user-selected mint, wallet, exact raw amounts, minimum and fee ceiling', () => {
    const html = renderToStaticMarkup(<PumpTradeQuoteDetails quote={quote} expired={false} />)
    for (const text of ['0.000000001 SOL', '0.000844 tokens', '0.000836 tokens', '1.25%', 'Network fee ceiling', '0.000005 SOL']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('<summary>More swap details</summary>')
    for (const detail of [mint, payer, quote.route, '1.00%', 'Automatic']) expect(html).toContain(detail)
    expect(html).not.toContain('This quote expired')
  })

  it('flags expiration in an accessible alert and rejects the exact expiry boundary', () => {
    const html = renderToStaticMarkup(<PumpTradeQuoteDetails quote={quote} expired />)
    expect(html).toContain('role="alert">This quote expired. Request a fresh quote.')
    expect(pumpTradeReviewCurrent(quote, quote.selection, expiresAt - 1)).toBe(true)
    expect(pumpTradeReviewCurrent(quote, quote.selection, expiresAt)).toBe(false)
  })

  it('requires the current tolerance to match the selected and prepared quote', () => {
    for (const slippageBps of [0, 50, 100] as const) {
      const selection = { ...quote.selection, slippageMode: 'manual' as const, slippageBps }
      const reviewed = { ...quote, selection, slippageBps }
      expect(pumpTradeReviewCurrent(reviewed, selection, expiresAt - 1)).toBe(true)
      const changed = slippageBps === 0 ? 50 : 0
      expect(pumpTradeReviewCurrent(reviewed, { ...selection, slippageBps: changed }, expiresAt - 1)).toBe(false)
      expect(pumpTradeReviewCurrent({ ...reviewed, slippageBps: changed }, selection, expiresAt - 1)).toBe(false)
    }
  })

  it.each([
    {
      side: 'buy' as const, input: { units: 2_000_000_000n, decimals: 9, asset: 'SOL' as const },
      output: { units: 100_000_000n, decimals: 6, asset: 'token' as const }, minimum: 99_000_000n,
      quotedRate: '50 Selected token per 1 SOL', minimumRate: '49.5 Selected token per 1 SOL',
    },
    {
      side: 'sell' as const, input: { units: 100_000_000n, decimals: 6, asset: 'token' as const },
      output: { units: 2_000_000_000n, decimals: 9, asset: 'SOL' as const }, minimum: 1_980_000_000n,
      quotedRate: '0.02 SOL per 1 Selected token', minimumRate: '0.0198 SOL per 1 Selected token',
    },
  ])('displays the quoted and instruction minimum rates in the $side direction', entry => {
    const reviewed = { ...quote, selection: { ...quote.selection, side: entry.side }, input: entry.input,
      output: entry.output, minimum: { ...entry.output, units: entry.minimum } }
    const html = renderToStaticMarkup(<PumpTradeQuoteDetails quote={reviewed} expired={false} />)
    expect(html).toContain(`<dt>Expected price</dt><dd><bdi dir="ltr">${entry.quotedRate}</bdi></dd>`)
    expect(html).toContain(`<dt>Minimum price</dt><dd><bdi dir="ltr">${entry.minimumRate}</bdi></dd>`)
    expect(html).toContain('<dt>Network fee ceiling</dt><dd>0.000005 SOL</dd>')
  })

  it.each([
    { mint: 'different' }, { payer: 'different' }, { side: 'sell' as const }, { amount: '0.000000002' },
  ])('invalidates authority when the selection changes: %o', change => {
    expect(pumpTradeReviewCurrent(quote, { ...quote.selection, slippageMode: 'manual', ...change }, expiresAt - 1)).toBe(false)
  })

  it('offers the wallet route without preparing, signing or submitting on the initial render', () => {
    const adapter = { quote: vi.fn(), execute: vi.fn(), readReceipt: vi.fn(), readStatus: vi.fn() }
    const html = renderToStaticMarkup(<PumpTradeDeskView adapter={adapter} connectedWallets={[]} onOpenWallets={vi.fn()} />)
    expect(html).toContain('Create a PDAO wallet')
    expect(html).toContain('Restore a PDAO wallet')
    expect(html).toContain('Connect another wallet')
    expect(html).toContain('Amount in SOL')
    expect(html).toContain('Automatic')
    expect(html).toContain('Automatically adapts to the quote within 0.50%–2.00%')
    expect(html).not.toContain('Jupiter')
    expect(html).not.toContain('PDAO policy')
    expect(html).not.toContain('max="9990"')
    expect(html).toContain('checked=""')
    expect(html).not.toMatch(/Approve in wallet|Solscan|Ask PDAO to review/)
    for (const call of Object.values(adapter)) expect(call).not.toHaveBeenCalled()
  })
})
