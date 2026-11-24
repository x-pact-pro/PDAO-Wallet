import { BILLING_API_ORIGIN } from './assistantBilling'

export const sprEndpoint = `${BILLING_API_ORIGIN}/v1/spr`
export const privateReadMessages = {
  unlock: 'The passphrase did not unlock the selected local wallet.',
  authorize: 'Authorize wallet account access to read private activity.',
  unavailable: 'The Mainnet private balance service is unavailable. Try again later.',
  quota: 'The private read limit has been reached. Try again after the quota resets.',
  stale: 'The private indexer has not reached the finalized slot for this read.',
  unsupported: 'The selected authority or indexed activity could not be fully reconciled by this reader.',
  invalid: 'The private balance service returned an invalid response.',
  runtime: 'This browser could not initialize the local private balance reader.',
} as const
export type PrivateReadFailure = keyof typeof privateReadMessages
export class PrivateReadError extends Error {
  readonly code: PrivateReadFailure
  constructor(code: PrivateReadFailure) { super(privateReadMessages[code]); this.code = code }
}
export type PrivateAsset = { mint: string; baseUnits: string; ring?: string }
export type PrivateSnapshot = {
  slot: number
  balances: PrivateAsset[]
  history: Array<PrivateAsset & { signature: string; index: string; slot: string; kind: string; direction: string }>
}

const fields: Record<string, readonly string[]> = {
  getUserRecords: ['owners'],
  getShieldedTransactionsByTags: ['tags', 'filters', 'minContextSlot', 'paginationToken', 'limit'],
  getEncryptedUtxosByTags: ['tags', 'filters', 'minContextSlot', 'paginationToken', 'limit'],
  getShieldedTransactionsByNullifiers: ['nullifiers', 'filters', 'minContextSlot', 'paginationToken', 'limit'],
}

function gatewayFailure(status: number, code: unknown): PrivateReadFailure {
  if (status === 401 || status === 403) return 'authorize'
  if (status === 429) return 'quota'
  if (code === 'spr_indexer_behind') return 'stale'
  if (code === 'spr_invalid_response' || status === 400) return 'invalid'
  return 'unavailable'
}

/** Adapts only the official cold-sync reader's four JSON-RPC messages. */
export function createSprReadGateway(token: string, slot: number, signal: AbortSignal, send: typeof fetch = fetch) {
  let failure: PrivateReadError | undefined
  const transport: typeof fetch = async (url, init) => {
    try {
      if (failure) throw failure
      signal.throwIfAborted()
      const { id, method, params } = JSON.parse(String(init?.body))
      if (typeof method !== 'string' || !Object.hasOwn(fields, method) || String(url) !== `${sprEndpoint}/${method}` ||
          !params || typeof params !== 'object' || !Object.keys(params).every(k => fields[method].includes(k))) {
        throw new PrivateReadError('invalid')
      }
      // Pin every history stream and page to one observed finalized slot.
      if (method !== 'getUserRecords') {
        params.minContextSlot = slot
        params.filters = { slot: { ...params.filters?.slot, lte: slot } }
      }
      const response = await send(`${sprEndpoint}/${method}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ params }), signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new PrivateReadError(gatewayFailure(response.status, body?.error))
      }
      const body = await response.json().catch(() => { throw new PrivateReadError('invalid') })
      if (body?.network !== 'mainnet' || body.method !== method || !Number.isSafeInteger(body.result?.context?.slot)) {
        throw new PrivateReadError('invalid')
      }
      if (body.result.context.slot < slot) throw new PrivateReadError('stale')
      if (method !== 'getUserRecords' && (!Array.isArray(body.result.data) ||
          body.result.data.some((group: {slot?: number} | null) => !Number.isSafeInteger(group?.slot) || group!.slot! > slot))) {
        throw new PrivateReadError('invalid')
      }
      return Response.json({ jsonrpc: '2.0', id, result: body.result })
    } catch (error) {
      signal.throwIfAborted()
      failure = error instanceof PrivateReadError ? error : new PrivateReadError('unavailable')
      throw failure
    }
  }
  return { transport, failure: () => failure }
}
