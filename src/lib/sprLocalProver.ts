/** A synchronous platform check. Downloading and initializing require explicit activation. */
export function hasNativeSol1x2(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && window.top === window &&
    ['https:', 'chrome-extension:', 'moz-extension:'].includes(location.protocol) && Boolean(globalThis.crypto?.subtle) &&
    typeof WebAssembly === 'object' && typeof Worker === 'function' && typeof MessageChannel === 'function' &&
    typeof DecompressionStream === 'function' && typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
}

export function hasNativeSolWithdrawal1x2(): boolean {
  return hasNativeSol1x2()
}

async function enable(action: 'transfer' | 'self-withdrawal', signal: AbortSignal) {
  signal.throwIfAborted()
  if (!hasNativeSol1x2()) throw new Error('This runtime cannot isolate the local SOL prover.')
  const { openLocalSolProver } = await import('./sprLocalProverSession')
  return openLocalSolProver(action, signal)
}

export const enableNativeSol1x2 = (signal: AbortSignal) => enable('transfer', signal)
export const enableNativeSolWithdrawal1x2 = (signal: AbortSignal) => enable('self-withdrawal', signal)
