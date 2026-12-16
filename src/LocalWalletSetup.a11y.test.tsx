import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { SecretRevealStatus, SensitiveSecretRegion } from './LocalWalletSetup'

it.each([
  ['private-key', 'Private key revealed for up to 30 seconds.'],
  ['recovery-phrase', 'Recovery phrase revealed for up to 30 seconds.'],
] as const)('announces only non-secret %s reveal status', (kind, message) => {
  const fixtureSecret = `test-only ${kind} secret`
  const html = renderToStaticMarkup(createElement('section', null,
    createElement(SecretRevealStatus, { kind }),
    createElement(SensitiveSecretRegion, null,
      createElement('textarea', { readOnly: true, value: fixtureSecret })),
  ))

  const liveMessage = html.match(/<p class="sr-only" role="status">([^<]*)<\/p>/)?.[1]
  expect(liveMessage).toBe(message)
  expect(liveMessage).not.toContain(fixtureSecret)
  expect(html).toContain('aria-live="off"')
  expect(html).toContain(fixtureSecret)
})
