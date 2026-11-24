import { describe, expect, it, vi } from 'vitest'
import { accountImportMessage, approvedWatchRecords, importWalletConnectAccounts, walletConnectProjectId } from './walletConnectAccountImport'

const ethereum = '0x1111111111111111111111111111111111111111'
const solanaChain = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const solana = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'
const pairTopic = 'a'.repeat(64)
const sessionTopic = 'b'.repeat(64)
const allowed = {
  eip155: { accounts: [`eip155:1:${ethereum}`], methods: [], events: [] },
  [solanaChain]: { accounts: [`${solanaChain}:${solana}`], methods: [], events: [] },
}

function fixture(expiresIn = 250) {
  const keys: string[] = []
  type Session = { topic: string; pairingTopic?: string; namespaces: unknown }
  let settle: (session: Session) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const settlement = new Promise((resolve, fail) => {
    settle = ({ pairingTopic = pairTopic, ...session }) => resolve({ ...session, pairingTopic })
    reject = fail
  })
  const uri = `wc:${pairTopic}@2?expiryTimestamp=${Math.floor(Date.now() / 1000) + expiresIn}&relay-protocol=irn&symKey=${'c'.repeat(64)}`
  const connect = vi.fn(async () => { keys.push(pairTopic); return { uri, approval: () => settlement } })
  const disconnect = vi.fn(async () => {})
  const dropPair = vi.fn(async ({ topic }: { topic: string }) => { keys.splice(keys.indexOf(topic), 1) })
  const publish = vi.fn<(uri: string, expiresAt: number) => void | Promise<void>>()
  const clear = vi.fn()
  const controller = new AbortController()
  const client = {
    connect, disconnect,
    session: { getAll: vi.fn<() => { topic: string; pairingTopic: string; self: { publicKey: string } }[]>(() => []), delete: vi.fn() },
    core: {
      pairing: { pairings: { keys }, disconnect: dropPair },
      expirer: { del: vi.fn() },
      crypto: { deleteSymKey: vi.fn(), deleteKeyPair: vi.fn() },
    },
  }
  const begin = () => importWalletConnectAccounts({
    client: client as unknown as Parameters<typeof importWalletConnectAccounts>[0]['client'],
    accountScope: 'fixture', signal: controller.signal, showPairing: publish, hidePairing: clear,
  })
  return { begin, client, controller, connect, disconnect, dropPair, publish, clear, settle, reject, uri }
}

describe('WalletConnect public address import', () => {
  it('requires a genuine-shaped deployment project ID', () => {
    expect(walletConnectProjectId(undefined)).toBeUndefined()
    expect(walletConnectProjectId('https://relay.example/not-an-id')).toBeUndefined()
    expect(walletConnectProjectId('12ab'.repeat(8))).toBe('12ab'.repeat(8))
  })

  it('validates both requested mainnet scopes and persists no signing capability', () => {
    expect(approvedWatchRecords(allowed, 'owner')).toMatchObject([
      { kind: 'watch-address', accountScope: 'owner', network: 'ethereum-mainnet', address: ethereum, canSign: false, canTrade: false },
      { kind: 'watch-address', accountScope: 'owner', network: 'solana-mainnet', address: solana, canSign: false, canTrade: false },
    ])
  })

  it.each([
    { ...allowed.eip155, methods: ['personal_sign'] },
    { ...allowed.eip155, events: ['accountsChanged'] },
    { ...allowed.eip155, accounts: [`eip155:8453:${ethereum}`] },
    { ...allowed.eip155, chains: ['eip155:8453'] },
    { ...allowed.eip155, accounts: ['eip155:1:invalid'] },
  ])('rejects excessive permissions or invalid addresses', grant => {
    expect(() => approvedWatchRecords({ eip155: grant }, 'owner')).toThrow()
  })

  it('offers a fresh expiring link, then closes both session and pairing before preview', async () => {
    const f = fixture()
    const pending = f.begin()
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledWith(f.uri, expect.any(Number)))
    expect(f.connect).toHaveBeenCalledWith({ optionalNamespaces: {
      eip155: { chains: ['eip155:1'], methods: [], events: [] },
      solana: { chains: [solanaChain], methods: [], events: [] },
    } })
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await expect(pending).resolves.toHaveLength(2)
    expect(f.clear).toHaveBeenCalledOnce()
    expect(f.disconnect).toHaveBeenCalledWith({ topic: sessionTopic, reason: { code: 6000, message: 'User disconnected.' } })
    expect(f.dropPair).toHaveBeenCalledWith({ topic: pairTopic })
  })

  it('discards a racing delayed approval and closes both session and pairing', async () => {
    const f = fixture()
    const pending = f.begin()
    const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    f.controller.abort()
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await aborted
    expect(f.disconnect).toHaveBeenCalledOnce()
    expect(f.dropPair).toHaveBeenCalledWith({ topic: pairTopic })
  })

  it('waits for correlated relay approval after a successful native launch', async () => {
    const f = fixture()
    f.publish.mockResolvedValueOnce(undefined)
    const imported = vi.fn()
    const pending = f.begin().then(imported)
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    expect(imported).not.toHaveBeenCalled()
    expect(f.disconnect).not.toHaveBeenCalled()
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await pending
    expect(imported).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ address: ethereum, canSign: false })]))
    expect(f.disconnect).toHaveBeenCalledOnce()
  })

  it('never imports an approval belonging to a different pairing', async () => {
    const f = fixture()
    const pending = f.begin()
    const failed = expect(pending).rejects.toThrow('approval for a different pairing')
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    f.settle({ topic: sessionTopic, pairingTopic: 'd'.repeat(64), namespaces: allowed })
    await failed
    expect(f.disconnect).not.toHaveBeenCalled()
    expect(f.dropPair).toHaveBeenCalledWith({ topic: pairTopic })
  })

  it('drains a delayed approval after the native handoff failed without copying provider errors into user status', async () => {
    const f = fixture()
    f.publish.mockRejectedValueOnce(new Error(`Fixture launch failure, internal native data: ${f.uri}`))
    const pending = f.begin().catch(accountImportMessage)
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await expect(pending).resolves.toBe('WalletConnect could not finish. Check your connection and try a wallet that supports account-only approval.')
    expect(f.disconnect).toHaveBeenCalledOnce()
    expect(f.dropPair).toHaveBeenCalledOnce()
  })

  it('closes the pairing on wallet rejection and never creates a record', async () => {
    const f = fixture()
    const pending = f.begin()
    const failed = expect(pending).rejects.toThrow('Wallet declined')
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    f.reject(new Error('Wallet declined'))
    await failed
    expect(f.clear).toHaveBeenCalledOnce()
    expect(f.disconnect).not.toHaveBeenCalled()
    expect(f.dropPair).toHaveBeenCalledOnce()
  })

  it('drops local keys and withholds the preview if the relay cannot confirm close', async () => {
    const f = fixture()
    f.client.session.getAll.mockReturnValue([{ topic: sessionTopic, pairingTopic: pairTopic, self: { publicKey: 'fixture-key' } }])
    f.disconnect.mockRejectedValue(new Error('Relay offline'))
    const pending = f.begin()
    const failed = expect(pending).rejects.toThrow('relay could not confirm')
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce())
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await failed
    expect(f.client.core.crypto.deleteSymKey).toHaveBeenCalledWith(sessionTopic)
    expect(f.client.core.crypto.deleteKeyPair).toHaveBeenCalledWith('fixture-key')
    expect(f.client.session.delete).toHaveBeenCalledOnce()
    expect(f.dropPair).toHaveBeenCalledOnce()
  })

  it('does not expose an expired URI and closes a racing approval', async () => {
    const f = fixture(-1)
    const pending = f.begin()
    const failed = expect(pending).rejects.toThrow('valid pairing link')
    await vi.waitFor(() => expect(f.connect).toHaveBeenCalledOnce())
    expect(f.publish).not.toHaveBeenCalled()
    f.settle({ topic: sessionTopic, namespaces: allowed })
    await failed
    expect(f.disconnect).toHaveBeenCalledOnce()
  })
})
