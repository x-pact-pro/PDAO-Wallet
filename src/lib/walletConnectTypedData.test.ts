import { Wallet } from 'ethers'
import { describe, expect, it, vi } from 'vitest'
import { assertWalletConnectTypedDataActive, reviewWalletConnectTypedData, signReviewedWalletConnectTypedData } from './walletConnectTypedData'
import type { WalletConnectTypedDataState } from './walletConnectTypedData'

const base = {
  domain: { name: 'PDAO Test', chainId: 1, verifyingContract: '0x1111111111111111111111111111111111111111' },
  types: { Permit: [{ name: 'details', type: 'Details' }], Details: [
    { name: 'nonce', type: 'uint256' }, { name: 'expiration', type: 'uint48' },
  ] },
  primaryType: 'Permit',
  message: { details: { nonce: '4', expiration: '1730000000' } },
}

describe('WalletConnect EIP-712 replay review', () => {
  it('allows valid signatures without optional replay fields and describes the signed scope', () => {
    const review = reviewWalletConnectTypedData({
      domain: { name: 'Loose domain' },
      types: { Message: [{ name: 'contents', type: 'string' }] },
      primaryType: 'Message',
      message: { contents: 'Sign in' },
    }, 'eip155:1')

    expect(review.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('No chainId'),
      expect.stringContaining('No valid verifyingContract'),
      expect.stringContaining('No nonce'),
      expect.stringContaining('No expiry'),
    ]))
  })

  it('accepts a bound Permit structure but warns that it may authorize token spending', () => {
    const review = reviewWalletConnectTypedData(base, 'eip155:1')
    expect(review.warnings).toEqual([
      'This permit-style signature may authorize token spending. Check the token, spender, amount, nonce and expiry before approving.',
    ])
  })

  it('rejects typed data whose declared chain differs from the active WalletConnect chain', () => {
    expect(() => reviewWalletConnectTypedData(base, 'eip155:8453')).toThrow(/network does not match/)
  })

  it('does not let unsigned nonce or expiry fields appear in the signed review', () => {
    const input = structuredClone(base)
    input.types.Details = [{ name: 'contents', type: 'string' }]
    const review = reviewWalletConnectTypedData({ ...input, message: { details: { ...input.message.details, contents: 'Example' } } }, 'eip155:1')
    expect(review.value).toEqual({ details: { contents: 'Example' } })
    expect(review.warnings).toEqual(expect.arrayContaining([expect.stringContaining('No nonce'), expect.stringContaining('No expiry')]))
  })

  it.each([undefined, null, '{', { ...base, primaryType: 'Details' }, { ...base, domain: { ...base.domain, chainId: Number.MAX_SAFE_INTEGER + 1 } }])('rejects malformed or misleading requests', value => {
    expect(() => reviewWalletConnectTypedData(value, 'eip155:1')).toThrow()
  })
})

describe('WalletConnect typed-data approval lifetime', () => {
  const wallet = Wallet.createRandom()
  const review = reviewWalletConnectTypedData(base, 'eip155:1')
  function state(): WalletConnectTypedDataState {
    return {
      session: { expiry: Date.now() / 1000 + 3600, namespaces: { eip155: { methods: ['eth_signTypedData_v4'], accounts: [`eip155:1:${wallet.address}`] } } },
      request: { params: { chainId: 'eip155:1', request: { method: 'eth_signTypedData_v4', params: [wallet.address, structuredClone(base)], expiryTimestamp: Date.now() / 1000 + 300 } } },
    }
  }

  it('supports account-scoped and chain-scoped approved namespaces', () => {
    const live = state()
    expect(() => assertWalletConnectTypedDataActive(review, wallet.address, live)).not.toThrow()
    live.session!.namespaces['eip155:1'] = live.session!.namespaces.eip155
    delete live.session!.namespaces.eip155
    expect(() => assertWalletConnectTypedDataActive(review, wallet.address, live)).not.toThrow()
  })

  it.each([
    ['missing session', (live: WalletConnectTypedDataState) => { delete live.session }],
    ['missing request', (live: WalletConnectTypedDataState) => { delete live.request }],
    ['expired session', (live: WalletConnectTypedDataState) => { live.session!.expiry = 0 }],
    ['expired request', (live: WalletConnectTypedDataState) => { live.request!.params.request.expiryTimestamp = 0 }],
    ['removed account', (live: WalletConnectTypedDataState) => { live.session!.namespaces.eip155.accounts = [] }],
    ['removed method', (live: WalletConnectTypedDataState) => { live.session!.namespaces.eip155.methods = [] }],
    ['wrong chain', (live: WalletConnectTypedDataState) => { live.request!.params.chainId = 'eip155:8453' }],
    ['wrong method', (live: WalletConnectTypedDataState) => { live.request!.params.request.method = 'personal_sign' }],
    ['wrong signer', (live: WalletConnectTypedDataState) => { (live.request!.params.request.params as unknown[])[0] = base.domain.verifyingContract }],
    ['changed message', (live: WalletConnectTypedDataState) => { (live.request!.params.request.params as unknown[])[1] = { ...base, message: { details: { nonce: '5', expiration: '1730000000' } } } }],
  ])('does not sign or return a signature after %s', async (_label, change) => {
    const live = state()
    const sign = vi.fn(async () => wallet.signTypedData(review.domain, review.types, review.value))
    change(live)
    await expect(signReviewedWalletConnectTypedData(review, wallet.address, () => live, sign)).rejects.toThrow()
    expect(sign).not.toHaveBeenCalled()

    const during = state()
    const delayed = vi.fn(async () => {
      const signature = await wallet.signTypedData(review.domain, review.types, review.value)
      change(during)
      return signature
    })
    await expect(signReviewedWalletConnectTypedData(review, wallet.address, () => during, delayed)).rejects.toThrow()
    expect(delayed).toHaveBeenCalledOnce()
  })

  it('returns the reviewed signature and rejects a different signer', async () => {
    const sign = () => wallet.signTypedData(review.domain, review.types, review.value)
    await expect(signReviewedWalletConnectTypedData(review, wallet.address, state, sign)).resolves.toMatch(/^0x/)
    const wrong = Wallet.createRandom()
    await expect(signReviewedWalletConnectTypedData(review, wallet.address, state, () => wrong.signTypedData(review.domain, review.types, review.value))).rejects.toThrow('did not match')
  })
})
