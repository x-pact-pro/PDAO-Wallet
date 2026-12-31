import { TypedDataEncoder, Wallet, verifyTypedData } from 'ethers'
import { describe, expect, it } from 'vitest'
import { snapshotEvmTypedData } from './evmTypedDataSnapshot'

const domain = { name: 'Test app', chainId: 1 }
const types = {
  Request: [{ name: 'details', type: 'Details[]' }, { name: 'enabled', type: 'bool' }],
  Details: [{ name: 'value', type: 'uint256' }],
}
const message = { details: [{ value: '0x20000000000001', nonce: '123' }], enabled: 'false', deadline: '9999999999' }

describe('EIP-712 display and signing snapshot', () => {
  it('shows only signed fields, including nested arrays, with exact normalized values', () => {
    const review = snapshotEvmTypedData(domain, types, message, 'Request')
    expect(review.message).toEqual({ details: [{ value: '9007199254740993' }], enabled: true })
    expect(review.payloadJson).not.toContain('deadline')
    expect(review.payloadJson).not.toContain('nonce')
    expect(review.digest).toBe(TypedDataEncoder.hash(domain, types, message))
  })

  it('does not label a nested type as the root that will be signed', () => {
    expect(() => snapshotEvmTypedData(domain, types, message, 'Details')).toThrow('does not match')
  })

  it('detaches and freezes domain, schemas, nested values and arrays', () => {
    const original = structuredClone({ domain, types, message })
    const review = snapshotEvmTypedData(original.domain, original.types, original.message, 'Request')
    original.message.details[0].value = '1'
    original.types.Details[0].name = 'other'
    original.domain.name = 'Changed'
    expect(review.digest).toBe(TypedDataEncoder.hash(review.domain, review.types, review.message))
    expect(() => { (review.message.details as { value: string }[])[0].value = '1' }).toThrow()
    expect(() => { review.types.Request[0].name = 'other' }).toThrow()
    expect(Object.isFrozen(review.domain)).toBe(true)
  })

  it('rejects a domain schema which misrepresents what the signer encodes', () => {
    expect(() => snapshotEvmTypedData(domain, { ...types, EIP712Domain: [{ name: 'name', type: 'string' }] }, message, 'Request')).toThrow('domain schema')
    expect(() => snapshotEvmTypedData({}, { ...types, EIP712Domain: [] }, message, 'Request')).not.toThrow()
  })

  it.each([Number.MAX_SAFE_INTEGER + 1, -1, '1.5', (1n << 256n).toString()])('rejects invalid uint256 values: %s', value => {
    expect(() => snapshotEvmTypedData(domain, types, { ...message, details: [{ value }] }, 'Request')).toThrow()
  })

  it('signs the displayed snapshot with the established SDK and recovers the selected account', async () => {
    const wallet = Wallet.createRandom()
    const review = snapshotEvmTypedData(domain, types, message, 'Request')
    const signature = await wallet.signTypedData(review.domain, review.types, review.message)
    expect(verifyTypedData(domain, types, message, signature)).toBe(wallet.address)
    const displayed = JSON.parse(review.payloadJson)
    delete displayed.types.EIP712Domain
    expect(verifyTypedData(displayed.domain, displayed.types, displayed.message, signature)).toBe(wallet.address)
  })
})
