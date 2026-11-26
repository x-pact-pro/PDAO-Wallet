export type VoiceActivity = 'dictation' | 'playback' | 'conversation'
type Lease = { kind: VoiceActivity; stop: () => Promise<void> }
let active: Lease | undefined
const listeners = new Set<() => void>()
const changed = () => listeners.forEach(listener => listener())

export const getVoiceActivity = (): VoiceActivity | null => active?.kind ?? null
export function subscribeVoiceActivity(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
/** Synchronous across components and native adapters, including backend waits. */
export function reserveVoiceActivity(kind: VoiceActivity, stop: () => Promise<void>): (() => void) | null {
  if (active) return null
  const lease = { kind, stop }
  active = lease; changed()
  return () => {
    if (active === lease) { active = undefined; changed() }
  }
}
/** Explicit user recovery only. A failed stop retains the shared reservation. */
export async function stopVoiceActivity() {
  const lease = active
  if (!lease) return
  await lease.stop()
  if (active === lease) { active = undefined; changed() }
}
