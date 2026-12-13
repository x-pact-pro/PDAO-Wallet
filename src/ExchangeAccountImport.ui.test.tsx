import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'

vi.mock('@auth0/auth0-react', () => ({
  useAuth0: () => ({ isAuthenticated: false, user: undefined, getAccessTokenSilently: vi.fn() }),
}))

import ExchangeAccountImport from './ExchangeAccountImport'

it('offers a source-neutral balance-file flow without inactive provider choices', () => {
  const html = renderToStaticMarkup(createElement(ExchangeAccountImport, {
    accountScope: 'guest', initialMode: 'file',
  }))

  expect(html).toContain('Portfolio name')
  expect(html).toContain('Import a recent balance snapshot from any wallet or service.')
  expect(html).toContain('Balance file')
  expect(html).not.toContain('<label>Platform')
  expect(html).not.toContain('Coinbase live account sync is not configured')
  expect(html).not.toContain('Kraken: open Documents')
})

it('keeps address watching focused on a public address and network', () => {
  const html = renderToStaticMarkup(createElement(ExchangeAccountImport, {
    accountScope: 'guest', initialMode: 'watch',
  }))

  expect(html).toContain('Address label')
  expect(html).toContain('Watch network')
  expect(html).toContain('Public watch address')
  expect(html).not.toContain('<label>Platform')
  expect(html).not.toContain('Coinbase')
  expect(html).not.toContain('Kraken')
})
