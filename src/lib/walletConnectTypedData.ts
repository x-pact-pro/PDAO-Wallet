import { getBigInt, verifyTypedData } from 'ethers'
import type { TypedDataDomain, TypedDataField } from 'ethers'
import { snapshotEvmTypedData } from './evmTypedDataSnapshot'

type RecordValue = Record<string, unknown>

function asRecord(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
}

function hasAnyKey(value: unknown, candidates: Set<string>, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(item => hasAnyKey(item, candidates, depth + 1))
  return Object.entries(value as RecordValue).some(([key, child]) => candidates.has(key.toLowerCase()) || hasAnyKey(child, candidates, depth + 1))
}

export function reviewWalletConnectTypedData(value: unknown, chain: string) {
  let parsed: unknown = value
  if (typeof value === 'string') {
    if (value.length > 32_768) throw new Error('This typed-data request is too large to review safely.')
    try { parsed = JSON.parse(value) } catch { throw new Error('This app sent invalid typed data.') }
  }
  let serialized: string
  try { serialized = JSON.stringify(parsed) } catch { throw new Error('This app sent invalid typed data.') }
  if (!serialized) throw new Error('This app sent invalid typed data.')
  if (serialized.length > 32_768) throw new Error('This typed-data request is too large to review safely.')
  parsed = JSON.parse(serialized)
  const typed = asRecord(parsed)
  const domain = asRecord(typed?.domain)
  const types = asRecord(typed?.types)
  const message = asRecord(typed?.message)
  if (!typed || !domain || !types || !message || typeof typed.primaryType !== 'string') throw new Error('This app sent incomplete typed data.')
  if (!/^eip155:[0-9]+$/.test(chain)) throw new Error('This app sent an invalid typed-data network.')
  const chainId = chain.split(':')[1]
  if (domain.chainId !== undefined) {
    try {
      if (getBigInt(domain.chainId as string | number | bigint) !== BigInt(chainId)) throw new Error('The typed-data network does not match the connected app network.')
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('typed-data network')) throw reason
      throw new Error('This app sent an invalid typed-data network.')
    }
  }
  const cleanTypes: Record<string, TypedDataField[]> = Object.create(null)
  for (const [name, fields] of Object.entries(types)) {
    if (!Array.isArray(fields) || fields.some(field => {
      const item = asRecord(field)
      return !item || typeof item.name !== 'string' || typeof item.type !== 'string'
    })) throw new Error('This app sent invalid typed-data fields.')
    cleanTypes[name] = fields.map(field => ({ name: (field as TypedDataField).name, type: (field as TypedDataField).type }))
  }
  if (!Object.prototype.hasOwnProperty.call(cleanTypes, typed.primaryType)) throw new Error('This app sent typed data with an unknown primary type.')

  const snapshot = snapshotEvmTypedData(domain as TypedDataDomain, cleanTypes, message, typed.primaryType)
  const warnings: string[] = []
  if (domain.chainId === undefined) warnings.push('No chainId in the signing domain; the signature may be replayable on another network.')
  if (typeof domain.verifyingContract !== 'string' || !/^0x[0-9a-f]{40}$/i.test(domain.verifyingContract))
    warnings.push('No valid verifyingContract in the signing domain; the signature is not bound to a specific contract.')
  if (!hasAnyKey(snapshot.message, new Set(['nonce']))) warnings.push('No nonce was found in the signed message; replay protection may depend on the app.')
  if (!hasAnyKey(snapshot.message, new Set(['deadline', 'expiry', 'expiration', 'sigdeadline', 'validuntil'])))
    warnings.push('No expiry was found in the signed message; the signature may remain usable until revoked or consumed.')
  const permit2 = String(domain.verifyingContract || '').toLowerCase() === '0x000000000022d473030f116ddee9f6b43ac78ba3' || /permit/i.test(typed.primaryType)
  if (permit2) warnings.push('This permit-style signature may authorize token spending. Check the token, spender, amount, nonce and expiry before approving.')
  return Object.freeze({ ...snapshot, chain, value: snapshot.message, preview: snapshot.payloadJson, warnings: Object.freeze(warnings) })
}

type TypedDataReview = ReturnType<typeof reviewWalletConnectTypedData>
export type WalletConnectTypedDataState = {
  session?: { expiry: number; namespaces: Record<string, { chains?: string[]; accounts: string[]; methods: string[] }> }
  request?: { params: { chainId: string; request: { method: string; params: unknown; expiryTimestamp?: number } } }
}

export function assertWalletConnectTypedDataActive(review: TypedDataReview, account: string, state: WalletConnectTypedDataState, nowSeconds = Date.now() / 1000) {
  const { session, request } = state
  if (!session || !Number.isFinite(session.expiry) || session.expiry <= nowSeconds || !request) {
    throw new Error('This app request or connection has ended. Request it again before approving.')
  }
  const { method, params, expiryTimestamp } = request.params.request
  if (expiryTimestamp !== undefined && (!Number.isFinite(expiryTimestamp) || expiryTimestamp <= nowSeconds)) {
    throw new Error('This app signature request has expired.')
  }
  const chain = request.params.chainId
  const namespace = session.namespaces[chain] ?? session.namespaces.eip155
  if (chain !== review.chain || method !== 'eth_signTypedData_v4' || !namespace?.methods.includes(method) ||
    !namespace.accounts.some(value => value.toLowerCase() === `${chain}:${account}`.toLowerCase())) {
    throw new Error('This app is no longer approved for this account and signature method.')
  }
  if (!Array.isArray(params) || params.length !== 2 || typeof params[0] !== 'string' || params[0].toLowerCase() !== account.toLowerCase() ||
    reviewWalletConnectTypedData(params[1], chain).digest !== review.digest) {
    throw new Error('The app request changed. Review the current signature request before approving.')
  }
}

export async function signReviewedWalletConnectTypedData(
  review: TypedDataReview, account: string, getState: () => WalletConnectTypedDataState,
  sign: (review: TypedDataReview) => Promise<string>,
) {
  assertWalletConnectTypedDataActive(review, account, getState())
  const signature = await sign(review)
  assertWalletConnectTypedDataActive(review, account, getState())
  if (verifyTypedData(review.domain, review.types, review.value, signature).toLowerCase() !== account.toLowerCase()) {
    throw new Error('The signature did not match the reviewed message and selected PDAO account.')
  }
  return signature
}
