import { describe, expect, it } from 'vitest'
import { catalogCounts, catalogNetworks, catalogPrice, catalogPublicLink, firstPartyPaymentService, privatePayServiceId, serviceInputIsActionableError, serviceInputMessage, serviceInputTemplate, validateServiceInput } from './exchangeCatalog'

describe('Exchange catalog presentation', () => {
  it('opens previously published Exchange product links on the canonical host and preserves merchant links', () => {
    const path = '/services/tool?plan=one#pricing'
    expect(catalogPublicLink('https://agents.privatedao.org' + path)).toBe('https://agents.pdaowallet.com' + path)
    expect(catalogPublicLink('https://agent.pdaowallet.com' + path)).toBe('https://agents.pdaowallet.com' + path)
    expect(catalogPublicLink('https://agents.pdaowallet.com' + path)).toBe('https://agents.pdaowallet.com' + path)
    expect(catalogPublicLink('https://merchant.example' + path)).toBe('https://merchant.example' + path)
    expect(catalogPublicLink('https://agents.privatedao.org@merchant.example')).toBeUndefined()
  })
  it('distinguishes a quoted payment service, paid capability and explicitly free capability', () => {
    const services = [
      { id: privatePayServiceId, price: null, free: false, currency: 'USDC' },
      { id: 'risk.score', price: '0.10', free: false, currency: 'USDC' },
      { id: 'verify.basic', price: 0, free: true, currency: 'USDC' },
    ]
    expect(services.map(catalogPrice)).toEqual([
      { kind: 'variable', label: 'Quoted in PrivatePAY' },
      { kind: 'paid', label: '0.10 USDC' },
      { kind: 'free', label: 'Free' },
    ])
    expect(catalogCounts(services)).toEqual({ capabilities: 2, paid: 1, free: 1, paymentService: true })
  })

  it.each([
    { price: null, free: true }, { price: 0, free: false }, { price: 1, free: true, currency: 'USDC' },
    { price: 'variable' }, { price: '' }, { price: 2 }, { price: -1, currency: 'USDC' }, {},
  ])('does not promote an unspecified or inconsistent price to free (%o)', service => {
    expect(catalogPrice(service).kind).toBe('unavailable')
  })

  it('uses the specific listed targets independently of the payment network', () => {
    expect(catalogNetworks({ supported_target_networks: ['base-mainnet'], payment_network: 'solana-mainnet-beta' }))
      .toEqual({ targets: 'Base Mainnet', payment: 'Solana Mainnet' })
    expect(catalogNetworks({ supported_target_networks: [], payment_network: 'solana-mainnet-beta' }))
      .toEqual({ targets: 'No blockchain target', payment: 'Solana Mainnet' })
    expect(catalogNetworks({ supported_target_networks: [null] })).toEqual({ targets: 'Unavailable', payment: 'Unavailable' })
  })

  it('rejects blank basic-verification evidence while preserving the editable record', () => {
    const schema = { properties: { record: { type: 'object', minProperties: 1 } } }
    expect(validateServiceInput(schema, JSON.stringify({ record: { evidence: '' } }), 'verify.basic'))
      .toBe('Add an evidence label and details to continue.')
    expect(validateServiceInput(schema, JSON.stringify({ record: { evidence: '  ' } }), 'verify.basic'))
      .toBe('Add an evidence label and details to continue.')
    expect(validateServiceInput(schema, JSON.stringify({ record: { evidence: 'transaction link' } }), 'verify.basic')).toBeUndefined()
  })

  it('offers quoted first-party Solana USDC jobs and free services separately from external merchants', () => {
    const paid = { id: 'verify.deep', price: 0.5, currency: 'USDC', payment_network: 'solana-mainnet-beta', privatepay_x402_available: true }
    expect(firstPartyPaymentService(paid)).toBe(true)
    expect(firstPartyPaymentService({ id: 'verify.basic', free: true, price: 0 })).toBe(true)
    for (const override of [
      { id: 'external.verify' }, { id: privatePayServiceId }, { id: '' }, { currency: 'USDT' },
      { payment_network: 'base-mainnet' }, { privatepay_x402_available: false }, { privatepay_x402_available: undefined },
    ]) expect(firstPartyPaymentService({ ...paid, ...override })).toBe(false)
  })

  it('opens verification with a clear empty address field and requires meaningful input', () => {
    const service = {
      id: 'verify.basic',
      input_schema: {
        type: 'object',
        properties: {
          network: { type: 'string', enum: ['solana-mainnet-beta'] },
          mint: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,88}$|^0x[0-9a-fA-F]{40}$' },
          asset: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,88}$|^0x[0-9a-fA-F]{40}$' },
          record: { type: 'object', minProperties: 1 },
        },
        anyOf: [{ required: ['mint'] }, { required: ['asset'] }, { required: ['record'] }],
        additionalProperties: false,
      },
    }
    expect(serviceInputTemplate(service)).toBe('{\n  "network": "solana-mainnet-beta"\n}')
    expect(serviceInputTemplate({ id: 'verify.deep', supported_target_networks: ['ethereum-mainnet'] }))
      .toBe('{\n  "network": "ethereum-mainnet"\n}')
    expect(serviceInputTemplate({ input_schema: { properties: { mint: null, record: { type: 'object' } } } })).toBe('{}')
    expect(validateServiceInput(service.input_schema, '{}')).toContain('mint')
    expect(validateServiceInput(service.input_schema, '{"mint":""}')).toContain('required format')
    expect(validateServiceInput(service.input_schema, '{"mint":"not-an-address"}')).toContain('required format')
    expect(validateServiceInput(service.input_schema, '{"mint":"So11111111111111111111111111111111111111112"}')).toBeUndefined()
    expect(validateServiceInput(service.input_schema, '{"network":"solana-mainnet-beta"}')).toContain('at least one non-empty field')
    expect(validateServiceInput(service.input_schema, '{"record":{}}')).toContain('at least 1 field')
    expect(validateServiceInput({ ...service.input_schema,
      properties: { mint: service.input_schema.properties.mint, asset: service.input_schema.properties.asset },
      anyOf: [{ required: ['mint'] }, { required: ['asset'] }],
    }, '{"record":{"claim":"sample"}}')).toContain('not an input field')
    expect(validateServiceInput(service.input_schema, '{"unknown":"value"}')).toContain('not an input field')
  })

  it('shows a plain-language prompt for incomplete or network-mismatched verification input', () => {
    const emptyError = 'Enter at least one non-empty field: “mint”, “asset”.'
    expect(serviceInputMessage('verify.deep', '{"network":"solana-mainnet-beta"}', emptyError))
      .toBe('Enter a token or contract address to continue.')
    expect(serviceInputIsActionableError('verify.deep', '{"network":"solana-mainnet-beta"}', emptyError)).toBe(false)
    expect(serviceInputMessage('verify.basic', '{"mint":"invalid"}', 'The mint is invalid.'))
      .toBe('Enter a valid Solana token address.')
    expect(serviceInputIsActionableError('verify.basic', '{"mint":"invalid"}', 'The mint is invalid.')).toBe(true)
    expect(serviceInputMessage('verify.deep', '{"network":"base-mainnet","mint":"So11111111111111111111111111111111111111112"}', '“mint” does not match the required format.'))
      .toBe('Enter a valid token contract address for the selected network.')
    expect(serviceInputMessage('verify.deep', '{"network":"unsupported","mint":"0x4200000000000000000000000000000000000006"}', 'Choose a supported value for “network”.'))
      .toBe('Choose a supported target network: Solana, Ethereum, Base, or Arbitrum Mainnet.')
    expect(serviceInputMessage('verify.deep', '{"network":"unsupported"}', 'Choose a supported value for “network”.'))
      .toBe('Choose a supported target network: Solana, Ethereum, Base, or Arbitrum Mainnet.')
    expect(serviceInputIsActionableError('verify.deep', '{"network":"unsupported"}', 'Choose a supported value for “network”.')).toBe(true)
    expect(serviceInputIsActionableError('verify.deep', '{', 'Enter valid JSON before running this service.')).toBe(true)
    expect(serviceInputMessage('verify.deep', '{', 'Enter valid JSON before running this service.'))
      .toBe('Review the verification details and correct the highlighted input.')
    expect(serviceInputMessage('verify.deep', '{"network":"solana-mainnet-beta","mint":"So11111111111111111111111111111111111111112"}', 'Check the address and selected network, then try again.'))
      .toBe('Enter the token mint address for Solana Mainnet. A wallet or merchant address will not work.')
    expect(serviceInputMessage('verify.basic', '{"record":{"wallet":"address evidence"}}', 'Check the address and selected network, then try again.'))
      .toBe('Review the verification details and correct the highlighted input.')
    const emptyEvidence = '{"record":{}}'
    const emptyEvidenceError = '“record” needs at least 1 field.'
    expect(serviceInputIsActionableError('verify.basic', emptyEvidence, emptyEvidenceError)).toBe(false)
    expect(serviceInputMessage('verify.basic', emptyEvidence, emptyEvidenceError))
      .toBe('Enter a token or contract address, or add evidence details.')
    expect(serviceInputIsActionableError('verify.deep', '{"mint":42}', '“mint” must be string.')).toBe(true)
    expect(serviceInputIsActionableError('verify.deep', '{"unknown":"value"}', '“unknown” is not an input field for this service.')).toBe(true)
    expect(serviceInputIsActionableError('verify.deep', '{"mint":""}', '“mint” does not match the required format.')).toBe(false)
    expect(serviceInputMessage('verify.deep', '{"mint":""}', '“mint” does not match the required format.'))
      .toBe('Enter a token or contract address to continue.')
    const incompleteEvidence = '{"record":{"":"transaction link"}}'
    const evidenceLabelError = 'Enter a label for this evidence detail.'
    expect(serviceInputIsActionableError('verify.basic', incompleteEvidence, evidenceLabelError)).toBe(true)
    expect(serviceInputMessage('verify.basic', incompleteEvidence, evidenceLabelError))
      .toBe('Add a short label for this evidence detail.')
    expect(serviceInputMessage('risk.score', '{}', 'The wallet field is required.'))
      .toBe('Review the requested information and try again.')
  })

  it('rejects malformed JSON and values with the wrong declared type', () => {
    const schema = { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] }
    expect(validateServiceInput(schema, '{')).toContain('valid JSON')
    expect(validateServiceInput(schema, '{"amount":"1"}')).toContain('must be number')
    expect(validateServiceInput(schema, '{"amount":1}')).toBeUndefined()
  })

  it('accepts declared union types and checks patterns for every field name', () => {
    const schema = {
      type: 'object',
      properties: {
        transaction: { type: ['object', 'string'] },
        inputMint: { type: 'string', pattern: '^mint_[a-z]+$' },
      },
      additionalProperties: false,
    }
    expect(validateServiceInput(schema, '{"transaction":{"recentBlockhash":"abc"},"inputMint":"mint_sol"}')).toBeUndefined()
    expect(validateServiceInput(schema, '{"transaction":"serialized","inputMint":"mint_usdc"}')).toBeUndefined()
    expect(validateServiceInput(schema, '{"transaction":[],"inputMint":"mint_sol"}')).toContain('must be object or string')
    expect(validateServiceInput(schema, '{"transaction":"serialized","inputMint":"not-a-mint"}')).toContain('required format')
  })
})
