const { expect } = require('chai')

describe('shared EVM fee-recipient configuration', function () {
  let parseEvmFeeRecipientConfig

  before(async function () {
    ({ parseEvmFeeRecipientConfig } = await import('../scripts/fee-recipient.mjs'))
  })

  it('normalizes the one configured address for every supported EVM chain', function () {
    expect(parseEvmFeeRecipientConfig({
      schema: 'pdao-fee-recipient/v1',
      evmFeeRecipient: '0x000000000000000000000000000000000000dEaD',
    })).to.equal('0x000000000000000000000000000000000000dEaD')
  })

  it('keeps deployment blocked until the public recipient is supplied', function () {
    expect(() => parseEvmFeeRecipientConfig({
      schema: 'pdao-fee-recipient/v1',
      evmFeeRecipient: null,
    })).to.throw('Set the single shared EVM fee recipient')
  })

  it('rejects invalid addresses', function () {
    expect(() => parseEvmFeeRecipientConfig({
      schema: 'pdao-fee-recipient/v1',
      evmFeeRecipient: 'pdao-treasury',
    })).to.throw('not a valid address')
  })

  it('rejects the zero address', function () {
    expect(() => parseEvmFeeRecipientConfig({
      schema: 'pdao-fee-recipient/v1',
      evmFeeRecipient: '0x0000000000000000000000000000000000000000',
    })).to.throw('cannot be the zero address')
  })
})
