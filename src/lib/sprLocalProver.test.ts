import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { hasNativeSol1x2, hasNativeSolWithdrawal1x2 } from './sprLocalProver'

it('emits the redirect-free hosted bootstrap from the canonical MV3 sandbox in a production build', async () => {
  const { build } = await import('vite')
  const root = mkdtempSync(join(tmpdir(), 'pdao-spr-bootstrap-'))
  try {
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Wallet fixture</title>')
    await build({ root, configFile: fileURLToPath(new URL('../../vite.config.ts', import.meta.url)), publicDir: false, logLevel: 'silent' })
    expect(readFileSync(join(root, 'dist/spr-prover/sandbox.bin'))).toEqual(
      readFileSync(new URL('../../public/spr-prover/sandbox.html', import.meta.url)))
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

// Exercise the guard from the exact packaged worker with public shape data only.
const worker = readFileSync(new URL('../../public/spr-prover/worker.js', import.meta.url), 'utf8')
const accepts = runInNewContext(`${worker}\nsupported`, { self: {}, crypto, performance, TextEncoder, TextDecoder })
const hex = (n: bigint | number) => `0x${n.toString(16)}`
const sol = 14744269619966411208579211824598458697587494354926760081771325075741142829156n
const scalarOrder = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
function note(amount: number, owner = 2, tag = 3, dummy = false) {
  return { isDummy: hex(+dummy), ownerPkHash: hex(tag), utxo: {
    amount: hex(amount), owner: hex(owner), asset: hex(dummy ? 0 : sol), domain: hex(dummy ? 1 : 3),
    ringProgramId: hex(0), ringDataHash: hex(0), dataHash: hex(0),
  } }
}
function shape(withdrawal: boolean) {
  return { circuitType: 'transfer-confidential', nInputs: 1, nOutputs: 2, inputFlags: hex(1),
    inputs: [note(42)], outputs: withdrawal ? [note(17), note(0, 0, 3, true)] : [note(25), note(17, 4, 5)],
    ringProgramId: hex(0), signerPkHashes: [hex(3), hex(0)], publishedOutputOwnerPkHashes: [hex(3), hex(withdrawal ? 3 : 5)],
    publicAmounts: [hex(withdrawal ? scalarOrder - 25n : 0), hex(0), hex(0)],
    publicAssets: [hex(withdrawal ? sol : 0), hex(0), hex(0)],
  }
}

describe('packaged native SOL 1×2 worker', () => {
  it('keeps server rendering passive and unavailable', () => {
    expect(hasNativeSol1x2()).toBe(false)
    expect(hasNativeSolWithdrawal1x2()).toBe(false)
  })
  it('allows supported secure Firefox extension contexts to use the local prover', () => {
    const extensionWindow: { isSecureContext: boolean; top?: unknown } = { isSecureContext: true }
    extensionWindow.top = extensionWindow
    vi.stubGlobal('window', extensionWindow)
    vi.stubGlobal('location', { protocol: 'moz-extension:' })
    vi.stubGlobal('Worker', class {})
    vi.stubGlobal('MessageChannel', class {})
    try {
      expect(hasNativeSol1x2()).toBe(true)
      expect(hasNativeSolWithdrawal1x2()).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('binds each session to one action with positive change', () => {
    expect(accepts(shape(false), 'transfer')).toBe(true)
    expect(accepts(shape(true), 'self-withdrawal')).toBe(true)
    expect(accepts(shape(true), 'transfer')).toBe(false)
    expect(accepts(shape(false), 'self-withdrawal')).toBe(false)
    expect(accepts(shape(true), 'unknown')).toBe(false)
  })
  it('rejects a different public amount, asset, owner, signer, dummy, or zero change', () => {
    const mutations = [
      (b: ReturnType<typeof shape>) => { b.publicAmounts[0] = hex(scalarOrder - 24n) },
      (b: ReturnType<typeof shape>) => { b.publicAssets[0] = hex(1) },
      (b: ReturnType<typeof shape>) => { b.publicAmounts[1] = hex(1) },
      (b: ReturnType<typeof shape>) => { b.outputs[0].utxo.owner = hex(4) },
      (b: ReturnType<typeof shape>) => { b.signerPkHashes[0] = hex(4) },
      (b: ReturnType<typeof shape>) => { b.publishedOutputOwnerPkHashes[1] = hex(5) },
      (b: ReturnType<typeof shape>) => { b.outputs[1].utxo.amount = hex(1) },
      (b: ReturnType<typeof shape>) => { b.outputs[0].utxo.amount = hex(0); b.publicAmounts[0] = hex(scalarOrder - 42n) },
    ]
    for (const mutate of mutations) {
      const body = shape(true)
      mutate(body)
      expect(accepts(body, 'self-withdrawal')).toBe(false)
    }
  })
})
