export type WalletMode = 'account' | 'independent'
export type ProtectionMode = 'device' | 'passkey' | 'legacy-secret'

export interface VaultPayload { mnemonic: string; createdAt: string }
export interface WalletRecord {
  id: string
  label: string
  mode: WalletMode
  ownerSub?: string
  ethereumAddress: string
  solanaAddress: string
  encrypted: string
  salt: string
  iv: string
  createdAt: string
  version: 1 | 2
  protection?: ProtectionMode
  credentialId?: string
  vaultId?: string
}
export interface Balances { eth?: string; sol?: string; loading: boolean; error?: string }
export interface DerivedAccount { index: number; ethereumAddress: string; solanaAddress: string }
