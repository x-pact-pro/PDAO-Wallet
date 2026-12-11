import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ServiceInputEditor, { numericInputText, numericInputValue, shouldResetNumericDrafts } from './ServiceInputEditor'

describe('ServiceInputEditor', () => {
  it.each(['0.', '1.', '-', '-0'])('keeps editable intermediate numeric input %s', raw => {
    expect(numericInputValue('number', raw)).toBe(raw)
  })

  it('converts completed decimal values for the service request', () => {
    expect(numericInputValue('number', '0.25')).toBe(0.25)
  })

  it.each([['1.0', 1], ['0.0', 0], ['1.50', 1.5]] as const)(
    'keeps the typed decimal form %s visible while its validated value is %s', (draft, current) => {
      expect(numericInputText(draft, current)).toBe(draft)
    },
  )

  it('keeps a locally emitted numeric draft but resets it when newer JSON replaces the value', () => {
    expect(shouldResetNumericDrafts('{\n  "amount": 1\n}', '{\n  "amount": 1\n}')).toBe(false)
    expect(shouldResetNumericDrafts('{\n  "amount": 2\n}', '{\n  "amount": 1\n}')).toBe(true)
    expect(shouldResetNumericDrafts('{\n  "amount": 2\n}', null)).toBe(true)
  })

  it('renders common request fields as a short form rather than a JSON editor', () => {
    const html = renderToStaticMarkup(<ServiceInputEditor service={{
      id: 'verify.deep',
      input_schema: {
        properties: {
          network: { type: 'string', title: 'Network', enum: ['ethereum-mainnet', 'base-mainnet'] },
          asset: { type: 'string', title: 'Token or contract address', description: 'Paste the public address.' },
        },
        required: ['network', 'asset'],
      },
    }} value={'{"network":"ethereum-mainnet","asset":"0x123"}'} onChange={() => {}} />)

    expect(html).toContain('Network')
    expect(html).toContain('Token or contract address')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('Advanced input')
  })

  it('keeps complex service data behind a collapsed advanced section', () => {
    const html = renderToStaticMarkup(<ServiceInputEditor service={{
      id: 'service.records', input_schema: { properties: { record: { type: 'object' } } },
    }} value="{}" onChange={() => {}} />)

    expect(html).toContain('<summary>Advanced input</summary>')
    expect(html).toContain('<textarea')
  })
})
