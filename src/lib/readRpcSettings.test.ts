import { afterEach, expect, it, vi } from 'vitest'
import {
  readRpcEndpoints,
  saveReadRpcEndpoint,
  validateReadRpcUrl,
  verifyReadRpcEndpoint,
} from './readRpcSettings'

const solanaMainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
function storage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
}

afterEach(() => vi.unstubAllGlobals())

it('accepts only HTTPS endpoints outside browser-local address ranges', () => {
  expect(validateReadRpcUrl(' https://rpc.example.org/path ')).toBe('https://rpc.example.org/path')
  for (const endpoint of [
    'http://rpc.example.org',
    'https://localhost:8545',
    'https://service.local/rpc',
    'https://127.0.0.1/rpc',
    'https://2130706433/rpc',
    'https://192.168.1.9',
    'https://[::1]:8545',
    'https://user:password@rpc.example.org',
    'https://rpc.example.org/rpc#fragment',
  ]) expect(() => validateReadRpcUrl(endpoint)).toThrow()
})

it('keeps custom endpoints only in session storage and ignores malformed stored values', () => {
  const target = storage()
  saveReadRpcEndpoint('base-mainnet', 'https://base.example.org/rpc?key=read-only', target)
  expect(readRpcEndpoints(target)).toEqual({ 'base-mainnet': 'https://base.example.org/rpc?key=read-only' })
  target.setItem('pdao.read-rpc-endpoints.session.v1', '{"solana-mainnet":"http://bad","ethereum-mainnet":"https://eth.example.org"}')
  expect(readRpcEndpoints(target)).toEqual({ 'ethereum-mainnet': 'https://eth.example.org/' })
})

it('verifies EVM chain ID and Solana genesis hash before accepting a custom endpoint', async () => {
  const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.credentials).toBe('omit')
    expect(init?.referrerPolicy).toBe('no-referrer')
    expect(init?.redirect).toBe('error')
    const body = JSON.parse(String(init?.body)) as { method: string }
    const result = body.method === 'getGenesisHash' ? solanaMainnet : '0x2105'
    return Response.json({ jsonrpc: '2.0', id: 1, result })
  })
  expect(await verifyReadRpcEndpoint('solana-mainnet', 'https://sol.example.org/rpc', request)).toBe('https://sol.example.org/rpc')
  expect(await verifyReadRpcEndpoint('base-mainnet', 'https://base.example.org/rpc', request)).toBe('https://base.example.org/rpc')
  expect(request).toHaveBeenCalledTimes(2)
  await expect(verifyReadRpcEndpoint('ethereum-mainnet', 'https://wrong.example.org/rpc', request))
    .rejects.toThrow('This endpoint did not verify as Ethereum Mainnet.')
})
