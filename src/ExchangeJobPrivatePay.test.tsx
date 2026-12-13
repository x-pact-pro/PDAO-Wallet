import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PrivateJobMessage, privateJobUserMessage } from './ExchangeJobPrivatePay'

describe('PrivatePAY job messages', () => {
  it('hides the hosted keyed checkout 404 behind a clear retry message', () => {
    const message = privateJobUserMessage('Hosted first-party checkout has not confirmed keyed PrivatePAY v1 (HTTP 404).')
    expect(message).toBe('This protected checkout is being updated. Check again shortly.')
    expect(message).not.toMatch(/404|keyed|HTTP/)
  })

  it('does not render provider error details to users', () => {
    const markup = renderToStaticMarkup(createElement(PrivateJobMessage, {
      value: 'Hosted first-party checkout has not confirmed keyed PrivatePAY v1 (HTTP 404).',
    }))
    expect(markup).toContain('This protected checkout is being updated. Check again shortly.')
    expect(markup).not.toMatch(/HTTP 404|keyed PrivatePAY|<code>/)
  })

  it('gives direct next steps for balance and quote problems', () => {
    expect(privateJobUserMessage('PRIVATEPAY_PAYER_DELEGATION_REQUIRED: missing shielded USDC'))
      .toBe('Set up protected USDC for this wallet before continuing.')
    expect(privateJobUserMessage('The original unsigned job quote expired.'))
      .toBe('This quote expired. Refresh it to continue.')
  })
})
