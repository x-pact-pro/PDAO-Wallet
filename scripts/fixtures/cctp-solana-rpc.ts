// Local replay of the Solana account layouts, signed transaction bytes and finalized CPI events.
import { PublicKey, VersionedTransaction } from '@solana/web3.js'
import { getBytes, hexlify, zeroPadValue, HDNodeWallet } from 'ethers'
import bs58 from 'bs58'
import { mnemonicToSeed } from '@scure/bip39'
import { derivePath } from 'ed25519-hd-key'
import { getPublicKeyAsync } from '@noble/ed25519'
import { CCTP_SOLANA_TOKEN_MESSENGER, CCTP_SOLANA_USDC, CCTP_ETHEREUM_TOKEN_MESSENGER, CCTP_ETHEREUM_USDC } from '../../src/lib/cctpEthereum'
import { CCTP_SOLANA_ALT, CCTP_SOLANA_TRANSMITTER, cctpSolanaUsdcAta } from '../../src/lib/cctpSolana'
import { fixtureAttesters } from '../../src/lib/__fixtures__/cctpEthereumFixture'
import type { CctpIntent } from '../../src/lib/cctpStatus'
const phrase = Array(11).fill('abandon').concat('about').join(' ')
const seed = await mnemonicToSeed(phrase)
const signer = { publicKey: new PublicKey(await getPublicKeyAsync(derivePath("m/44'/501'/0'/0'", Buffer.from(seed).toString('hex')).key)) }
const edOwner = signer.publicKey.toBase58(), ethOwner = HDNodeWallet.fromPhrase(phrase).address
const recipient = signer.publicKey, feeOwner = new PublicKey('So11111111111111111111111111111111111111112')
const mint = new PublicKey(CCTP_SOLANA_USDC),
  tm = new PublicKey(CCTP_SOLANA_TOKEN_MESSENGER),
  mt = new PublicKey(CCTP_SOLANA_TRANSMITTER)
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  system = new PublicKey('11111111111111111111111111111111')
const asWord = (v: string) => getBytes(zeroPadValue(v, 32)),
  enc = new TextEncoder(),
  pda = async (p: PublicKey, s: string, ...args: Uint8Array[]) =>
    (await PublicKey.findProgramAddress([enc.encode(s), ...args], p))[0]
const tokenMinter = await pda(tm, 'token_minter'),
  local = await pda(tm, 'local_token', mint.toBytes()),
  custody = await pda(tm, 'custody', mint.toBytes()),
  remote = await pda(tm, 'remote_token_messenger', enc.encode('0')),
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
const tableKeys = [
  tokenMinter,
  local,
  custody,
  remote,
  pair,
  tm,
  mt,
  token,
  system,
  transmitter,
  await pda(tm, 'token_messenger'),
  await pda(tm, '__event_authority'),
  await pda(mt, '__event_authority'),
  await pda(mt, 'message_transmitter_authority', tm.toBytes()),
  new PublicKey(cctpSolanaUsdcAta(feeOwner.toBase58())),
]
function fixture() {
  const state = {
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
  const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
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
          const mtData = binary(153 + 32 * fixtureAttesters.length + 8, [71, 40, 180, 142, 19, 203, 35, 252])
          mtData.writeUInt32LE(5, 137)
          mtData.writeUInt32LE(1, 141)
          mtData.writeUInt32LE(2, 145)
          mtData.writeUInt32LE(2, 149)
          fixtureAttesters.forEach((a, i) => mtData.set(asWord(a.address), 153 + i * 32))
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
        } else if (keys.length === 2) accounts = [tokenAccount(signer.publicKey), null]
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
        result = 100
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
        const original = sends.find(w => bs58.encode(VersionedTransaction.deserialize(w).signatures[0]) === params[0])
        if (!original) { result = null; break }
        const wire = original,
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
  return { state, calls, sends, simulations, fetcher }
}

export { fixture as makeSolanaFixture, message as fixtureMessage, terms as fixtureTerms, edOwner, ethOwner }
