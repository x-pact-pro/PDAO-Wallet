export const WALLET_API_ORIGIN: string
export const DAPP_PROVIDER_OPTIONAL_ORIGINS: readonly string[]

export function isRpcTokenRequester(
  sender: { id?: string; url?: string; tab?: unknown } | undefined | null,
  extensionId: string,
  serviceWorkerUrl: string,
): boolean
