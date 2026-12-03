import { describe, expect, it } from 'vitest'
import { clearLifiEvmDraft, readLifiEvmDraft, saveLifiEvmDraft, type LifiEvmDraft } from './lifiEvmDraft'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    values,
  }
}

const draft: LifiEvmDraft = {
  version: 1,
  fromChainId: 1,
  toChainId: 8453,
  fromTokenAddress: '0x0000000000000000000000000000000000000000',
  toTokenAddress: '0x0000000000000000000000000000000000000000',
  amount: '0.01',
  slippage: '0.5',
  walletId: 'local:wallet-1',
}

describe('LI.FI EVM sign-in draft', () => {
  it('round-trips only the unsigned form fields and clears them after sign-in', () => {
    const storage = memoryStorage()
    saveLifiEvmDraft({ ...draft, password: 'not-persisted' } as LifiEvmDraft, storage)
    expect(readLifiEvmDraft(storage)).toEqual(draft)
    expect([...storage.values.values()].join(' ')).not.toMatch(/password|not-persisted|quote|signature|private.?key/i)
    clearLifiEvmDraft(storage)
    expect(readLifiEvmDraft(storage)).toBeNull()
  })

  it('rejects unsupported chains and malformed token addresses', () => {
    const storage = memoryStorage()
    storage.setItem('pdao-lifi-evm-draft-v1', JSON.stringify({ ...draft, fromChainId: 5 }))
    expect(readLifiEvmDraft(storage)).toBeNull()
    storage.setItem('pdao-lifi-evm-draft-v1', JSON.stringify({ ...draft, fromTokenAddress: 'not-an-address' }))
    expect(readLifiEvmDraft(storage)).toBeNull()
  })

  it('ignores oversized or malformed storage without throwing', () => {
    const storage = memoryStorage()
    storage.setItem('pdao-lifi-evm-draft-v1', '{')
    expect(readLifiEvmDraft(storage)).toBeNull()
    storage.setItem('pdao-lifi-evm-draft-v1', 'x'.repeat(2049))
    expect(readLifiEvmDraft(storage)).toBeNull()
    expect(() => saveLifiEvmDraft({ ...draft, walletId: '\u0000' }, storage)).not.toThrow()
    expect(readLifiEvmDraft(storage)).toBeNull()
  })
})
