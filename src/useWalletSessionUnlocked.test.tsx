import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WALLET_SESSION_STATE_EVENT } from './lib/walletSessionState'
import { useWalletSessionUnlocked } from './useWalletSessionUnlocked'

const { sessionState } = vi.hoisted(() => ({
  sessionState: { unlocked: false },
}))
vi.mock('./lib/walletVault', () => ({ isWalletSessionUnlocked: () => sessionState.unlocked }))

let root: ReturnType<typeof createRoot>
let unlocked = false

function View({ walletId }: { walletId?: string }) {
  unlocked = useWalletSessionUnlocked(walletId)
  return null
}

beforeEach(() => {
  const doc = Object.assign(new EventTarget(), { nodeType: 9, documentElement: { namespaceURI: 'http://www.w3.org/1999/xhtml' } })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    document: doc,
    HTMLIFrameElement: class {},
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fragment = Object.assign(new EventTarget(), { nodeType: 11, ownerDocument: doc })
  root = createRoot(fragment as unknown as DocumentFragment)
  unlocked = false
  sessionState.unlocked = false
})

afterEach(async () => {
  await act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('updates immediately for the selected wallet session without waiting for the poll', async () => {
  await act(async () => {
    root.render(<View walletId="wallet-1" />)
    await vi.waitFor(() => expect(unlocked).toBe(false))
  })

  await act(() => {
    const unrelated = new CustomEvent(WALLET_SESSION_STATE_EVENT, { detail: { walletId: 'wallet-2', unlocked: true } })
    window.dispatchEvent(unrelated)
  })
  expect(unlocked).toBe(false)

  sessionState.unlocked = true
  await act(() => {
    const opened = new CustomEvent(WALLET_SESSION_STATE_EVENT, { detail: { walletId: 'wallet-1', unlocked: true } })
    window.dispatchEvent(opened)
  })
  expect(unlocked).toBe(true)

  sessionState.unlocked = false
  await act(() => {
    const locked = new CustomEvent(WALLET_SESSION_STATE_EVENT, { detail: { walletId: 'wallet-1', unlocked: false } })
    window.dispatchEvent(locked)
  })
  expect(unlocked).toBe(false)
})
