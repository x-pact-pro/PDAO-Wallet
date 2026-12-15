import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export const nativeDappEvmNetworks = [
  { id: 'ethereum', chainId: '0x1', label: 'Ethereum' },
  { id: 'base', chainId: '0x2105', label: 'Base' },
  { id: 'arbitrum', chainId: '0xa4b1', label: 'Arbitrum' },
  { id: 'robinhood', chainId: '0x1237', label: 'Robinhood Chain' },
  { id: 'arc', chainId: '0x13b2', label: 'Arc' },
] as const

export function nativeDappNetworkFromChainId(value: unknown) {
  if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value)) return undefined
  return nativeDappEvmNetworks.find(network => network.chainId.toLowerCase() === value.toLowerCase())
}

export type NativeDappRequest = Readonly<{
  id: string
  origin: string
  method: string
  params: unknown[]
}>

export type NativeDappRequestCancelled = Readonly<{
  id: string
  origin: string
  reason: string
}>

type NativeDappBrowserPlugin = {
  open(options: { url: string }): Promise<void>
  close(): Promise<void>
  setNetwork(options: { chainId: string }): Promise<void>
  respond(options: { id: string; result?: unknown; error?: { code: number; message: string }; chainId?: string }): Promise<void>
  addListener(eventName: 'request', listener: (request: NativeDappRequest) => void): Promise<PluginListenerHandle>
  addListener(eventName: 'requestCancelled', listener: (request: NativeDappRequestCancelled) => void): Promise<PluginListenerHandle>
  addListener(eventName: 'closed', listener: () => void): Promise<PluginListenerHandle>
}

export const nativeDappBrowser = registerPlugin<NativeDappBrowserPlugin>('NativeDappBrowser')

export function validDappBrowserUrl(value: string): string | undefined {
  const input = value.trim()
  if (!input || input.length > 2048) return undefined
  try {
    const url = new URL(input.includes('://') ? input : `https://${input}`)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return undefined
    return url.toString()
  } catch { return undefined }
}
