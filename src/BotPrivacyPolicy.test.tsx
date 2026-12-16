import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { BotPrivacyPolicy, privacyChoices } from './BotPrivacyPolicy'

it('describes privacy settings in user language without exposing provider implementation names', () => {
  const html = renderToStaticMarkup(createElement(BotPrivacyPolicy, { mode: 'private_only', onChange: () => {} }))

  expect(html).toContain('Privacy settings')
  expect(html).toContain('Private transfers hide the asset and amount from public view.')
  expect(html).not.toMatch(/Helius|\bRing\b/)
  expect(privacyChoices.mixed.detail).toContain('separate approval for each public withdrawal and trade')
})
