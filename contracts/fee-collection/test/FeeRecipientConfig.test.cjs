const { expect } = require('chai')

describe('shared EVM fee-recipient configuration', function () {
  let parseEvmFeeRecipientConfig
  let assertSharedEvmFeeRecipient
  let assertEvmFeeRecipientNotPaymentToken

  before(async function () {
    ({ parseEvmFeeRecipientConfig, assertSharedEvmFeeRecipient, assertEvmFeeRecipientNotPaymentToken } = await import('../scripts/fee-recipient.mjs'))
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

  it('keeps all later EVM deployments on the same recipient', function () {
    const recipient = '0x000000000000000000000000000000000000dEaD'
    expect(assertSharedEvmFeeRecipient(recipient, [
      { chainId: 8453, feeRecipient: recipient },
      { chainId: 42161, feeRecipient: recipient.toLowerCase() },
    ])).to.equal(recipient)
    expect(() => assertSharedEvmFeeRecipient(recipient, [
      { chainId: 1, feeRecipient: '0x000000000000000000000000000000000000bEEF' },
    ])).to.throw('differs from the existing deployment receipt on chain 1')
  })

  it('rejects a shared fee recipient that is also an allowlisted token contract', function () {
    const recipient = '0x000000000000000000000000000000000000dEaD'
    const token = '0x000000000000000000000000000000000000aaaa'
    expect(assertEvmFeeRecipientNotPaymentToken(recipient, [token])).to.equal(recipient)
    expect(() => assertEvmFeeRecipientNotPaymentToken(token, [token]))
      .to.throw('cannot be an allowlisted payment-token contract')
  })
})
