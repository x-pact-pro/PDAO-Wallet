import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import VerificationInputEditor from './VerificationInputEditor'
import { simpleEvidenceRecord } from './verificationEvidence'
import type { ExchangeCatalogService } from './lib/exchangeCatalog'

const service = (id: string): ExchangeCatalogService => ({
  id,
  supported_target_networks: ['solana-mainnet-beta', 'ethereum-mainnet'],
})

describe('VerificationInputEditor', () => {
  it('starts with clear network and public-address fields without exposing JSON', () => {
    const html = renderToStaticMarkup(createElement(VerificationInputEditor, {
      service: service('verify.deep'), value: '{}', onChange: () => {},
    }))

    expect(html).toContain('Network')
    expect(html).toContain('Token address')
    expect(html).toContain('Enter the token’s public address on this network, not your personal wallet address.')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('JSON')
  })

  it('shows the address problem beside the field when its format does not fit the selected network', () => {
    const html = renderToStaticMarkup(createElement(VerificationInputEditor, {
      service: service('verify.deep'),
      value: JSON.stringify({ network: 'ethereum-mainnet', asset: 'So11111111111111111111111111111111111111112' }),
      onChange: () => {},
    }))

    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('role="alert"')
    expect(html).toContain('This does not look like a contract address for this network.')
  })

  it('renders an existing basic evidence record as simple fields with advanced JSON collapsed', () => {
    const html = renderToStaticMarkup(createElement(VerificationInputEditor, {
      service: service('verify.basic'),
      value: JSON.stringify({ record: { source: 'https://example.test/evidence' } }),
      onChange: () => {},
    }))

    expect(html).toContain('Evidence label')
    expect(html).toContain('value="source"')
    expect(html).toContain('Evidence details')
    expect(html).toContain('https://example.test/evidence')
    expect(html).toContain('<summary>Advanced JSON</summary>')
    expect(html).not.toContain('<details class="verification-record-advanced" open="">')
  })

  it('preserves evidence labels and details exactly while the user edits', () => {
    expect(simpleEvidenceRecord('source ', 'claim\n\n')).toEqual({ 'source ': 'claim\n\n' })
    expect(simpleEvidenceRecord('', '')).toEqual({ '': '' })
  })
})
