import { Capacitor, registerPlugin } from '@capacitor/core'

type NativeWallet = { id: string; name: string }

const pluginName = 'NativeWalletConnectHandoff'
const plugin = registerPlugin<{
  listWallets(): Promise<{ wallets: NativeWallet[] }>
  prepareLaunch(options: { id: string; walletId: string }): Promise<void>
}>(pluginName)
const appOrigin = 'https://localhost'
const launchFailure = 'Could not open the selected wallet. Return to PDAO Wallet and start a new pairing.'
const launchErrors = new Map([
  ['wallet_unavailable', 'The selected wallet is no longer available for WalletConnect. Refresh the wallet list.'],
  ['invalid_pairing', 'The WalletConnect link is invalid, expired or already used. Start a new pairing.'],
  ['not_foreground', 'Return to PDAO Wallet and start a new pairing.'],
])

export function isNativeWalletConnectHandoffAvailable(): boolean {
  return typeof window !== 'undefined' && window.top === window && window.location.origin === appOrigin &&
    Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable(pluginName)
}

export async function listNativeWalletConnectWallets(): Promise<NativeWallet[]> {
  if (!isNativeWalletConnectHandoffAvailable()) return []
  return (await plugin.listWallets()).wallets
}

/** Resolves when Android accepts the launch. The SDK must still await and verify wallet approval. */
export async function openNativeWalletConnectWallet(walletId: string, uri: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (!isNativeWalletConnectHandoffAvailable()) {
    throw new Error('Same-device WalletConnect is unavailable on this Android WebView.')
  }
  const id = crypto.randomUUID()
  await new Promise<void>((resolve, reject) => {
    let port: MessagePort | undefined
    const finish = (error?: Error) => {
      clearTimeout(timer)
      window.removeEventListener('message', receivePort)
      signal?.removeEventListener('abort', abort)
      port?.close()
      if (error) reject(error)
      else resolve()
    }
    const abort = () => finish(new DOMException('WalletConnect handoff cancelled.', 'AbortError'))
    const receivePort = ({ data, ports }: MessageEvent<unknown>) => {
      if (data !== id || ports.length !== 1) return
      window.removeEventListener('message', receivePort)
      port = ports[0]
      if (signal?.aborted) return abort()
      port.onmessage = ({ data: status }) => finish(status === 'launched' ? undefined : new Error(launchErrors.get(status) ?? launchFailure))
      try {
        port.postMessage(uri)
      } catch {
        finish(new Error(launchFailure))
      }
    }
    const timer = setTimeout(() => finish(new Error(launchFailure)), 8_000)
    signal?.addEventListener('abort', abort, { once: true })
    window.addEventListener('message', receivePort)
    void plugin.prepareLaunch({ id, walletId }).catch((error: { code?: string }) => {
      finish(new Error(launchErrors.get(error?.code ?? '') ?? launchFailure))
    })
  })
}
