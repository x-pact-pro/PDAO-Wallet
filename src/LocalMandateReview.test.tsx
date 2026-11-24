import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LocalMandateReview, MandateTerms } from './LocalMandateReview'
import type { LocalMandate } from './lib/localMandate'
import vector from './lib/__fixtures__/spr-bot-mandate-v1.json'

const m = vector.envelope.mandate as LocalMandate

describe('local mandate disclosure', () => {
  it('starts with distinct approval and revocation file inputs and no signing action', () => {
    const html = renderToStaticMarkup(<LocalMandateReview connectedWallets={[]} privacyMode="private_only" />)
    expect(html).toContain('Approve a source-signed mandate')
    expect(html).toContain('Revoke a previously owner-signed mandate')
    expect(html.match(/type="file"/g)).toHaveLength(2)
    expect(html).not.toContain('<button')
  })

  it('requires a saved privacy choice for new approvals and keeps revocation available', () => {
    const html = renderToStaticMarkup(<LocalMandateReview connectedWallets={[]} privacyMode="mixed" approvalEnabled={false} />)
    expect(html).toContain('Save your privacy choice to review a new mandate.')
    expect(html).toContain('Revoke a previously owner-signed mandate')
    expect(html).not.toContain('Approve a source-signed mandate')
    expect(html.match(/type="file"/g)).toHaveLength(1)
  })

  it('discloses complete identities, atomic budgets, maximum count and precise validity', () => {
    const html = renderToStaticMarkup(<MandateTerms mandate={m} />)
    for (const key of ['mandateId', 'owner', 'agent', 'sourceAccount', 'ringProgram', 'assetMint', 'destination', 'venue', 'network',
      'maxOrderUnits', 'maxDailyUnits', 'maxTotalUnits', 'maxOrderFee', 'maxDailyFee', 'maxTotalFee', 'maxOrders'] as const) {
      expect(html).toContain(`>${m[key]}<`)
    }
    for (const label of ['Private transfer', 'Private only', 'Registered recipient owner', 'Spend (lamports)', 'SOL fees (lamports)',
      'Maximum order count', new Date(m.validFrom).toISOString(), new Date(m.expiresAt).toISOString()]) expect(html).toContain(label)
  })

  it.each(['jupiter', 'pump'] as const)('shows the public %s beneficiary, output mint and exact raw-unit floor', venue => {
    const html = renderToStaticMarkup(<MandateTerms mandate={{ ...m, action: 'trade', privacy: 'mixed', venue, beneficiary: m.sourceAccount,
      minRateNumerator: '123456789012345', minRateDenominator: '876543210987654' }} />)
    for (const text of ['Public trade', 'Output mint', 'Public trade beneficiary account', m.sourceAccount, m.destination,
      '123456789012345 output base units per 876543210987654 input base units']) expect(html).toContain(text)
  })

  it('shows mixed unshield destination and public asset/amount visibility', () => {
    const html = renderToStaticMarkup(<MandateTerms mandate={{ ...m, action: 'unshield', venue: 'default-ring', privacy: 'mixed' }} />)
    expect(html).toContain('Public withdrawal (unshield)')
    expect(html).toContain('Public beneficiary account')
    expect(html).toContain('The asset and amount are visible')
    expect(html).toContain('Mixed')
  })
})
