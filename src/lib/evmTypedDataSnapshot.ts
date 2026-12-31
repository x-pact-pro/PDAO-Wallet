import { TypedDataEncoder } from 'ethers'
import type { TypedDataDomain, TypedDataField } from 'ethers'

function freezeTree<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child)
    Object.freeze(value)
  }
  return value
}

/** Project the review through the same encoder used by the local signer. */
export function snapshotEvmTypedData(
  domain: TypedDataDomain, types: Record<string, TypedDataField[]>,
  message: Record<string, unknown>, primaryType: string,
) {
  const signingTypes = Object.fromEntries(Object.entries(types).filter(([name]) => name !== 'EIP712Domain'))
  const encoder = TypedDataEncoder.from(signingTypes)
  if (encoder.primaryType !== primaryType) throw new Error('The typed signature action does not match its signing schema.')
  // getPayload validates all values and projects nested structs/arrays onto
  // their declared fields. Extra JSON properties are not signed by EIP-712.
  const payload = TypedDataEncoder.getPayload(domain, signingTypes, message) as {
    domain: TypedDataDomain; types: Record<string, TypedDataField[]>;
    message: Record<string, unknown>; primaryType: string;
  }
  const suppliedDomain = Object.hasOwn(types, 'EIP712Domain') ? types.EIP712Domain : undefined
  const encodedDomain = payload.types.EIP712Domain
  if (suppliedDomain && (suppliedDomain.length !== encodedDomain.length || suppliedDomain.some(field =>
    !encodedDomain.some(encoded => encoded.name === field.name && encoded.type === field.type)) ||
    new Set(suppliedDomain.map(field => field.name)).size !== suppliedDomain.length)) {
    throw new Error('The signature domain schema does not match its domain values.')
  }
  const normalizedTypes = Object.fromEntries(Object.entries(payload.types).filter(([name]) => name !== 'EIP712Domain'))
  return freezeTree({
    domain: payload.domain, types: normalizedTypes, message: payload.message,
    primaryType: payload.primaryType, payloadJson: JSON.stringify(payload, null, 2),
    digest: TypedDataEncoder.hash(payload.domain, normalizedTypes, payload.message),
  })
}
