import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import AssistantPlans, { type AssistantPlansProps } from './AssistantPlans'

const checkoutOrigin = 'https://billing.example.test'
const offer = {
  id: 'dev-offer',
  model: 'bundled_prepaid',
  label: 'Test bundle',
  priceLabel: 'Custom pricing',
  checkoutUrl: `${checkoutOrigin}/review/test`,
} satisfies NonNullable<AssistantPlansProps['publishedOffers']>[number]

describe('AssistantPlans', () => {
  it('explains the four options in a collapsed disclosure without account or commercial claims', () => {
    const html = renderToStaticMarkup(<AssistantPlans />)

    expect(html).toContain('<details class="assistant-plans"><summary>Plans and usage</summary>')
    for (const label of ['Individual prepaid', 'Bundled prepaid', 'Pay as you go', 'Trial quota']) {
      expect(html).toContain(`<dt>${label}</dt>`)
    }
    expect(html).not.toMatch(/Your allowances|Custom pricing|Open checkout|<a |<form|<button/)
  })

  it('shows the provided terms and actual zero remaining without implying a free plan', () => {
    const html = renderToStaticMarkup(<AssistantPlans
      publishedOffers={[offer, { id: 'offer-without-price', model: 'individual_prepaid', label: 'Another test offer' }]}
      checkoutOrigins={[checkoutOrigin]}
      allowances={[{ label: 'Ask requests', remainingLabel: '0 remaining' }]}
    />)

    expect(html).toContain('Ask requests')
    expect(html).toContain('0 remaining')
    expect(html).toContain('Custom pricing')
    expect(html).toContain('Another test offer')
    expect(html).toContain(`href="${offer.checkoutUrl}"`)
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toMatch(/\$0|>Free</)
  })

  it.each([
    'http://billing.example.test/review',
    'https://billing.example.test.evil.test/review',
    'https://other.example.test/review',
    'https://billing.example.test:444/review',
    'https://name@billing.example.test/review',
    '//billing.example.test/review',
    'javascript:void(0)',
  ])('withholds checkout for %s', checkoutUrl => {
    const html = renderToStaticMarkup(<AssistantPlans publishedOffers={[{ ...offer, checkoutUrl }]}
      checkoutOrigins={[checkoutOrigin]} />)

    expect(html).toContain('Custom pricing')
    expect(html).not.toContain('Open checkout')
  })

  it('withholds checkout without a deployment allowlist', () => {
    expect(renderToStaticMarkup(<AssistantPlans publishedOffers={[offer]} />)).not.toContain('Open checkout')
  })
})
