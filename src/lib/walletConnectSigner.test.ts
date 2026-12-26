import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectEvmWallet } from './externalWallets'
import {
  createNativeRpc, nativeIntent, prepareNativeReview, readNativePending, recordWalletHandoff, submitNativeTransfer,
  type EvmNetwork, type NativePendingStorage,
} from './nativeSend'
import { authorizeWalletConnectTransaction, connectWalletConnectSigner, isWalletConnectSigner } from './walletConnectSigner'

const account = `0x${'12'.repeat(20)}`
const recipient = `0x${'34'.repeat(20)}`
const pairingTopic = 'a'.repeat(64)
const sessionTopic = 'b'.repeat(64)
const hash = `0x${'cd'.repeat(32)}`
const chainId = 'eip155:1'
const scope = {
  accounts: [`${chainId}:${account}`], chains: [chainId], methods: ['eth_sendTransaction'], events: ['accountsChanged', 'chainChanged'],
}
const transfer = { from: account, to: recipient, value: '0x1', gas: '0x6270', gasPrice: '0x2', nonce: '0x7', chainId: '0x1' }
const chainByNetwork: Record<EvmNetwork, { reference: string; hex: string }> = {
  ethereum: { reference: 'eip155:1', hex: '0x1' },
  base: { reference: 'eip155:8453', hex: '0x2105' },
  arbitrum: { reference: 'eip155:42161', hex: '0xa4b1' },
  robinhood: { reference: 'eip155:4663', hex: '0x1237' },
  arc: { reference: 'eip155:5042', hex: '0x13b2' },
}
const reads = {
  eth_estimateGas: '0x5208', eth_gasPrice: '0x2', eth_getBalance: '0x1000000000000000', eth_getTransactionCount: '0x7',
  eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' }, eth_maxPriorityFeePerGas: '0x3b9aca00',
}

type Session = { topic: string; pairingTopic: string; namespaces: unknown; acknowledged: boolean; expiry: number }
type Request = { topic: string; chainId: string; request: { method: string; params: unknown[] }; expiry: number }
type Initialize = NonNullable<Parameters<typeof connectWalletConnectSigner>[1]>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(network: EvmNetwork = 'ethereum') {
  const { reference: chainId, hex } = chainByNetwork[network]
  const scope = {
    accounts: [`${chainId}:${account}`], chains: [chainId], methods: ['eth_sendTransaction'], events: ['accountsChanged', 'chainChanged'],
  }
  const transfer = network === 'arc'
    ? { from: account, to: recipient, value: '0x1', gas: '0x6270', maxFeePerGas: '0x4a817c800',
        maxPriorityFeePerGas: '0x3b9aca00', nonce: '0x7', chainId: hex, type: '0x2' }
    : { from: account, to: recipient, value: '0x1', gas: '0x6270', gasPrice: '0x2', nonce: '0x7', chainId: hex, type: '0x0' }
  const event = new EventEmitter()
  const approval = deferred<Session>()
  const sessions = new Map<string, Session>()
  const keys: string[] = []
  const expiresAt = (Math.floor(Date.now() / 1000) + 299) * 1000
  const uri = `wc:${pairingTopic}@2?relay-protocol=irn&symKey=${'c'.repeat(64)}&expiryTimestamp=${expiresAt / 1000}`
  const client = {
    connect: vi.fn(async () => { keys.push(pairingTopic); return { uri, approval: () => approval.promise } }),
    session: { getAll: () => [...sessions.values()] },
    disconnect: vi.fn(async ({ topic }: { topic: string }) => { sessions.delete(topic) }),
    request: vi.fn<(notice: Request) => Promise<unknown>>(async () => hash),
    core: {
      pairing: { pairings: { keys }, disconnect: vi.fn(async () => { keys.length = 0 }) },
      heartbeat: { stop: vi.fn() },
      relayer: { transportClose: vi.fn(async () => {}) },
    },
    on: event.on.bind(event), off: event.off.bind(event),
  }
  const controller = new AbortController()
  const initialize = vi.fn<Initialize>(async () => client as unknown as Awaited<ReturnType<Initialize>>)
  const options = {
    appOrigin: 'https://wallet.example', projectId: 'abc1'.repeat(8), walletId: 'pdao-test-wallet', network, signal: controller.signal,
    showPairing: vi.fn<(uri: string, expiresAt: number) => void>(), hidePairing: vi.fn(),
    openWalletForRequest: vi.fn(),
    readEthereum: vi.fn(async (method: keyof typeof reads, _params: unknown[]) => reads[method]),
  }
  function settle(overrides: Partial<Session> = {}) {
    const session = {
      topic: sessionTopic, pairingTopic, namespaces: { eip155: scope }, acknowledged: true,
      expiry: Math.floor(Date.now() / 1000) + 600, ...overrides,
    }
    sessions.set(session.topic, session)
    if (!keys.includes(session.pairingTopic)) keys.push(session.pairingTopic)
    approval.resolve(session)
  }
  const begin = () => connectWalletConnectSigner(options, initialize)
  const connect = async (overrides?: Partial<Session>) => {
    const started = begin()
    await vi.waitFor(() => expect(options.showPairing).toHaveBeenCalledOnce())
    settle(overrides)
    return started
  }
  return { begin, connect, client, controller, event, expiresAt, initialize, options, settle, sessions, uri, chainId, scope, transfer, hex, network }
}

afterEach(() => { vi.useRealTimers() })

describe('WalletConnect EVM Mainnet signer', () => {
  it('requests a single transaction permission on explicit connect and presents one valid pairing', async () => {
    const f = fixture()
    expect(f.initialize).not.toHaveBeenCalled()
    const connecting = f.begin()
    await vi.waitFor(() => expect(f.options.showPairing).toHaveBeenCalledWith(f.uri, f.expiresAt))
    expect(f.initialize).toHaveBeenCalledWith(f.options.projectId, f.options.appOrigin, f.options.walletId)
    expect(f.client.connect).toHaveBeenCalledExactlyOnceWith({
      optionalNamespaces: { eip155: { chains: [chainId], methods: ['eth_sendTransaction'], events: scope.events } },
    })
    expect(f.client.request).not.toHaveBeenCalled()
    f.settle()
    const handle = await connecting
    expect(f.options.hidePairing).toHaveBeenCalledOnce()
    expect(isWalletConnectSigner(handle.option.provider)).toBe(true)
    expect(isWalletConnectSigner({ request: async () => [] })).toBe(false)
    await expect(connectEvmWallet(handle.option)).resolves.toMatchObject({ chain: 'evm', chainId: '0x1', address: account })
    expect(f.client.request).not.toHaveBeenCalled()
    expect(f.options.readEthereum).not.toHaveBeenCalled()
    await handle.close()
  })

  it('restores one active, narrowly scoped encrypted session without starting a second pairing', async () => {
    const f = fixture()
    f.settle()
    const handle = await f.begin()

    expect(f.initialize).toHaveBeenCalledWith(f.options.projectId, f.options.appOrigin, f.options.walletId)
    expect(f.client.connect).not.toHaveBeenCalled()
    expect(f.options.showPairing).not.toHaveBeenCalled()
    await expect(connectEvmWallet(handle.option)).resolves.toMatchObject({ chain: 'evm', chainId: '0x1', address: account })
    await handle.close()
    expect(f.client.disconnect).toHaveBeenCalledWith({ topic: sessionTopic, reason: { code: 6000, message: 'User disconnected.' } })
  })

  it.each(['base', 'arbitrum'] as const)('supports reviewed transactions on the explicitly selected %s Mainnet', async network => {
    const f = fixture(network)
    const handle = await f.connect()
    const { provider } = handle.option
    expect(f.client.connect).toHaveBeenCalledExactlyOnceWith({
      optionalNamespaces: { eip155: { chains: [f.chainId], methods: ['eth_sendTransaction'], events: f.scope.events } },
    })
    await expect(provider.request({ method: 'eth_chainId' })).resolves.toBe(f.hex)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [f.transfer] })).resolves.toBe(hash)
    expect(f.client.request).toHaveBeenCalledExactlyOnceWith({
      topic: sessionTopic, chainId: f.chainId, request: { method: 'eth_sendTransaction', params: [f.transfer] }, expiry: 300,
    })
    await expect(provider.request({ method: 'eth_sendTransaction', params: [{ ...f.transfer, chainId: '0x1' }] }))
      .rejects.toMatchObject({ code: 4200 })
    await handle.close()
  })

  it('accepts only Arc type-2 fee fields for its native transfer and exact contract signing', async () => {
    const f = fixture('arc')
    const handle = await f.connect()
    const { provider } = handle.option
    const transfer = f.transfer
    await expect(provider.request({ method: 'eth_sendTransaction', params: [transfer] })).resolves.toBe(hash)
    for (const change of [
      { gasPrice: '0x1' }, { type: '0x0' }, { maxFeePerGas: '0x1' },
      { maxPriorityFeePerGas: '0x4a817c801' },
    ]) {
      await expect(provider.request({ method: 'eth_sendTransaction', params: [{ ...transfer, ...change }] }))
        .rejects.toMatchObject({ code: 4200 })
    }
    await expect(provider.request({ method: 'eth_getBlockByNumber', params: ['latest', false] }))
      .resolves.toEqual(reads.eth_getBlockByNumber)
    await expect(provider.request({ method: 'eth_maxPriorityFeePerGas' })).resolves.toBe(reads.eth_maxPriorityFeePerGas)

    const contractCall = {
      from: account, to: recipient, value: '0x0', data: '0x12345678', gas: '0x186a0',
      maxFeePerGas: '0x4a817c800', maxPriorityFeePerGas: '0x3b9aca00', nonce: '0x7',
      chainId: f.hex, type: '0x2',
    }
    authorizeWalletConnectTransaction(provider, contractCall, Date.now() + 60_000)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).resolves.toBe(hash)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [{
      ...contractCall, maxFeePerGas: '0x4a817c801',
    }] })).rejects.toMatchObject({ code: 4200 })
    await handle.close()
  })

  it('fails closed before initialization for missing configuration, wrong origin or abandoned scope', async () => {
    const f = fixture()
    await expect(connectWalletConnectSigner({ ...f.options, projectId: '' }, f.initialize)).rejects.toThrow('unavailable')
    await expect(connectWalletConnectSigner({ ...f.options, network: 'polygon' as EvmNetwork }, f.initialize))
      .rejects.toThrow('supported EVM Mainnet')
    for (const appOrigin of ['http://wallet.example', 'https://wallet.example/other', 'https://a@wallet.example']) {
      await expect(connectWalletConnectSigner({ ...f.options, appOrigin }, f.initialize)).rejects.toThrow('HTTPS identity')
    }
    f.controller.abort()
    await expect(f.begin()).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.initialize).not.toHaveBeenCalled()
  })

  it.each([
    { eip155: { ...fixture().scope, methods: [] } },
    { eip155: { ...fixture().scope, methods: ['eth_sendTransaction', 'personal_sign'] } },
    { eip155: { ...fixture().scope, chains: ['eip155:1', 'eip155:8453'] } },
    { eip155: { ...fixture().scope, accounts: ['eip155:8453:' + account] } },
    { eip155: { ...fixture().scope, accounts: [`eip155:1:${account}`, `eip155:1:${recipient}`] } },
    { eip155: { ...fixture().scope, events: [...fixture().scope.events, 'message'] } },
    { eip155: { ...fixture().scope, events: ['chainChanged', 'chainChanged'] } },
    { eip155: { ...fixture().scope, permissions: [] } },
    { eip155: fixture().scope, solana: fixture().scope },
  ])('closes an overbroad grant %o without exposing a provider', async namespaces => {
    const f = fixture()
    await expect(f.connect({ namespaces })).rejects.toThrow('single-account')
    await vi.waitFor(() => expect(f.client.core.relayer.transportClose).toHaveBeenCalledOnce())
    expect(f.client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: sessionTopic }))
    expect(f.client.request).not.toHaveBeenCalled()
  })

  it.each([{ pairingTopic: 'e'.repeat(64) }, { topic: pairingTopic }, { acknowledged: false }, { expiry: 1 }])(
    'rejects an approval outside the exact live proposal %o', async overrides => {
      const f = fixture()
      await expect(f.connect(overrides)).rejects.toThrow('single-account')
      await vi.waitFor(() => expect(f.client.core.heartbeat.stop).toHaveBeenCalledOnce())
    },
  )

  it('drains late approval after the picker is cancelled and drops the pairing', async () => {
    const f = fixture()
    const began = expect(f.begin()).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(f.options.showPairing).toHaveBeenCalledOnce())
    f.controller.abort()
    await began
    expect(f.options.hidePairing).toHaveBeenCalledOnce()
    f.settle()
    await vi.waitFor(() => expect(f.client.core.relayer.transportClose).toHaveBeenCalledOnce())
    expect(f.client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: sessionTopic }))
    expect(f.client.core.pairing.disconnect).toHaveBeenCalledWith({ topic: pairingTopic })
    expect(f.client.request).not.toHaveBeenCalled()
  })

  it('drops a client that finishes initializing after the owner leaves', async () => {
    const f = fixture()
    const late = deferred<Awaited<ReturnType<Initialize>>>()
    f.initialize.mockReturnValueOnce(late.promise)
    const aborted = expect(f.begin()).rejects.toMatchObject({ name: 'AbortError' })
    f.controller.abort()
    await aborted
    late.resolve(await f.initialize(f.options.projectId, f.options.appOrigin, f.options.walletId))
    await vi.waitFor(() => expect(f.client.core.relayer.transportClose).toHaveBeenCalledOnce())
    expect(f.client.connect).not.toHaveBeenCalled()
    expect(f.options.showPairing).not.toHaveBeenCalled()
  })

  it('refuses approval after the pairing wall-clock expiry even if the page timer was suspended', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const expired = expect(f.begin()).rejects.toThrow('pairing has expired')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.options.showPairing).toHaveBeenCalledOnce()
    vi.setSystemTime(f.expiresAt + 1)
    f.settle()
    await expired
    await vi.advanceTimersByTimeAsync(0)
    expect(f.client.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: sessionTopic }))
  })

  it.each(['session_delete', 'session_expire', 'permission change', 'chain change', 'account change', 'scope abort'] as const)(
    'retires the option before pending account reads finish on %s',
    async cause => {
      const f = fixture()
      const handle = await f.connect({ namespaces: { [chainId]: { ...scope, chains: undefined, events: [] } } })
      const provider = handle.option.provider
      const retired = vi.fn()
      const accountChanged = vi.fn()
      const removed = vi.fn()
      handle.onInvalidated(retired)
      handle.onInvalidated(removed)()
      provider.on?.('accountsChanged', accountChanged)
      const slowRead = deferred<string>()
      f.options.readEthereum.mockReturnValueOnce(slowRead.promise)
      const reading = expect(provider.request({ method: 'eth_getBalance', params: [account, 'pending'] })).rejects.toMatchObject({ code: 4900 })
      f.event.emit('session_delete', { topic: 'd'.repeat(64) })
      expect(handle.isActive()).toBe(true)
      if (cause === 'permission change') f.event.emit('session_update', { topic: sessionTopic, params: { namespaces: { eip155: { ...scope, methods: [] } } } })
      else if (cause === 'chain change') f.event.emit('session_event', { topic: sessionTopic, params: { chainId, event: { name: 'chainChanged', data: '0x2105' } } })
      else if (cause === 'account change') f.event.emit('session_event', { topic: sessionTopic, params: { chainId, event: { name: 'accountsChanged', data: [recipient] } } })
      else if (cause === 'scope abort') f.controller.abort()
      else f.event.emit(cause, { topic: sessionTopic })
      expect(handle.isActive()).toBe(false)
      expect(retired).toHaveBeenCalledOnce()
      expect(accountChanged).toHaveBeenCalledExactlyOnceWith([])
      expect(removed).not.toHaveBeenCalled()
      const lateSubscriber = vi.fn()
      handle.onInvalidated(lateSubscriber)
      expect(lateSubscriber).toHaveBeenCalledOnce()
      slowRead.resolve('0x1')
      await reading
      await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([])
      await expect(provider.request({ method: 'eth_chainId' })).rejects.toMatchObject({ code: 4900 })
      await handle.close()
    },
  )

  it('expires at the original approved deadline even when the client extends the session', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const expiry = Math.floor(Date.now() / 1000) + 3
    const handle = await f.connect({ expiry })
    const saved = f.sessions.get(sessionTopic)!
    f.sessions.set(sessionTopic, { ...saved, expiry: expiry + 60 })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(handle.isActive()).toBe(false)
    await handle.close()
    expect(f.client.core.relayer.transportClose).toHaveBeenCalledOnce()
  })

  it('revokes locally before remote cleanup and reports an unconfirmed remote close', async () => {
    const f = fixture()
    const handle = await f.connect()
    f.client.disconnect.mockRejectedValueOnce(new Error('offline'))
    const close = handle.close()
    expect(handle.close()).toBe(close)
    expect(handle.isActive()).toBe(false)
    await expect(close).rejects.toThrow('confirm that remote access ended')
    expect(f.client.core.relayer.transportClose).toHaveBeenCalledOnce()
  })

  it('keeps native reads on the supplied read-only route and refuses other calls or transaction forms', async () => {
    const f = fixture()
    const handle = await f.connect()
    const { provider } = handle.option
    await expect(provider.request({ method: 'eth_estimateGas', params: [{ from: account, to: recipient, value: '0x1' }] })).resolves.toBe(reads.eth_estimateGas)
    await expect(provider.request({ method: 'eth_getTransactionCount', params: [account, 'pending'] })).resolves.toBe('0x7')
    await expect(provider.request({ method: 'eth_gasPrice' })).resolves.toBe('0x2')
    for (const method of ['personal_sign', 'eth_signTypedData_v4', 'wallet_switchEthereumChain', 'eth_sendRawTransaction', 'eth_call', 'solana_signTransaction']) {
      await expect(provider.request({ method })).rejects.toMatchObject({ code: 4200 })
    }
    await expect(provider.request({ method: 'eth_getBalance', params: [recipient, 'pending'] })).rejects.toMatchObject({ code: 4200 })
    await expect(provider.request({ method: 'eth_getBalance', params: [account, 'latest'] })).rejects.toMatchObject({ code: 4200 })
    await expect(provider.request({ method: 'eth_estimateGas', params: [{ ...transfer, data: '0x1' }] })).rejects.toMatchObject({ code: 4200 })
    for (const change of [{ chainId: '0x2' }, { from: recipient }, { to: null }, { value: '0x0' }, { gas: '0x0' }, { nonce: '0x00' },
      { data: '0xdead' }, { maxFeePerGas: '0x1' }, { accessList: [] }, { type: '0x2' }]) {
      await expect(provider.request({ method: 'eth_sendTransaction', params: [{ ...transfer, ...change }] })).rejects.toMatchObject({ code: 4200 })
    }
    await expect(provider.request({ method: 'eth_sendTransaction', params: [Object.create(transfer)] })).rejects.toMatchObject({ code: 4200 })
    expect(f.options.readEthereum).toHaveBeenCalledTimes(3)
    expect(f.client.request).not.toHaveBeenCalled()
    await handle.close()
  })

  it('permits only one unexpired contract transaction matching the current wallet review', async () => {
    const f = fixture()
    const handle = await f.connect()
    const { provider } = handle.option
    const contractCall = {
      from: account, to: recipient, value: '0x0', data: '0x12345678',
      gas: '0x186a0', gasPrice: '0x2', nonce: '0x7', chainId: '0x1', type: '0x0',
    }

    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).rejects.toMatchObject({ code: 4200 })
    expect(f.client.request).not.toHaveBeenCalled()

    authorizeWalletConnectTransaction(provider, contractCall, Date.now() + 60_000)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [{ ...contractCall, value: '0x1' }] }))
      .rejects.toMatchObject({ code: 4200 })
    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).rejects.toMatchObject({ code: 4200 })
    expect(f.client.request).not.toHaveBeenCalled()

    authorizeWalletConnectTransaction(provider, contractCall, Date.now() + 60_000)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).resolves.toBe(hash)
    expect(f.client.request).toHaveBeenCalledOnce()
    expect(f.client.request.mock.calls[0][0].request).toEqual({ method: 'eth_sendTransaction', params: [contractCall] })
    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).rejects.toMatchObject({ code: 4200 })
    expect(f.client.request).toHaveBeenCalledOnce()
    await handle.close()
  })

  it('rejects malformed or expired reviewed contract transactions before WalletConnect handoff', async () => {
    const f = fixture()
    const handle = await f.connect()
    const { provider } = handle.option
    const contractCall = {
      from: account, to: recipient, value: '0x0', data: '0x12345678',
      gas: '0x186a0', gasPrice: '0x2', nonce: '0x7', chainId: '0x1',
    }
    for (const invalid of [
      { ...contractCall, chainId: '0x5' },
      { ...contractCall, to: '0x0000000000000000000000000000000000000000' },
      { ...contractCall, data: '0x123' },
      { ...contractCall, type: '0x2' },
      Object.create(contractCall),
    ]) {
      expect(() => authorizeWalletConnectTransaction(provider, invalid, Date.now() + 60_000)).toThrow()
    }
    expect(() => authorizeWalletConnectTransaction(provider, contractCall, Date.now())).toThrow()

    vi.useFakeTimers()
    const expiresAt = Date.now() + 500
    authorizeWalletConnectTransaction(provider, contractCall, expiresAt)
    await vi.advanceTimersByTimeAsync(501)
    await expect(provider.request({ method: 'eth_sendTransaction', params: [contractCall] })).rejects.toMatchObject({ code: 4200 })
    expect(f.client.request).not.toHaveBeenCalled()
    await handle.close()
  })

  it('opens the wallet only after the exact relay request was sent and preserves a hash arriving after local revocation', async () => {
    const f = fixture()
    const handle = await f.connect()
    const response = deferred<string>()
    f.client.request.mockReturnValueOnce(response.promise)
    const { provider } = handle.option
    const pending = provider.request({ method: 'eth_sendTransaction', params: [transfer] })
    const [notice] = f.client.request.mock.calls[0]
    expect(notice).toEqual({ topic: sessionTopic, chainId, request: { method: 'eth_sendTransaction', params: [transfer] }, expiry: 300 })
    expect(f.options.openWalletForRequest).not.toHaveBeenCalled()
    await expect(provider.request({ method: 'eth_sendTransaction', params: [transfer] })).rejects.toMatchObject({ code: -32002 })
    f.event.emit('session_request_sent', { ...notice, request: { ...notice.request } })
    await Promise.resolve()
    expect(f.options.openWalletForRequest).not.toHaveBeenCalled()
    f.event.emit('session_request_sent', notice)
    f.event.emit('session_request_sent', notice)
    await Promise.resolve()
    expect(f.options.openWalletForRequest).toHaveBeenCalledOnce()
    f.controller.abort()
    expect(handle.isActive()).toBe(false)
    response.resolve(hash)
    await expect(pending).resolves.toBe(hash)
    expect(f.client.request).toHaveBeenCalledOnce()
    await handle.close()
  })

  it.each(['hash', 'lost', 'declined'] as const)(
    'integrates with reviewed native Send and records the original handoff as %s',
    async mode => {
      vi.useFakeTimers()
      const f = fixture()
      const handle = await f.connect()
      const local = new Map<string, string>()
      const storage: NativePendingStorage = {
        getItem: key => local.get(key) ?? null, setItem: (key, value) => { local.set(key, value) }, removeItem: key => { local.delete(key) },
      }
      const nativeRpc = vi.fn<typeof fetch>(async (_endpoint, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number; method: string }
        const results: Record<string, string> = { eth_chainId: '0x1', eth_estimateGas: '0x5209' }
        if (!Object.hasOwn(results, request.method)) throw new Error(`Unexpected native RPC: ${request.method}`)
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: results[request.method] }))
      })
      const rpc = createNativeRpc({ solana: ['https://sol.invalid'], evm: ['https://eth.invalid'] }, nativeRpc)
      const externalEvm = (method: string, params: unknown[]) => handle.option.provider.request({ method, params })
      const review = await prepareNativeReview(rpc, nativeIntent('fixture', 'evm', account, recipient, '0.000000000000000001'), externalEvm)
      const response = deferred<string>()
      f.client.request.mockImplementationOnce(() => {
        expect(readNativePending(storage)).toMatchObject({ units: '1', from: account, to: recipient, reference: null, acknowledged: false })
        return response.promise
      })
      const sign = vi.fn(async () => ({ wire: '', reference: '' }))
      const pending = submitNativeTransfer({ rpc, review, storage, externalEvm, sign,
        onPending: vi.fn(), assertCurrent: async () => { expect(handle.isActive()).toBe(true) },
        onWalletHandoff: (original, result) => { void result.then(outcome => recordWalletHandoff(storage, original, outcome)) },
      })
      const original = await pending
      expect(readNativePending(storage)?.id).toBe(original.id)
      if (mode === 'lost') await vi.advanceTimersByTimeAsync(300_001)
      else if (mode === 'hash') response.resolve(hash)
      else response.reject({ code: 5000 })
      await vi.advanceTimersByTimeAsync(0)
      if (mode === 'hash') expect(readNativePending(storage)).toMatchObject({ id: original.id, reference: hash, acknowledged: true })
      if (mode === 'lost') expect(readNativePending(storage)).toMatchObject({ id: original.id, reference: null, acknowledged: false })
      if (mode === 'declined') expect(readNativePending(storage)).toBeNull()
      expect(f.client.request).toHaveBeenCalledOnce()
      expect(nativeRpc.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method)).toContain('eth_estimateGas')
      expect(sign).not.toHaveBeenCalled()
      await handle.close()
    },
  )
})
