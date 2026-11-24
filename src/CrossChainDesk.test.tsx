import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import CrossChainDesk from './CrossChainDesk'
import { readBridgeJournal, writeBridgeJournal, type BridgeJournal } from './lib/cctpJournal'

vi.mock('./lib/cctpDeskActions', () => ({
  bridgeMintRecipient: vi.fn(), freshBridgeAttestation: vi.fn(), prepareBridgeStep: vi.fn(),
  submitBridgeStep: vi.fn(), observeBridgeStep: vi.fn(), recoverBridgeStep: vi.fn(),
}))
vi.mock('./lib/walletVault', () => ({ listWallets: vi.fn().mockResolvedValue([]) }))
afterEach(() => vi.unstubAllGlobals())

it('enters the USDC-only desk with explicit amount and account choices before any signer action', () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  const markup = renderToStaticMarkup(<CrossChainDesk accountScope="guest" connectedWallets={[]} onOpenWallets={vi.fn()} />)
  expect(markup).toContain('Ethereum to Solana')
  expect(markup).toContain('Solana to Ethereum')
  expect(markup).toContain('registered recipient')
  expect(markup).toContain('destination payer')
  expect(markup).toContain('placeholder="0.000000" value=""')
  expect(markup).not.toMatch(/Sign source burn|Sign destination receive|Sign exact USDC approval/)
  expect(request).not.toHaveBeenCalled()
})

it('keeps original transaction references through reload and rejects another tab’s stale write', () => {
  const memory = new Map<string, string>()
  const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v),
    removeItem: (k: string) => { memory.delete(k) } }
  const intent = { sourceNetwork: 'solana', destinationNetwork: 'ethereum', amountUnits: '1000000', maxFeeUnits: '100',
    minimumReceiveUnits: '999900', sourceOwner: 'So11111111111111111111111111111111111111112',
    destinationOwner: '0x1111111111111111111111111111111111111111', mintRecipient: '0x1111111111111111111111111111111111111111' } as const
  const burn = writeBridgeJournal('guest', 0, { version: 1, phase: 'burn', intent }, storage)!
  expect(readBridgeJournal('another-user', storage)).toBeNull()
  const attesting = { ...burn, phase: 'attestation' as const, sourceReference: '3'.repeat(88), sourceMessage: `0x${'00'.repeat(376)}` }
  const updated = writeBridgeJournal('guest', burn.revision, attesting, storage)!
  expect(readBridgeJournal('guest', storage)).toEqual(updated)
  expect(() => writeBridgeJournal('guest', burn.revision, null, storage)).toThrow('another tab')
  const bad = { ...updated, phase: 'attestation', sourceMessage: '' } as BridgeJournal
  memory.set('pdao-cctp-usdc-v1/guest', JSON.stringify(bad))
  expect(() => readBridgeJournal('guest', storage)).toThrow('incomplete')
})
