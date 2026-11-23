import { PublicKey } from '@solana/web3.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CLASSIC_TOKEN_PROGRAM, SOL_MINT, USDC_MINT } from './lib/jupiterOrder'
import { solanaMainnetRpcUrl } from './lib/solanaMainnet'
import { useSwapBalance } from './useSwapBalance'

const owner = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
const other = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 33))
const payer = owner.toBase58()
const tokenProgram = new PublicKey(CLASSIC_TOKEN_PROGRAM)
const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const rents = new Map([[0, 890_880], [137, 1_844_880], [165, 2_039_280], [166, 2_046_240], [170, 2_074_080]])
const empty = { balance: null, max: null, loading: false, reserve: null }

let observe: ReturnType<typeof useSwapBalance>
let root: ReturnType<typeof createRoot>
let read: (method: string, params: unknown[], signal: AbortSignal) => string | Promise<string>
const network = vi.fn(async (url: string, init: RequestInit) => {
  expect(String(url)).toBe(solanaMainnetRpcUrl)
  expect(init.method).toBe('POST')
  const { id, method, params } = JSON.parse(String(init.body))
  const result = await read(method, params, init.signal!)
  return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${result}}`)
})

function View(props: { input: Parameters<typeof useSwapBalance> }) {
  observe = useSwapBalance(...props.input)
  return null
}

const render = (...input: Parameters<typeof useSwapBalance>) => act(() => root.render(<View input={input} />))

async function waitForLoadedBalance() {
  // ATA derivation uses Web Crypto and can finish after the initial render's act.
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(observe.loading).toBe(false)
  }, { interval: 1 })
}

async function renderLoaded(...input: Parameters<typeof useSwapBalance>) {
  await render(...input)
  await waitForLoadedBalance()
}

const contextual = (value: string) => `{"context":{"slot":42},"value":${value}}`

function rent(method: string, params: unknown[]) {
  expect(method).toBe('getMinimumBalanceForRentExemption')
  expect(params).toEqual([params[0], { commitment: 'confirmed' }])
  expect(rents.has(Number(params[0]))).toBe(true)
  return String(rents.get(Number(params[0])))
}

function tokenSnapshot({ sol = 5_000_000, missing = false, frozen = false, wrongOwner = false, wrongMint = false,
  program = CLASSIC_TOKEN_PROGRAM } = {}) {
  const mint = new PublicKey(USDC_MINT)
  const mintData = new Uint8Array(82)
  mintData.set([6, 1], 44)
  const account = new Uint8Array(165)
  account.set((wrongMint ? new PublicKey(SOL_MINT) : mint).toBytes())
  account.set((wrongOwner ? other : owner).toBytes(), 32)
  new DataView(account.buffer).setBigUint64(64, 18_446_744_073_709_551_615n, true)
  account[108] = frozen ? 2 : 1
  const encode = (data: Uint8Array, owner: string, lamports = 1) => ({
    data: [Buffer.from(data).toString('base64'), 'base64'], executable: false, owner, lamports, space: data.length, rentEpoch: 0,
  })
  return contextual(JSON.stringify([
    encode(new Uint8Array(), PublicKey.default.toBase58(), sol),
    encode(mintData, program), missing ? null : encode(account, program),
  ]))
}

beforeEach(() => {
  const doc = Object.assign(new EventTarget(), { nodeType: 9, documentElement: { namespaceURI: 'http://www.w3.org/1999/xhtml' } })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fragment = Object.assign(new EventTarget(), { nodeType: 11, ownerDocument: doc })
  root = createRoot(fragment as unknown as DocumentFragment)
  network.mockClear()
  vi.stubGlobal('fetch', network)
  read = rent
})

afterEach(async () => {
  await act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('keeps u64 SOL lamports exact and reserves the larger current Jupiter or Pump ceiling', async () => {
  read = (method, params) => {
    if (method !== 'getBalance') return rent(method, params)
    expect(params).toEqual([payer, { commitment: 'confirmed' }])
    return contextual('9007199254740993')
  }
  await renderLoaded(payer, SOL_MINT)
  expect(observe).toEqual({ balance: '9007199.254740993', max: '9007199.247879913', loading: false, reserve: '0.00686108' })
})

it('uses wire reserves only for matching payer and input mint and clamps Max at zero', async () => {
  read = (method, params) => method === 'getBalance' ? contextual('5000') : rent(method, params)
  const quote = { payer, mint: SOL_MINT, maxNetworkFee: 5_000n, maxAccountRent: 1n }
  await renderLoaded(payer, SOL_MINT, quote)
  expect(observe).toEqual({ balance: '0.000005', max: '0', loading: false, reserve: '0.000005001' })
  expect(network).toHaveBeenCalledTimes(1)
  await renderLoaded(other.toBase58(), SOL_MINT, quote)
  expect(observe.reserve).toBe('0.00686108')
})

it.each([
  [{}, '18446744073709.551615', '18446744073709.551615'],
  [{ sol: 4_786_999 }, '18446744073709.551615', '0'],
  [{ frozen: true }, '18446744073709.551615', '0'],
  [{ missing: true }, '0', '0'],
  [{ wrongOwner: true }, null, null],
  [{ wrongMint: true }, null, null],
  [{ program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }, null, null],
] as const)('reads only the debited ATA for %j', async (fixture, balance, max) => {
  const [ata] = await PublicKey.findProgramAddress(
    [owner.toBytes(), tokenProgram.toBytes(), new PublicKey(USDC_MINT).toBytes()], associatedProgram,
  )
  read = (method, params) => {
    if (method !== 'getMultipleAccounts') return rent(method, params)
    expect(params).toEqual([[payer, USDC_MINT, ata.toBase58()], { commitment: 'confirmed', encoding: 'base64' }])
    return tokenSnapshot(fixture)
  }
  await renderLoaded(payer, USDC_MINT)
  expect(observe).toEqual({ balance, max, loading: false, reserve: '0.004787' })
})

it('clears immediately on input changes and aborts superseded RPCs without publishing late responses', async () => {
  let signal!: AbortSignal
  let finish!: (value: string) => void
  read = (method, params, requestSignal) => {
    if (method === 'getMultipleAccounts') return tokenSnapshot()
    if (method !== 'getBalance') return rent(method, params)
    if (params[0] === payer) return contextual('1000000000')
    signal = requestSignal
    return new Promise(resolve => { finish = resolve })
  }
  await renderLoaded(payer, SOL_MINT)
  expect(observe.balance).toBe('1')
  await render(other.toBase58(), SOL_MINT)
  expect(observe.balance).toBeNull()
  expect(observe.loading).toBe(true)
  await render(payer, USDC_MINT)
  expect(signal.aborted).toBe(true)
  await act(() => finish(contextual('5000000000')))
  await waitForLoadedBalance()
  expect(observe.balance).toBe('18446744073709.551615')
  await render('', USDC_MINT)
  expect(observe).toEqual(empty)
})

it('withholds Max when the rent ceiling cannot be read', async () => {
  read = (method, params) => {
    if (method === 'getBalance') return contextual('1000000000')
    if (params[0] === 165) throw new Error('fixture outage')
    return rent(method, params)
  }
  await renderLoaded(payer, SOL_MINT)
  expect(observe).toEqual({ balance: '1', max: null, reserve: null, loading: false })
})
