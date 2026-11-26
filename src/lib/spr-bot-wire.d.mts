/** Wallet-facing declarations for the verbatim Exchange SPR wire module. */
import type { LocalMandate, MandateScope } from './localMandate'

export const SOL_ASSET: string
export function exact(value: unknown, keys: readonly string[]): void
export function validateMandate(value: unknown): LocalMandate
export function canonicalMandateBytes(value: LocalMandate): Uint8Array
export function sprSigningBytes(kind: 'mandate' | 'source-binding' | 'revoke', value: LocalMandate | MandateScope): Uint8Array
