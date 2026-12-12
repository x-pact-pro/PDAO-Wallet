import { Core } from '@walletconnect/core'
import { WalletKit } from '@reown/walletkit'
import { createEncryptedWalletConnectStorage } from './encryptedWalletConnectStorage'
import { isWalletSessionUnlocked } from './walletVault'

export async function createPdaoWalletKitClient(options: {
  walletId: string
  projectId: string
  metadataOrigin: string
}) {
  const { walletId, projectId, metadataOrigin } = options
  if (!isWalletSessionUnlocked(walletId)) throw new Error('Unlock this wallet in PDAO before restoring app connections.')
  if (!/^[a-f0-9]{32}$/i.test(projectId)) throw new Error('Wallet connections are not configured for this release.')
  const origin = new URL(metadataOrigin)
  if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Wallet connections require a trusted HTTPS origin.')

  const storage = await createEncryptedWalletConnectStorage(walletId)
  const core = await Core.init({
    projectId,
    customStoragePrefix: `pdao-walletkit-v1-${walletId}`,
    storage,
    telemetryEnabled: false,
    logger: 'silent',
  })
  return WalletKit.init({
    core,
    metadata: {
      name: 'PDAO Wallet',
      description: 'Connect to PDAO Wallet and review each wallet request.',
      url: origin.origin,
      icons: [`${origin.origin}/icons/pdao-128.png`],
    },
  })
}
