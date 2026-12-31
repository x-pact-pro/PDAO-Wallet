import type { Plugin } from 'vite'

export const GCP_WALLET_API_RELEASE_ORIGIN: string
export function validateWalletApiReleaseOrigin(origin: string | undefined): boolean
export function emitWalletApiReleaseConfig(outDir: string, origin: string | undefined): Promise<'not-configured' | 'unchanged' | 'emitted'>
export function walletApiReleaseConfigPlugin(origin: string | undefined): Plugin
