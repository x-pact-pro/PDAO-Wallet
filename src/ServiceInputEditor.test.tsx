import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ServiceInputEditor from './ServiceInputEditor'

describe('ServiceInputEditor', () => {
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
