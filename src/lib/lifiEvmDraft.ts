const STORAGE_KEY = 'pdao-lifi-evm-draft-v1'
const SUPPORTED_MAINNETS = new Set([1, 8453, 42161, 4663, 5042])
const TOKEN_ADDRESS = /^0x[0-9a-fA-F]{40}$/

export type LifiEvmDraft = {
  version: 1
  fromChainId: number
  toChainId: number
  fromTokenAddress: string
  toTokenAddress: string
  amount: string
  slippage: string
  walletId: string
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function sessionStorageOrUndefined(): DraftStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}

function hasAsciiControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validDraft(value: unknown): value is LifiEvmDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const draft = value as Partial<LifiEvmDraft>
  return draft.version === 1 &&
    Number.isSafeInteger(draft.fromChainId) && SUPPORTED_MAINNETS.has(draft.fromChainId!) &&
    Number.isSafeInteger(draft.toChainId) && SUPPORTED_MAINNETS.has(draft.toChainId!) &&
    (draft.fromTokenAddress === '' || TOKEN_ADDRESS.test(draft.fromTokenAddress ?? '')) &&
    (draft.toTokenAddress === '' || TOKEN_ADDRESS.test(draft.toTokenAddress ?? '')) &&
    typeof draft.amount === 'string' && draft.amount.length <= 160 &&
    typeof draft.slippage === 'string' && draft.slippage.length <= 16 &&
    typeof draft.walletId === 'string' && draft.walletId.length <= 256 &&
    !hasAsciiControlCharacter(draft.walletId)
}

function copyDraft(draft: LifiEvmDraft): LifiEvmDraft {
  return {
    version: 1,
    fromChainId: draft.fromChainId,
    toChainId: draft.toChainId,
    fromTokenAddress: draft.fromTokenAddress,
    toTokenAddress: draft.toTokenAddress,
    amount: draft.amount,
    slippage: draft.slippage,
    walletId: draft.walletId,
  }
}

export function readLifiEvmDraft(storage = sessionStorageOrUndefined()): LifiEvmDraft | null {
  try {
    const raw = storage?.getItem(STORAGE_KEY)
    if (!raw || raw.length > 2048) return null
    const parsed: unknown = JSON.parse(raw)
    return validDraft(parsed) ? copyDraft(parsed) : null
  } catch {
    return null
  }
}

export function saveLifiEvmDraft(draft: LifiEvmDraft, storage = sessionStorageOrUndefined()): void {
  if (!validDraft(draft)) return
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(copyDraft(draft)))
  } catch {
    // Storage failure must not block the user's sign-in flow.
  }
}

export function clearLifiEvmDraft(storage = sessionStorageOrUndefined()): void {
  try {
    storage?.removeItem(STORAGE_KEY)
  } catch {
    // Storage cleanup is best-effort; the draft contains no credentials or quote.
  }
}
