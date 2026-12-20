import { getAddress } from 'ethers'
import { describe, expect, it } from 'vitest'
import { inspectEvmTypedDataRequest } from './evmTypedDataReview'

const account = '0x000000000000000000000000000000000000beef'
const contract = '0x000000000000000000000000000000000000cafe'
const payload = {
  domain: { name: 'Example dApp', version: '1', chainId: 8453, verifyingContract: contract },
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
    ],
    Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }],
  },
  primaryType: 'Permit',
  message: { owner: account, spender: contract, value: '1000000' },
}

describe('inspectEvmTypedDataRequest', () => {
  it('validates and summarizes a typed signature request for the selected account and chain', () => {
    const review = inspectEvmTypedDataRequest([account, JSON.stringify(payload)], account, '0x2105')
    expect(review).toMatchObject({
      signer: getAddress(account), domainName: 'Example dApp', chainId: 8453n,
      verifyingContract: getAddress(contract), primaryType: 'Permit',
    })
    expect(review.types).not.toHaveProperty('EIP712Domain')
    expect(review.payloadJson).toContain('"value": "1000000"')
  })

  it('rejects account mismatch, wrong chain, malformed schemas and oversized payloads', () => {
    expect(() => inspectEvmTypedDataRequest([account, JSON.stringify(payload)], '0x0000000000000000000000000000000000000001', '0x2105')).toThrow('does not match')
    expect(() => inspectEvmTypedDataRequest([account, JSON.stringify(payload)], account, '0x1')).toThrow('Switch to the network')
    expect(() => inspectEvmTypedDataRequest([account, JSON.stringify({ ...payload, primaryType: 'Missing' })], account, '0x2105')).toThrow('missing its schema')
    expect(() => inspectEvmTypedDataRequest([account, 'x'.repeat(16_385)], account, '0x2105')).toThrow('too large')
  })

  it('uses the same normalized signed fields in the native approval and signer', () => {
    const input = { ...payload, message: { ...payload.message, value: '0x20000000000001', nonce: '42', deadline: '99999999' } }
    const review = inspectEvmTypedDataRequest([account, input], account, '8453')
    expect(review.message.value).toBe('9007199254740993')
    expect(review.payloadJson).not.toContain('nonce')
    expect(review.payloadJson).not.toContain('deadline')
    expect(Object.isFrozen(review.message)).toBe(true)
  })

  it('rejects unsafe numeric chain IDs and repeated domain fields', () => {
    const unsafe = { ...payload, domain: { ...payload.domain, chainId: Number.MAX_SAFE_INTEGER + 1 } }
    expect(() => inspectEvmTypedDataRequest([account, unsafe], account, String(unsafe.domain.chainId))).toThrow('chain is invalid')
    const duplicate = { ...payload, domain: { name: 'Fixture' }, types: { ...payload.types, EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'name', type: 'string' }] } }
    expect(() => inspectEvmTypedDataRequest([account, duplicate], account, '8453')).toThrow('domain schema')
  })
})
