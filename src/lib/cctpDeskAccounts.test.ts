import { describe, expect, it } from 'vitest'
import { bridgeAccounts, usdcDisplay, usdcUnits } from './cctpDeskAccounts'
import { importWatchAddress } from './exchangeAccountImport'
import type { WalletRecord } from './walletVault'
import type { ConnectedExternalWallet } from './externalWallets'

describe('native USDC bridge selection', () => {
  it('preserves exact 6-decimal quantities including one base unit', () => {
    expect(usdcUnits('0.000001')).toBe(1n)
    expect(usdcDisplay(usdcUnits('9007199254.740993'))).toBe('9007199254.740993 USDC')
    for (const invalid of ['0', '-1', '0.0000001', '1e6', '18446744073709.551616']) expect(() => usdcUnits(invalid)).toThrow()
  })
  it('offers registered watched recipients independently of signing accounts', () => {
    const evm = '0x1111111111111111111111111111111111111111'
    const sol = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
    const watch = importWatchAddress({ accountScope: 'guest', provider: 'other', label: 'Recipient', network: 'ethereum-mainnet', address: evm })
    const local = { id: 'local', solanaAddress: sol, evmAddress: '0x2222222222222222222222222222222222222222' } as WalletRecord
    const external = { id: 'wrong-network', chain: 'evm', name: 'Testnet', address: evm, chainId: '0xaa36a7' } as ConnectedExternalWallet
    const { receivers, payers } = bridgeAccounts([local], [external], [watch])
    expect(receivers.find(row => row.name === 'Recipient')?.address).toBe(evm)
    expect(payers).toHaveLength(2)
    expect(payers.some(row => row.address === evm)).toBe(false)
    expect(receivers.some(row => row.name === 'Testnet')).toBe(false)
  })
})
