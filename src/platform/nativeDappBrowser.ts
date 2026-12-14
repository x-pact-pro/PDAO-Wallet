import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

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
