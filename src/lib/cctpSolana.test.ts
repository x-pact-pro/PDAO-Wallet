import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { HDNodeWallet, SigningKey, computeAddress, getBytes, hexlify, keccak256, zeroPadValue } from 'ethers'
import bs58 from 'bs58'
import type { ConnectedExternalWallet } from './externalWallets'
import type { CctpIntent } from './cctpStatus'
import {
  CCTP_ETHEREUM_TOKEN_MESSENGER,
  CCTP_ETHEREUM_USDC,
  CCTP_SOLANA_TOKEN_MESSENGER,
  CCTP_SOLANA_USDC,
  readCctpEthereumBurn,
} from './cctpEthereum'
import {
  CCTP_SOLANA_ALT,
  CCTP_SOLANA_TRANSMITTER,
  cctpSolanaUsdcAta,
  prepareCctpSolanaBurn,
  prepareCctpSolanaReceive,
  readCctpSolanaBurn,
  readCctpSolanaDestinationReadiness,
  readCctpSolanaStatus,
  submitCctpSolana,
  verifyCctpSolanaDestination,
  type CctpSolanaPending,
} from './cctpSolana'

// Ethereum's finalized receipt loader is independently covered by cctpEthereum.test. All Solana RPC is in memory.
vi.mock('./cctpEthereum', async (original) => ({
  ...(await original<typeof import('./cctpEthereum')>()),
  readCctpEthereumBurn: vi.fn(),
}))
const signer = await Keypair.generate(),
  recipient = (await Keypair.generate()).publicKey,
  feeOwner = (await Keypair.generate()).publicKey
const edOwner = signer.publicKey.toBase58(),
  ethOwner = '0x1111111111111111111111111111111111111111'
const mint = new PublicKey(CCTP_SOLANA_USDC),
  tm = new PublicKey(CCTP_SOLANA_TOKEN_MESSENGER),
  mt = new PublicKey(CCTP_SOLANA_TRANSMITTER)
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  system = new PublicKey('11111111111111111111111111111111')
const attesters = ['first', 'second']
  .map((label) => new SigningKey(keccak256(new TextEncoder().encode(`CCTP synthetic ${label} attester`))))
  .sort((a, b) => (BigInt(computeAddress(a.publicKey)) < BigInt(computeAddress(b.publicKey)) ? -1 : 1))
const asWord = (v: string) => getBytes(zeroPadValue(v, 32)),
  enc = new TextEncoder(),
  pda = async (p: PublicKey, s: string, ...args: Uint8Array[]) =>
    (await PublicKey.findProgramAddress([enc.encode(s), ...args], p))[0]
const tokenMinter = await pda(tm, 'token_minter'),
  local = await pda(tm, 'local_token', mint.toBytes()),
  custody = await pda(tm, 'custody', mint.toBytes()),
  pair = await pda(tm, 'token_pair', enc.encode('0'), asWord(CCTP_ETHEREUM_USDC)),
  sender = await pda(tm, 'sender_authority'),
  transmitter = await pda(mt, 'message_transmitter')
const terms = (burn: boolean): CctpIntent => ({
  sourceNetwork: burn ? 'solana' : 'ethereum',
  destinationNetwork: burn ? 'ethereum' : 'solana',
  sourceOwner: burn ? edOwner : ethOwner,
  destinationOwner: burn ? ethOwner : recipient.toBase58(),
  mintRecipient: burn ? ethOwner : cctpSolanaUsdcAta(recipient.toBase58()),
  amountUnits: '1000000',
  maxFeeUnits: '10',
  minimumReceiveUnits: '999990',
})
function message(burn: boolean, signed: boolean) {
  const data = Buffer.alloc(376),
    u = (n: number, i: number) => data.writeUInt32BE(n, i),
    word = (s: string | PublicKey, i: number) => data.set(typeof s === 'string' ? asWord(s) : s.toBytes(), i)
  u(1, 0)
  u(burn ? 5 : 0, 4)
  u(burn ? 0 : 5, 8)
  if (signed) data[43] = 83
  word(burn ? tm : CCTP_ETHEREUM_TOKEN_MESSENGER, 44)
  word(burn ? CCTP_ETHEREUM_TOKEN_MESSENGER : tm, 76)
  u(2000, 140)
  u(signed ? 2000 : 0, 144)
  u(1, 148)
  word(burn ? mint : CCTP_ETHEREUM_USDC, 152)
  word(burn ? ethOwner : new PublicKey(terms(false).mintRecipient), 184)
  u(1_000_000, 244)
  word(burn ? signer.publicKey : ethOwner, 248)
  u(10, 308)
  u(signed ? 7 : 0, 340)
  return hexlify(data)
}
const sourceTx = '0x' + '1'.repeat(64),
  msg = message(false, true),
  proof = {
    sourceTransaction: sourceTx,
    sourceMessage: message(false, false),
    message: msg,
    attestation: '0x' + attesters.map((key) => key.sign(keccak256(msg)).serialized.slice(2)).join(''),
    nonce: hexlify(getBytes(msg).slice(12, 44)),
    feeUnits: '7',
    receiveUnits: '999993',
  }
const base64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
function binary(n: number, prefix: number[] = []) {
  const b = Buffer.alloc(n)
  b.set(prefix)
  return b
}
const acct = (p: PublicKey, b: Uint8Array) => ({
  owner: p.toBase58(),
  executable: false,
  data: [base64(b), 'base64'],
})
function tokenAccount(owner: PublicKey, units = 2000000n) {
  const b = binary(165)
  b.set(mint.toBytes())
  b.set(owner.toBytes(), 32)
  b.writeBigUInt64LE(units, 64)
  b[108] = 1
  return acct(token, b)
}
const nativeProgram = { executable: true, owner: 'BPFLoaderUpgradeab1e11111111111111111111111' }
// Exact public Circle mainnet ALT snapshot. Test uses synthetic payers, attesters and balances.
const tableKeys = [
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
  'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  '11111111111111111111111111111111',
  'AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W',
  'E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux',
  'W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU',
  'CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1',
  '6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L',
  'DsAdX23SVpTPYhKP2ua1mx8gTPqLyzx7a43cyxYjS2up',
  '6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd',
  'H1AL6KrVjbL3brz8YUd8MFiZ1vGmfi41HEDJq4LXvLjT',
].map((address) => new PublicKey(address))
const sign = vi.fn(async ({ transaction }: { transaction: Uint8Array }) => {
  const tx = VersionedTransaction.deserialize(transaction)
  await tx.sign([signer])
  return [{ signedTransaction: tx.serialize() }]
})
const account = {
  address: edOwner,
  publicKey: signer.publicKey.toBytes(),
  chains: ['solana:mainnet'],
  features: ['solana:signTransaction'],
}
const wallet = {
  chain: 'solana',
  id: 'fixture',
  name: 'Fixture',
  address: edOwner,
  account,
  wallet: {
    accounts: [account],
    chains: ['solana:mainnet'],
    features: {
      'solana:signTransaction': { supportedTransactionVersions: ['legacy', 0], signTransaction: sign },
    },
  },
} as unknown as ConnectedExternalWallet
function fixture(sourceOwner = signer.publicKey) {
  const state = {
    blockHeight: 100,
    paused: false,
    wrongGenesis: false,
    used: false,
    ownerAccount: null as ReturnType<typeof acct> | null,
    frozen: false,
    sol: 1000000,
    failAfterSend: false,
    mutateCredit: false,
    mutateEvent: false,
    changedLookup: false,
    wrongAttester: false,
    omitBurnCpi: false,
    simulateError: false,
    creditReady: false,
  }
  const calls: string[] = [],
    sends: Uint8Array[] = [],
    simulations: boolean[] = []
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { method, params, id } = JSON.parse(String(init?.body))
    calls.push(method)
    let result: unknown
    switch (method) {
      case 'getGenesisHash':
        result = state.wrongGenesis ? 'devnet' : '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
        break
      case 'getMultipleAccounts': {
        const keys = params[0] as string[]
        let accounts: unknown[]
        if (keys.length === 8) {
          const cfg = binary(177, [162, 4, 242, 52, 147, 243, 221, 96])
          cfg.writeUInt32LE(1, 104)
          cfg.set(feeOwner.toBytes(), 109)
          const mtData = binary(225, [71, 40, 180, 142, 19, 203, 35, 252])
          mtData.writeUInt32LE(5, 137)
          mtData.writeUInt32LE(1, 141)
          mtData.writeUInt32LE(2, 145)
          mtData.writeUInt32LE(2, 149)
          attesters.forEach((key, i) =>
            mtData.set(
              asWord(state.wrongAttester && i === 0 ? ethOwner : computeAddress(key.publicKey)),
              153 + 32 * i,
            ),
          )
          const peer = binary(44, [105, 115, 174, 34, 95, 233, 138, 252])
          peer.set(asWord(CCTP_ETHEREUM_TOKEN_MESSENGER), 12)
          const lt = binary(128, [159, 131, 58, 170, 193, 84, 128, 182])
          lt.set(custody.toBytes(), 8)
          lt.set(mint.toBytes(), 40)
          lt.writeBigUInt64LE(10000000n, 72)
          const mi = binary(82)
          mi[44] = 6
          mi[45] = 1
          const min = binary(74, [122, 133, 84, 63, 57, 159, 171, 206])
          min[72] = Number(state.paused)
          accounts = [
            nativeProgram,
            nativeProgram,
            acct(tm, cfg),
            acct(mt, mtData),
            acct(tm, peer),
            acct(tm, lt),
            acct(token, mi),
            acct(tm, min),
          ]
        } else if (keys.length === 2) accounts = [tokenAccount(sourceOwner), null]
        else {
          const table = binary(56 + 32 * tableKeys.length)
          table.writeUInt32LE(1)
          table.writeBigUInt64LE(2n ** 64n - 1n, 4)
          tableKeys.forEach((k, i) => table.set(k.toBytes(), 56 + 32 * i))
          const lookup = acct(new PublicKey('AddressLookupTab1e1111111111111111111111111'), table)
          const nonce = acct(mt, Uint8Array.of(212, 222, 157, 252, 130, 71, 179, 238, 1))
          const pairData = binary(77, [17, 214, 45, 176, 229, 149, 197, 71])
          pairData.set(asWord(CCTP_ETHEREUM_USDC), 12)
          pairData.set(local.toBytes(), 44)
          const frozen = tokenAccount(recipient)
          const raw = Buffer.from(frozen.data[0], 'base64')
          raw[108] = 2
          frozen.data[0] = base64(raw)
          if (keys.length === 7) expect(keys[3]).toBe(pair.toBase58())
          accounts =
            keys.length === 1
              ? [keys[0] === CCTP_SOLANA_ALT ? lookup : state.used ? nonce : null]
              : [
                  state.frozen ? frozen : null,
                  tokenAccount(feeOwner),
                  state.used ? nonce : null,
                  acct(tm, pairData),
                  lookup,
                  tokenAccount(tokenMinter),
                  state.ownerAccount,
                ]
        }
        result = { context: { slot: 12 }, value: accounts }
        break
      }
      case 'getLatestBlockhash':
        result = { value: { blockhash: recipient.toBase58(), lastValidBlockHeight: 150 } }
        break
      case 'getBlockHeight':
        result = state.blockHeight
        break
      case 'getFeeForMessage':
        result = { value: 5000 }
        break
      case 'getMinimumBalanceForRentExemption':
        result = params[0] * 10
        break
      case 'getBalance':
        result = { value: state.sol }
        break
      case 'simulateTransaction':
        simulations.push(params[1].sigVerify)
        result = { value: { err: state.simulateError ? 'fixture failure' : null } }
        break
      case 'sendTransaction': {
        const raw = Buffer.from(params[0], 'base64')
        sends.push(raw)
        if (state.failAfterSend) throw new Error('lost response')
        result = bs58.encode(VersionedTransaction.deserialize(raw).signatures[0])
        break
      }
      case 'getTransaction': {
        if (!state.creditReady || !sends.length) {
          result = null
          break
        }
        const wire = sends[0],
          tx = VersionedTransaction.deserialize(wire),
          burn = tx.version === 'legacy'
        let writable: string[] = [],
          readonly: string[] = []
        if (tx.message.version === 0) {
          const l = tx.message.addressTableLookups[0]
          writable = l.writableIndexes.map((i) => tableKeys[i].toBase58())
          readonly = l.readonlyIndexes.map((i) => tableKeys[i].toBase58())
          if (state.changedLookup) writable[0] = edOwner
        }
        const keys = [...tx.message.staticAccountKeys.map((k) => k.toBase58()), ...writable, ...readonly],
          index = (p: PublicKey | string) => keys.indexOf(p.toString()),
          balance = (owner: PublicKey, units: number) => ({
            accountIndex: index(cctpSolanaUsdcAta(owner.toBase58())),
            mint: mint.toBase58(),
            programId: token.toBase58(),
            owner: owner.toBase58(),
            uiTokenAmount: { decimals: 6, amount: String(units) },
          })
        const b = Buffer.alloc(312)
        b.set([57, 40, 34, 178, 189, 10, 65, 26])
        b.set(asWord(CCTP_ETHEREUM_TOKEN_MESSENGER), 12)
        b.writeUInt32LE(2000, 76)
        b.writeUInt32LE(228, 80)
        b.set(getBytes(message(true, false)).slice(148), 84)
        const m = binary(96, [228, 69, 165, 46, 81, 203, 154, 29, 75, 67, 229, 70, 162, 126, 0, 71])
        m.set(new PublicKey(terms(false).mintRecipient).toBytes(), 16)
        m.writeBigUInt64LE(state.mutateEvent ? 33n : 999993n, 48)
        m.set(mint.toBytes(), 56)
        m.writeBigUInt64LE(7n, 88)
        const inner = burn
          ? {
              programIdIndex: index(mt),
              accounts: [0, index(sender), index(transmitter), 1, index(tm), index(system)],
              data: bs58.encode(b),
            }
          : { programIdIndex: index(tm), data: bs58.encode(m) }
        result = {
          slot: 123,
          transaction: [base64(wire), 'base64'],
          meta: {
            err: null,
            loadedAddresses: { writable, readonly },
            preTokenBalances: burn ? [balance(signer.publicKey, 2000000)] : [],
            postTokenBalances: burn
              ? [balance(signer.publicKey, 1000000)]
              : [balance(recipient, state.mutateCredit ? 2 : 999993)],
            innerInstructions: [
              { index: burn ? 0 : 1, instructions: burn && state.omitBurnCpi ? [] : [inner] },
            ],
          },
        }
        break
      }
      default:
        throw Error('Unexpected offline RPC ' + method)
    }
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  vi.stubGlobal('fetch', fetcher)
  return { state, calls, sends, simulations }
}
beforeEach(() => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: { publicRpc: { ethereumRpc: 'https://fixture.invalid' } },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setInterval: vi.fn(),
  })
  vi.mocked(readCctpEthereumBurn).mockResolvedValue({
    sourceTransaction: sourceTx,
    sourceMessage: proof.sourceMessage,
    blockNumber: '0x123',
  })
  sign.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

it('signs legacy burn, persists original before lost response and recovers bytes from the finalized CPI after event reclamation', async () => {
  const f = fixture(),
    intent = terms(true),
    review = await prepareCctpSolanaBurn(intent, edOwner)
  expect(review).toMatchObject({ rentLamports: '4280', feeLamports: '5000' })
  expect(sign).not.toHaveBeenCalled()
  let pending: CctpSolanaPending | undefined
  f.state.failAfterSend = true
  const options = {
    intent,
    address: edOwner,
    external: wallet,
    assertCurrent: () => {},
    onReference: (p: CctpSolanaPending) => {
      expect(f.sends).toHaveLength(0)
      pending = p
    },
  }
  await expect(submitCctpSolana(review, options)).rejects.toThrow('lost response')
  expect(pending?.signature).toBeTruthy()
  expect(f.simulations).toEqual([false, false, true])
  expect(f.sends).toHaveLength(1)
  await expect(submitCctpSolana(review, options)).rejects.toThrow('Refresh')
  expect((await readCctpSolanaStatus(pending!)).state).toBe('pending')
  f.state.creditReady = true
  expect(await readCctpSolanaBurn(intent, pending!.signature)).toEqual({
    slot: 123,
    sourceMessage: message(true, false),
    sourceTransaction: pending!.signature,
  })
  f.state.omitBurnCpi = true
  await expect(readCctpSolanaStatus(pending!)).rejects.toThrow('send instruction')
  expect(f.sends).toHaveLength(1)
})
it('preflights the destination before burn, prepares a bounded v0 receive creating its ATA, verifies separate relayer and original credit', async () => {
  const f = fixture(),
    intent = terms(false),
    ready = await readCctpSolanaDestinationReadiness(intent, edOwner)
  expect(ready).toEqual({ feeLamports: '5000', rentLamports: '1740' })
  expect(sign).not.toHaveBeenCalled()
  expect(f.simulations).toEqual([])
  const review = await prepareCctpSolanaReceive(intent, edOwner, proof, proof.sourceMessage)
  const p = await submitCctpSolana(review, {
    intent,
    address: edOwner,
    external: wallet,
    assertCurrent: () => {},
    onReference: () => {
      expect(f.sends).toHaveLength(0)
    },
  })
  expect(f.sends[0].length).toBeLessThanOrEqual(1232)
  expect(VersionedTransaction.deserialize(f.sends[0]).version).toBe(0)
  f.state.creditReady = true
  f.state.used = true
  expect(await verifyCctpSolanaDestination(intent, proof, proof.sourceMessage, p.signature)).toMatchObject({
    signature: p.signature,
    payer: edOwner,
  })
  expect(p.payer).not.toBe(intent.destinationOwner)
  for (const [key, error] of [
    ['mutateCredit', 'credit differs'],
    ['mutateEvent', 'mint event'],
    ['changedLookup', 'lookup addresses'],
  ] as const) {
    f.state[key] = true
    await expect(readCctpSolanaStatus(p)).rejects.toThrow(error)
    f.state[key] = false
  }
  f.state.used = false
  await expect(readCctpSolanaStatus(p)).rejects.toThrow()
  expect(f.sends).toHaveLength(1)
})
it('rejects unsafe destinations, paused deployment, frozen ATA, unfunded payer and wrong chain during pre-burn readiness', async () => {
  const f = fixture(),
    i = terms(false)
  const ataOwner = i.mintRecipient
  expect(() => cctpSolanaUsdcAta(ataOwner)).toThrow(/wallet/i)
  await expect(
    readCctpSolanaDestinationReadiness({ ...i, destinationOwner: ataOwner }, edOwner),
  ).rejects.toThrow(/wallet/i)
  f.state.ownerAccount = tokenAccount(recipient)
  await expect(readCctpSolanaDestinationReadiness(i, edOwner)).rejects.toThrow()
  f.state.ownerAccount = null
  f.state.frozen = true
  await expect(readCctpSolanaDestinationReadiness(i, edOwner)).rejects.toThrow('token owner or state')
  f.state.frozen = false
  f.state.paused = true
  await expect(readCctpSolanaDestinationReadiness(i, edOwner)).rejects.toThrow('paused')
  f.state.paused = false
  f.state.sol = 5
  await expect(readCctpSolanaDestinationReadiness(i, edOwner)).rejects.toThrow('Insufficient SOL')
  f.state.wrongGenesis = true
  await expect(readCctpSolanaDestinationReadiness(i, edOwner)).rejects.toThrow('mainnet')
  expect(f.sends).toHaveLength(0)
})
it('requires the original Ethereum burn and current Circle attester, refuses already-used nonce, simulation failure and failed persistence', async () => {
  const f = fixture(),
    i = terms(false)
  await expect(prepareCctpSolanaReceive(i, edOwner, proof, proof.message)).rejects.toThrow('source evidence')
  f.state.wrongAttester = true
  await expect(prepareCctpSolanaReceive(i, edOwner, proof, proof.sourceMessage)).rejects.toThrow('attestation')
  f.state.wrongAttester = false
  f.state.used = true
  await expect(prepareCctpSolanaReceive(i, edOwner, proof, proof.sourceMessage)).rejects.toThrow('nonce')
  f.state.used = false
  f.state.simulateError = true
  await expect(prepareCctpSolanaBurn(terms(true), edOwner)).rejects.toThrow('simulation')
  f.state.simulateError = false
  const intent = terms(true),
    review = await prepareCctpSolanaBurn(intent, edOwner)
  await expect(
    submitCctpSolana(review, {
      intent,
      address: edOwner,
      external: wallet,
      assertCurrent: () => {},
      onReference: () => {
        throw Error('storage unavailable')
      },
    }),
  ).rejects.toThrow('storage unavailable')
  expect(f.sends).toHaveLength(0)
})

it('signs both wire versions through the encrypted local vault and keeps an expired unobserved reference unresolved', async () => {
  const { createRecoveryPhrase } = await import('./mnemonic')
  const { mnemonicToSeed } = await import('@scure/bip39')
  const { derivePath } = await import('ed25519-hd-key')
  const phrase = createRecoveryPhrase(),
    passphrase = 'ephemeral local test password',
    seed = await mnemonicToSeed(phrase),
    evmAddress = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address
  const derived = derivePath("m/44'/501'/0'/0'", Buffer.from(seed).toString('hex')).key
  const payer = (await Keypair.fromSeed(derived)).publicKey
  seed.fill(0)
  derived.fill(0)
  const salt = crypto.getRandomValues(new Uint8Array(16)),
    iv = crypto.getRandomValues(new Uint8Array(12))
  const material = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, hash: 'SHA-256', iterations: 310000 },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(JSON.stringify({ phrase })),
  )
  const local = {
    id: 'fixture',
    createdAt: 1,
    evmAddress,
    solanaAddress: payer.toBase58(),
    salt: base64(salt),
    iv: base64(iv),
    ciphertext: base64(new Uint8Array(encrypted)),
    format: 1 as const,
  }
  const f = fixture(payer),
    address = local.solanaAddress
  const burnIntent = { ...terms(true), sourceOwner: address },
    burn = await prepareCctpSolanaBurn(burnIntent, address)
  const pending = await submitCctpSolana(burn, {
    intent: burnIntent,
    local,
    passphrase,
    address,
    assertCurrent: () => {},
    onReference: () => {
      expect(f.sends.length).toBe(0)
    },
  })
  expect(pending.lifetime?.messageHash).toMatch(/^0x[0-9a-f]{64}$/)
  expect(f.sends).toHaveLength(1)
  f.state.blockHeight = 151
  await expect(readCctpSolanaStatus(pending)).rejects.toThrow('archival reconciliation')
  expect(f.sends).toHaveLength(1)
  f.state.blockHeight = 100
  const intent = terms(false),
    receive = await prepareCctpSolanaReceive(intent, address, proof, proof.sourceMessage)
  await submitCctpSolana(receive, {
    intent,
    local,
    passphrase,
    address,
    assertCurrent: () => {},
    onReference: () => {
      expect(f.sends.length).toBe(1)
    },
  })
  expect(f.sends.map((wire) => VersionedTransaction.deserialize(wire).version)).toEqual(['legacy', 0])
  expect(sign).not.toHaveBeenCalled()
}, 90000)
