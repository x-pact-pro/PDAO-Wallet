export type WalletMode = 'account' | 'independent'

export interface VaultPayload {
  mnemonic: string
  createdAt: string
}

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
  version: 1
}

export interface Balances {
  eth?: string
  sol?: string
  loading: boolean
  error?: string
}
