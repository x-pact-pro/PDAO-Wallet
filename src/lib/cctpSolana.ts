import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { blockhash } from '@solana/kit'
import { verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { concat, getBytes, hexlify, sha256, zeroPadValue } from 'ethers'
import {
  CCTP_ETHEREUM_TOKEN_MESSENGER,
  CCTP_ETHEREUM_USDC,
  CCTP_SOLANA_TOKEN_MESSENGER,
  CCTP_SOLANA_USDC,
  readCctpEthereumBurn,
  verifyCctpAttestation,
} from './cctpEthereum'
import {
  assertCctpIntent,
  checkOriginal,
  cctpSolanaMintRecipient,
  validateCctpAttestation,
  type CctpAttestation,
  type CctpIntent,
} from './cctpStatus'
import { createNativeRpc, bytesToNativeBase64, checkNativeWallet, type NativeRpc } from './nativeSend'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './externalWallets'
import { signPreparedSolanaTransaction, type WalletRecord } from './walletVault'
import { solanaMainnetRpcUrl } from './solanaMainnet'

// Circle's published Solana mainnet verified build b37d577fc1dc317ce9bc0316c5063afe38744ce3.
// ALT is Circle's CCTP_ALT_ADDRESS_MAINNET in @circle-fin/adapter-solana 1.8.3.
export const CCTP_SOLANA_TRANSMITTER = 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC'
export const CCTP_SOLANA_ALT = 'qj4EYgsGpnRdt9rvQW3wWZR8JVaKPg9rG9EB8DNgfz8'
const tm = new PublicKey(CCTP_SOLANA_TOKEN_MESSENGER),
  mt = new PublicKey(CCTP_SOLANA_TRANSMITTER),
  mint = new PublicKey(CCTP_SOLANA_USDC)
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const altProgram = new PublicKey('AddressLookupTab1e1111111111111111111111111'),
  loader = 'BPFLoaderUpgradeab1e11111111111111111111111'
const system = SystemProgram.programId,
  text = new TextEncoder()
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const disc = {
  burn: [215, 60, 61, 46, 114, 55, 128, 176],
  receive: [38, 144, 127, 225, 31, 225, 238, 25],
  remote: [105, 115, 174, 34, 95, 233, 138, 252],
  local: [159, 131, 58, 170, 193, 84, 128, 182],
  pair: [17, 214, 45, 176, 229, 149, 197, 71],
  messenger: [162, 4, 242, 52, 147, 243, 221, 96],
  transmitter: [71, 40, 180, 142, 19, 203, 35, 252],
  sent: [131, 100, 133, 56, 166, 225, 151, 60],
  mintEvent: [75, 67, 229, 70, 162, 126, 0, 71],
  eventCpi: [228, 69, 165, 46, 81, 203, 154, 29],
}
function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function record(x: unknown): Record<string, unknown> {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {}
}
function bytes(...parts: (Uint8Array | number[])[]) {
  return Uint8Array.from(parts.flatMap((p) => Array.from(p)))
}
function little(n: bigint, size: number) {
  return Uint8Array.from({ length: size }, (_, i) => Number((n >> BigInt(8 * i)) & 255n))
}
function integer(d: Uint8Array, start: number, size: number) {
  requireValue(start + size <= d.length, 'Incomplete Circle account data.')
  return d.slice(start, start + size).reduceRight((n, b) => (n << 8n) + BigInt(b), 0n)
}
function readKey(d: Uint8Array, i: number) {
  return new PublicKey(d.slice(i, i + 32))
}
function evmKey(address: string) {
  return new PublicKey(getBytes(zeroPadValue(address, 32)))
}
function pda(program: PublicKey, name: string, ...rest: Uint8Array[]) {
  for (let bump = 255; bump >= 0; bump--) {
    const candidate = getBytes(
      sha256(
        concat([
          text.encode(name),
          ...rest,
          Uint8Array.of(bump),
          program.toBytes(),
          text.encode('ProgramDerivedAddress'),
        ]),
      ),
    )
    if (!PublicKey.isOnCurve(candidate)) return new PublicKey(candidate)
  }
  throw new Error('Could not derive the Circle program account.')
}
function ata(owner: PublicKey) {
  return new PublicKey(cctpSolanaMintRecipient(owner.toBase58()))
}
export const cctpSolanaUsdcAta = cctpSolanaMintRecipient
function meta(pubkey: PublicKey, isWritable = false, isSigner = false) {
  return { pubkey, isWritable, isSigner }
}
function ix(programId: PublicKey, keys: ReturnType<typeof meta>[], data: Uint8Array) {
  return new TransactionInstruction({ programId, keys, data })
}
const tmState = pda(tm, 'token_messenger'),
  mtState = pda(mt, 'message_transmitter'),
  local = pda(tm, 'local_token', mint.toBytes()),
  remote = pda(tm, 'remote_token_messenger', text.encode('0'))
const minter = pda(tm, 'token_minter'),
  custody = pda(tm, 'custody', mint.toBytes()),
  pair = pda(tm, 'token_pair', text.encode('0'), evmKey(CCTP_ETHEREUM_USDC).toBytes())
const tmEvents = pda(tm, '__event_authority'),
  mtEvents = pda(mt, '__event_authority'),
  altKey = new PublicKey(CCTP_SOLANA_ALT)
const authority = pda(mt, 'message_transmitter_authority', tm.toBytes())
function burnIx(intent: CctpIntent, payer: PublicKey, event: PublicKey) {
  return ix(
    tm,
    [
      meta(payer, false, true),
      meta(payer, true, true),
      meta(pda(tm, 'sender_authority')),
      meta(ata(payer), true),
      meta(pda(tm, 'denylist_account', payer.toBytes())),
      meta(mtState, true),
      meta(tmState),
      meta(remote),
      meta(minter),
      meta(local, true),
      meta(mint, true),
      meta(event, true, true),
      meta(mt),
      meta(tm),
      meta(token),
      meta(system),
      meta(tmEvents),
      meta(tm),
    ],
    bytes(
      disc.burn,
      little(BigInt(intent.amountUnits), 8),
      little(0n, 4),
      evmKey(intent.destinationOwner).toBytes(),
      new Uint8Array(32),
      little(BigInt(intent.maxFeeUnits), 8),
      little(2000n, 4),
    ),
  )
}
function receiveIx(
  intent: CctpIntent,
  payer: PublicKey,
  a: Pick<CctpAttestation, 'message' | 'attestation' | 'nonce'>,
  feeAta: PublicKey,
) {
  const message = getBytes(a.message),
    signature = getBytes(a.attestation),
    used = pda(mt, 'used_nonce', getBytes(a.nonce))
  return ix(
    mt,
    [
      meta(payer, true, true),
      meta(payer, false, true),
      meta(authority),
      meta(mtState),
      meta(used, true),
      meta(tm),
      meta(system),
      meta(mtEvents),
      meta(mt),
      meta(tmState),
      meta(remote),
      meta(minter, true),
      meta(local, true),
      meta(pair),
      meta(feeAta, true),
      meta(ata(new PublicKey(intent.destinationOwner)), true),
      meta(custody, true),
      meta(token),
      meta(tmEvents),
      meta(tm),
    ],
    bytes(
      disc.receive,
      little(BigInt(message.length), 4),
      message,
      little(BigInt(signature.length), 4),
      signature,
    ),
  )
}
function createAtaIx(owner: PublicKey, payer: PublicKey) {
  return ix(
    associated,
    [meta(payer, true, true), meta(ata(owner), true), meta(owner), meta(mint), meta(system), meta(token)],
    Uint8Array.of(1),
  )
}
function from64(s: unknown) {
  requireValue(typeof s === 'string', 'Missing base64 account.')
  const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
  requireValue(bytesToNativeBase64(b) === s, 'Invalid base64 account.')
  return b
}
async function rpc(method: string, params: unknown[], signal?: AbortSignal, rpcClient?: NativeRpc) {
  if (rpcClient) {
    signal?.throwIfAborted()
    return rpcClient.read('solana', method, params, value => value, false, false, undefined, signal)
  }
  const timeout = AbortSignal.timeout(14_000),
    requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(solanaMainnetRpcUrl, {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: requestSignal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  requireValue(response.ok, 'Solana RPC unavailable.')
  const body = record(await response.json())
  requireValue(
    body.id === 1 && body.jsonrpc === '2.0' && !body.error && Object.hasOwn(body, 'result'),
    'Solana RPC rejected the bridge request.',
  )
  return body.result
}
async function mainnet(signal?: AbortSignal, rpcClient?: NativeRpc) {
  requireValue((await rpc('getGenesisHash', [], signal, rpcClient)) === GENESIS, 'Bridge requires Solana mainnet.')
}
async function accounts(keys: PublicKey[], signal?: AbortSignal, rpcClient?: NativeRpc) {
  const result = record(
    await rpc(
      'getMultipleAccounts',
      [keys.map((k) => k.toBase58()), { commitment: 'finalized', encoding: 'base64' }],
      signal,
      rpcClient,
    ),
  )
  requireValue(
    Array.isArray(result.value) && result.value.length === keys.length,
    'Incomplete finalized account read.',
  )
  return result.value.map((v) => (v === null ? null : record(v)))
}
function data(account: Record<string, unknown> | null, owner: PublicKey, prefix: number[] = []) {
  requireValue(
    account?.owner === owner.toBase58() &&
      account.executable === false &&
      Array.isArray(account.data) &&
      account.data[1] === 'base64',
    'Unexpected program or token account owner.',
  )
  const d = from64(account.data[0])
  requireValue(
    prefix.every((v, i) => d[i] === v),
    'Invalid Circle account discriminator.',
  )
  return d
}
function tokenAmount(account: Record<string, unknown> | null, owner: PublicKey) {
  const d = data(account, token)
  requireValue(
    d.length === 165 && readKey(d, 0).equals(mint) && readKey(d, 32).equals(owner) && d[108] === 1,
    'Unexpected native USDC mint, token owner or state.',
  )
  return integer(d, 64, 8)
}
function lamports(value: unknown) {
  requireValue(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    'Invalid SOL fee or balance.',
  )
  return BigInt(value)
}
async function rent(size: number, signal?: AbortSignal, rpcClient?: NativeRpc) {
  return lamports(await rpc('getMinimumBalanceForRentExemption', [size, { commitment: 'finalized' }], signal, rpcClient))
}
async function simulate(wire: Uint8Array, verify: boolean, signal?: AbortSignal, rpcClient?: NativeRpc) {
  const result = record(
    record(
      await rpc(
        'simulateTransaction',
        [
          bytesToNativeBase64(wire),
          { encoding: 'base64', sigVerify: verify, commitment: 'confirmed', replaceRecentBlockhash: false },
        ],
        signal,
        rpcClient,
      ),
    ).value,
  )
  requireValue(result.err === null, 'Solana rejected the bridge simulation. Refresh the review.')
}
function assertPayer(owner: string) {
  const k = new PublicKey(owner)
  requireValue(k.toBase58() === owner && PublicKey.isOnCurve(k.toBytes()), 'Select a signing Solana account.')
  return k
}
export type CctpSolanaPending = Readonly<{
  phase: 'burn' | 'receive'
  intent: CctpIntent
  payer: string
  signature: string
  lifetime?: Readonly<{ blockhash: string; lastValidBlockHeight: number; messageHash: string }>
  attestation?: CctpAttestation
  sourceMessage?: string
}>
export type CctpSolanaReview = Readonly<
  Omit<CctpSolanaPending, 'signature'> & { feeLamports: string; rentLamports: string; expiresAt: number }
>
type Prepared = {
  wire: Uint8Array
  lastHeight: number
  keys: string[]
  version: 'legacy' | 'v0'
  rentSizes: number[]
}
const sessions = new WeakMap<CctpSolanaReview, Prepared>()
function ethereumRpc(signal?: AbortSignal) {
  return createNativeRpc(
    { solana: [], evm: [window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://ethereum-rpc.publicnode.com'] },
    (url, init) =>
      fetch(url, {
        ...init,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(14000)]) : AbortSignal.timeout(14000),
      }),
  )
}
async function deployment(signal?: AbortSignal, rpcClient?: NativeRpc) {
  const [
    messengerProgram,
    transmitterProgram,
    messenger,
    transmitter,
    peer,
    localToken,
    mintAccount,
    minterAccount,
  ] = await accounts([tm, mt, tmState, mtState, remote, local, mint, minter], signal, rpcClient)
  requireValue(
    [messengerProgram, transmitterProgram].every((p) => p?.executable === true && p.owner === loader),
    'Circle programs unavailable.',
  )
  const mintData = data(mintAccount, token),
    localData = data(localToken, tm, disc.local),
    peerData = data(peer, tm, disc.remote),
    tmData = data(messenger, tm, disc.messenger),
    mtData = data(transmitter, mt, disc.transmitter)
  requireValue(
    mintData.length === 82 &&
      mintData[44] === 6 &&
      mintData[45] === 1 &&
      readKey(localData, 8).equals(custody) &&
      readKey(localData, 40).equals(mint),
    'Circle native USDC configuration changed.',
  )
  requireValue(
    integer(peerData, 8, 4) === 0n &&
      readKey(peerData, 12).equals(evmKey(CCTP_ETHEREUM_TOKEN_MESSENGER)) &&
      integer(tmData, 104, 4) === 1n &&
      mtData[136] === 0 &&
      integer(mtData, 137, 4) === 5n &&
      integer(mtData, 141, 4) === 1n,
    'Circle peer, network or transmitter configuration changed.',
  )
  requireValue(
    data(minterAccount, tm, [122, 133, 84, 63, 57, 159, 171, 206])[72] === 0,
    'Circle token minter is paused.',
  )
  return { tmData, mtData, localData }
}
function attesterTrust(mtData: Uint8Array) {
  const count = Number(integer(mtData, 149, 4))
  requireValue(
    count >= 1 && count <= 64 && mtData.length >= 153 + count * 32 + 8,
    'Invalid Circle attester state.',
  )
  const attesters = Array.from({ length: count }, (_, i) => {
    const key = mtData.slice(153 + 32 * i, 185 + 32 * i)
    requireValue(
      key.slice(0, 12).every((v) => v === 0),
      'Invalid Ethereum attester key.',
    )
    return hexlify(key.slice(12))
  })
  const threshold = Number(integer(mtData, 145, 4))
  requireValue(
    threshold >= 1 && threshold <= count && threshold <= 16 && new Set(attesters).size === count,
    'Unsupported Circle attester configuration.',
  )
  return { threshold, attesters }
}
async function receiveAccounts(
  intent: CctpIntent,
  payer: PublicKey,
  a: Pick<CctpAttestation, 'message' | 'attestation' | 'nonce'>,
  tmData: Uint8Array,
  signal?: AbortSignal,
  rpcClient?: NativeRpc,
) {
  const instructions: TransactionInstruction[] = [],
    rentSizes: number[] = []
  const receiver = new PublicKey(intent.destinationOwner),
    feeOwner = readKey(tmData, 109),
    feeAta = ata(feeOwner)
  const [receiverAccount, feeAccount, used, pairAccount, lookup, custodyAccount, ownerAccount] = await accounts(
    [ata(receiver), feeAta, pda(mt, 'used_nonce', getBytes(a.nonce)), pair, altKey, custody, receiver],
    signal,
    rpcClient,
  )
  requireValue(
    PublicKey.isOnCurve(receiver.toBytes()) && (!ownerAccount || data(ownerAccount, system).length === 0),
    'Choose a Solana wallet owner, not a token or program account.',
  )
  requireValue(!used, 'The Circle nonce already exists. Reconcile the original receive.')
  rentSizes.push(9)
  const pairData = data(pairAccount, tm, disc.pair)
  requireValue(
    integer(pairData, 8, 4) === 0n &&
      readKey(pairData, 12).equals(evmKey(CCTP_ETHEREUM_USDC)) &&
      readKey(pairData, 44).equals(local),
    'Unexpected Circle token pair.',
  )
  tokenAmount(feeAccount, feeOwner)
  requireValue(
    tokenAmount(custodyAccount, minter) >= BigInt(intent.amountUnits),
    'Insufficient Circle USDC custody.',
  )
  if (receiverAccount) tokenAmount(receiverAccount, receiver)
  else {
    instructions.push(createAtaIx(receiver, payer))
    rentSizes.push(165)
  }
  instructions.push(receiveIx(intent, payer, a, feeAta))
  const table = new AddressLookupTableAccount({
    key: altKey,
    state: AddressLookupTableAccount.deserialize(data(lookup, altProgram)),
  })
  requireValue(table.isActive(), 'Circle address lookup table is inactive.')
  return { instructions, rentSizes, table }
}
async function preparePacket(
  payer: PublicKey,
  instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[],
  rentSizes: number[],
  event?: Keypair,
  signal?: AbortSignal,
  rpcClient?: NativeRpc,
) {
  const payerAddress = payer.toBase58()
  const block = record(record(await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }], signal, rpcClient)).value)
  requireValue(
    typeof block.blockhash === 'string' && Number.isSafeInteger(block.lastValidBlockHeight),
    'Missing Solana blockhash.',
  )
  const builder = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash(block.blockhash),
    instructions,
  })
  const message = tables.length ? builder.compileToV0Message(tables) : builder.compileToLegacyMessage()
  const tx = new VersionedTransaction(message)
  if (event) await tx.sign([event])
  const wire = tx.serialize()
  requireValue(
    wire.length <= 1232,
    'Circle receive exceeds the Solana packet size with the current lookup table.',
  )
  const feeLamports = lamports(
    record(
      await rpc(
        'getFeeForMessage',
        [bytesToNativeBase64(message.serialize()), { commitment: 'confirmed' }],
        signal,
        rpcClient,
      ),
    ).value,
  )
  const rents = await Promise.all(rentSizes.map((size) => rent(size, signal, rpcClient)))
  const rentLamports = rents.reduce((sum, n) => sum + n, 0n)
  requireValue(
    lamports(record(await rpc('getBalance', [payerAddress, { commitment: 'confirmed' }], signal, rpcClient)).value) >=
      feeLamports + rentLamports,
    'Insufficient SOL for network fees and rent.',
  )
  return { wire, feeLamports, rentLamports, lastHeight: Number(block.lastValidBlockHeight) }
}
export async function readCctpSolanaDestinationReadiness(
  intent: CctpIntent,
  payerAddress: string,
  signal?: AbortSignal,
  rpcClient?: NativeRpc,
) {
  assertCctpIntent(intent)
  requireValue(intent.destinationNetwork === 'solana', 'Expected a Solana destination.')
  const payer = assertPayer(payerAddress)
  await mainnet(signal, rpcClient)
  const { tmData, mtData } = await deployment(signal, rpcClient)
  const { threshold } = attesterTrust(mtData)
  // Before burning, estimate the exact packet length for this route and the current signature threshold.
  // These size-only bytes never reach simulation, signing or submission.
  const sizing = {
    message: '0x' + '00'.repeat(376),
    attestation: '0x' + '00'.repeat(65 * threshold),
    nonce: '0x' + '00'.repeat(32),
  }
  const { instructions, rentSizes, table } = await receiveAccounts(intent, payer, sizing, tmData, signal, rpcClient)
  const { feeLamports, rentLamports } = await preparePacket(
    payer,
    instructions,
    [table],
    rentSizes,
    undefined,
    signal,
    rpcClient,
  )
  return { feeLamports: String(feeLamports), rentLamports: String(rentLamports) }
}
async function prepare(
  intent: CctpIntent,
  payerAddress: string,
  a?: CctpAttestation,
  original?: string,
  signal?: AbortSignal,
  ethereumReadRpc?: NativeRpc,
  solanaRpcClient?: NativeRpc,
) {
  assertCctpIntent(intent)
  const payer = assertPayer(payerAddress),
    phase = a ? 'receive' : 'burn'
  requireValue(
    a
      ? intent.destinationNetwork === 'solana'
      : intent.sourceNetwork === 'solana' && intent.sourceOwner === payerAddress,
    'Selected bridge signer or direction changed.',
  )
  await mainnet(signal, solanaRpcClient)
  if (a) {
    requireValue(original, 'Missing finalized source message.')
    const finalized = await readCctpEthereumBurn(intent, a.sourceTransaction, ethereumReadRpc ?? ethereumRpc(signal))
    requireValue(
      finalized.sourceMessage.toLowerCase() === original.toLowerCase(),
      'Ethereum source evidence changed.',
    )
    validateCctpAttestation(intent, original, a)
  }
  const { localData, tmData, mtData } = await deployment(signal, solanaRpcClient)
  const instructions: TransactionInstruction[] = [],
    rentSizes: number[] = [],
    tables: AddressLookupTableAccount[] = []
  let event: Keypair | undefined
  if (!a) {
    const [burnAccount, denied] = await accounts(
      [ata(payer), pda(tm, 'denylist_account', payer.toBytes())],
      signal,
      solanaRpcClient,
    )
    requireValue(
      !denied &&
        tokenAmount(burnAccount, payer) >= BigInt(intent.amountUnits) &&
        integer(localData, 72, 8) >= BigInt(intent.amountUnits),
      'USDC balance, burn limit or source eligibility prevents this burn.',
    )
    event = await Keypair.generate()
    instructions.push(burnIx(intent, payer, event.publicKey))
    rentSizes.push(428)
  } else {
    const trust = attesterTrust(mtData)
    verifyCctpAttestation(a.message, a.attestation, trust)
    const destination = await receiveAccounts(intent, payer, a, tmData, signal, solanaRpcClient)
    instructions.push(...destination.instructions)
    rentSizes.push(...destination.rentSizes)
    tables.push(destination.table)
  }
  const { wire, feeLamports, rentLamports, lastHeight } = await preparePacket(
    payer,
    instructions,
    tables,
    rentSizes,
    event,
    signal,
    solanaRpcClient,
  )
  await simulate(wire, false, signal, solanaRpcClient)
  const review: CctpSolanaReview = Object.freeze({
    phase,
    intent: Object.freeze({ ...intent }),
    payer: payerAddress,
    attestation: a && Object.freeze({ ...a }),
    sourceMessage: original,
    feeLamports: String(feeLamports),
    rentLamports: String(rentLamports),
    expiresAt: Date.now() + 60_000,
  })
  sessions.set(review, {
    wire,

    lastHeight,
    keys: [payerAddress, ...(event ? [event.publicKey.toBase58()] : [])],
    version: a ? 'v0' : 'legacy',
    rentSizes,
  })
  return review
}
export function prepareCctpSolanaBurn(intent: CctpIntent, payer: string, signal?: AbortSignal, solanaRpcClient?: NativeRpc) {
  return prepare(intent, payer, undefined, undefined, signal, undefined, solanaRpcClient)
}
export function prepareCctpSolanaReceive(
  intent: CctpIntent,
  payer: string,
  attestation: CctpAttestation,
  sourceMessage: string,
  signal?: AbortSignal,
  ethereumReadRpc?: NativeRpc,
  solanaRpcClient?: NativeRpc,
) {
  return prepare(intent, payer, attestation, sourceMessage, signal, ethereumReadRpc, solanaRpcClient)
}

export async function submitCctpSolana(
  review: CctpSolanaReview,
  options: {
    intent: CctpIntent
    address: string
    local?: WalletRecord
    external?: ConnectedExternalWallet
    passphrase?: string
    signal?: AbortSignal
    rpc?: NativeRpc
    assertCurrent: () => void
    onReference: (pending: CctpSolanaPending) => void | Promise<void>
  },
) {
  const session = sessions.get(review)
  requireValue(session, 'Refresh the bridge review before signing.')
  sessions.delete(review)
  const check = () => {
    options.assertCurrent()
    options.signal?.throwIfAborted()
    requireValue(
      Date.now() < review.expiresAt &&
        review.payer === options.address &&
        Object.keys(review.intent).every(
          (k) => review.intent[k as keyof CctpIntent] === options.intent[k as keyof CctpIntent],
        ),
      'Bridge review or signer changed.',
    )
  }
  check()
  const signal = options.signal
  await mainnet(signal, options.rpc)
  const unsigned = VersionedTransaction.deserialize(session.wire),
    prepared = {
      transactionBase64: bytesToNativeBase64(session.wire),
      version: session.version,
      requiredSigners: session.keys,
    }
  const ensureFees = async () => {
    const block = await rpc('getBlockHeight', [{ commitment: 'confirmed' }], signal, options.rpc)
    requireValue(lamports(block) <= BigInt(session.lastHeight), 'Bridge blockhash expired.')
    const fee = lamports(
      record(
        await rpc(
          'getFeeForMessage',
          [bytesToNativeBase64(unsigned.message.serialize()), { commitment: 'confirmed' }],
          signal,
          options.rpc,
        ),
      ).value,
    )
    const rents = await Promise.all(session.rentSizes.map((n) => rent(n, signal, options.rpc)))
    requireValue(
      String(fee) === review.feeLamports && String(rents.reduce((s, n) => s + n, 0n)) === review.rentLamports,
      'Bridge fees changed. Refresh the review.',
    )
  }
  await ensureFees()
  await simulate(session.wire, false, signal, options.rpc)
  check()
  const wallet = options.external
  requireValue(Boolean(wallet) !== Boolean(options.local), 'Select exactly one Solana signer.')
  let encoded: string
  if (wallet) {
    requireValue(wallet.chain === 'solana', 'Select the reviewed Solana signer.')
    await checkNativeWallet(wallet, review.payer)
    encoded = await signWithExternalSolanaWallet(wallet, prepared)
  } else {
    requireValue(
      options.local?.solanaAddress === review.payer && options.passphrase,
      'Unlock the reviewed local account.',
    )
    encoded = await signPreparedSolanaTransaction(options.local, options.passphrase, prepared, review.payer)
  }
  const signed = VersionedTransaction.deserialize(from64(encoded)),
    msg = signed.message.serialize()
  requireValue(
    hexlify(msg) === hexlify(unsigned.message.serialize()) && signed.signatures.length === session.keys.length,
    'Signed bridge message changed.',
  )
  for (const [i, sig] of signed.signatures.entries())
    requireValue(
      await verifyAsync(sig, msg, new PublicKey(session.keys[i]).toBytes(), { zip215: false }),
      'Invalid bridge signature.',
    )
  await ensureFees()
  await simulate(signed.serialize(), true, signal, options.rpc)
  check()
  if (wallet) await checkNativeWallet(wallet, review.payer)
  check()
  const pending: CctpSolanaPending = {
    phase: review.phase,
    intent: review.intent,
    payer: review.payer,
    signature: bs58.encode(signed.signatures[0]),
    lifetime: {
      blockhash: signed.message.recentBlockhash,
      lastValidBlockHeight: session.lastHeight,
      messageHash: sha256(msg),
    },
    sourceMessage: review.sourceMessage,
    attestation: review.attestation,
  }
  await options.onReference(pending)
  check()
  const signature = await rpc(
    'sendTransaction',
    [encoded, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0 }],
    signal,
    options.rpc,
  )
  requireValue(signature === pending.signature, 'Unexpected RPC signature. Check the saved original.')
  return pending
}

async function finalizedWire(signature: string, signal?: AbortSignal, rpcClient?: NativeRpc) {
  requireValue(
    typeof signature === 'string' && bs58.decode(signature).length === 64,
    'Invalid original Solana signature.',
  )
  await mainnet(signal, rpcClient)
  const result = await rpc(
    'getTransaction',
    [signature, { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 0 }],
    signal,
    rpcClient,
  )
  if (result === null) return null
  const row = record(result),
    meta = record(row.meta)
  requireValue(
    Array.isArray(row.transaction) &&
      row.transaction[1] === 'base64' &&
      Number.isSafeInteger(row.slot) &&
      Object.hasOwn(meta, 'err'),
    'Incomplete finalized transaction.',
  )
  const tx = VersionedTransaction.deserialize(from64(row.transaction[0]))
  const message = tx.message,
    staticKeys = message.staticAccountKeys
  requireValue(bs58.encode(tx.signatures[0]) === signature, 'Different original Solana signature.')
  for (const [i, sig] of tx.signatures.entries())
    requireValue(
      await verifyAsync(sig, message.serialize(), staticKeys[i].toBytes(), { zip215: false }),
      'Invalid original transaction signature.',
    )
  const loaded = record(meta.loadedAddresses),
    dynamic = message.version === 0
  requireValue(
    !dynamic ||
      (message.addressTableLookups.length === 1 &&
        message.addressTableLookups[0].accountKey.equals(altKey) &&
        Array.isArray(loaded.writable) &&
        loaded.writable.length === message.addressTableLookups[0].writableIndexes.length &&
        Array.isArray(loaded.readonly) &&
        loaded.readonly.length === message.addressTableLookups[0].readonlyIndexes.length),
    'Unexpected finalized lookup addresses.',
  )
  if (dynamic) {
    const [account] = await accounts([altKey], signal, rpcClient)
    const resolved = AddressLookupTableAccount.deserialize(data(account, altProgram)).addresses
    const lookup = message.addressTableLookups[0]
    requireValue(
      lookup.writableIndexes.every((v, i) => resolved[v]?.toBase58() === (loaded.writable as string[])[i]) &&
        lookup.readonlyIndexes.every((v, i) => resolved[v]?.toBase58() === (loaded.readonly as string[])[i]),
      'Finalized lookup addresses differ from the Circle table.',
    )
  }
  const keys = [
    ...staticKeys,
    ...(dynamic
      ? [...(loaded.writable as string[]), ...(loaded.readonly as string[])].map((k) => new PublicKey(k))
      : []),
  ]
  const instructions = message.compiledInstructions.map((i) => ({
    program: keys[i.programIdIndex],
    keys: i.accountKeyIndexes.map((n) => keys[n]),
    data: i.data,
  }))
  return {
    signature,
    blockhash: message.recentBlockhash,
    messageHash: sha256(message.serialize()),
    slot: Number(row.slot),
    meta,
    keys,
    instructions,
    payer: staticKeys[0],
    signers: staticKeys.slice(0, message.header.numRequiredSignatures),
  }
}
type Finalized = NonNullable<Awaited<ReturnType<typeof finalizedWire>>>
function matches(actual: Finalized['instructions'][number], expected: TransactionInstruction) {
  return (
    actual.program.equals(expected.programId) &&
    actual.keys.length === expected.keys.length &&
    actual.keys.every((key, i) => key.equals(expected.keys[i].pubkey)) &&
    hexlify(actual.data) === hexlify(expected.data)
  )
}
function tokenBalance(list: unknown, index: number, owner: string, allowAbsent: boolean) {
  requireValue(Array.isArray(list), 'Missing finalized USDC token balances.')
  const rows = list.map(record).filter((v) => v.accountIndex === index)
  if (!rows.length && allowAbsent) return 0n
  requireValue(
    rows.length === 1 &&
      rows[0].mint === CCTP_SOLANA_USDC &&
      rows[0].owner === owner &&
      (!rows[0].programId || rows[0].programId === token.toBase58()),
    'Finalized token balance has unexpected mint or owner.',
  )
  const amount = record(rows[0].uiTokenAmount)
  requireValue(
    amount.decimals === 6 && typeof amount.amount === 'string' && /^\d{1,20}$/.test(amount.amount),
    'Invalid finalized USDC units.',
  )
  return BigInt(amount.amount)
}
function originalBurn(intent: CctpIntent, f: Finalized) {
  assertCctpIntent(intent)
  requireValue(
    intent.sourceNetwork === 'solana' &&
      f.payer.toBase58() === intent.sourceOwner &&
      f.signers.length === 2 &&
      f.instructions.length === 1 &&
      f.meta.err === null,
    'No successful original Solana burn.',
  )
  const event = f.signers[1]
  requireValue(
    matches(f.instructions[0], burnIx(intent, f.payer, event)),
    'The original Circle burn accounts or terms changed.',
  )
  const index = f.keys.findIndex((k) => k.equals(ata(f.payer)))
  requireValue(
    tokenBalance(f.meta.preTokenBalances, index, intent.sourceOwner, false) -
      tokenBalance(f.meta.postTokenBalances, index, intent.sourceOwner, false) ===
      BigInt(intent.amountUnits),
    'Original finalized USDC debit differs.',
  )
  // The finalized send_message CPI survives event-account rent reclamation. Bind its exact program,
  // six ordered accounts and serialized burn body before reconstructing Circle's unassigned header.
  const inner = (Array.isArray(f.meta.innerInstructions) ? f.meta.innerInstructions : [])
    .map(record)
    .filter((group) => group.index === 0)
    .flatMap((group) => (Array.isArray(group.instructions) ? group.instructions : []))
    .map(record)
  const sendTag = Uint8Array.of(57, 40, 34, 178, 189, 10, 65, 26)
  const sends = inner.filter(
    (i) =>
      typeof i.programIdIndex === 'number' &&
      f.keys[i.programIdIndex]?.equals(mt) &&
      typeof i.data === 'string' &&
      hexlify(bs58.decode(i.data).slice(0, 8)) === hexlify(sendTag),
  )
  requireValue(sends.length === 1, 'Finalized Circle send instruction is unavailable.')
  const send = sends[0],
    keys = [f.payer, pda(tm, 'sender_authority'), mtState, event, tm, system]
  requireValue(
    Array.isArray(send.accounts) &&
      send.accounts.length === keys.length &&
      send.accounts.every((v, i) => Number.isInteger(v) && f.keys[v]?.equals(keys[i])),
    'Circle event account does not belong to the original burn.',
  )
  const encoded = bs58.decode(String(send.data))
  requireValue(
    encoded.length === 312 &&
      integer(encoded, 8, 4) === 0n &&
      readKey(encoded, 12).equals(evmKey(CCTP_ETHEREUM_TOKEN_MESSENGER)) &&
      readKey(encoded, 44).equals(system) &&
      integer(encoded, 76, 4) === 2000n &&
      integer(encoded, 80, 4) === 228n,
    'Unexpected finalized send_message parameters.',
  )
  const sourceMessage = hexlify(
    bytes(
      [0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 0, 0],
      new Uint8Array(32),
      tm.toBytes(),
      encoded.slice(12, 76),
      [0, 0, 7, 208, 0, 0, 0, 0],
      encoded.slice(84),
    ),
  )
  checkOriginal(intent, sourceMessage)
  return { sourceMessage, sourceTransaction: f.signature, slot: f.slot }
}
export async function readCctpSolanaBurn(intent: CctpIntent, sourceTransaction: string, signal?: AbortSignal, rpcClient?: NativeRpc) {
  const f = await finalizedWire(sourceTransaction, signal, rpcClient)
  requireValue(f, 'The original Solana burn is not finalized.')
  return originalBurn(intent, f)
}
export async function readCctpSolanaStatus(
  pending: CctpSolanaPending,
  signal?: AbortSignal,
  rpcClient?: NativeRpc,
): Promise<{ state: 'pending' | 'failed' | 'finalized'; slot?: number; sourceMessage?: string }> {
  assertCctpIntent(pending.intent)
  const f = await finalizedWire(pending.signature, signal, rpcClient)
  if (!f) {
    if (
      pending.lifetime &&
      Number.isSafeInteger(pending.lifetime.lastValidBlockHeight) &&
      lamports(await rpc('getBlockHeight', [{ commitment: 'finalized' }], signal, rpcClient)) >
        BigInt(pending.lifetime.lastValidBlockHeight)
    ) {
      throw new Error(
        'The blockhash expired and the original signature has no finalized receipt here. Keep the saved signature for archival reconciliation before any new transfer.',
      )
    }
    return { state: 'pending' }
  }
  if (pending.lifetime)
    requireValue(
      f.messageHash === pending.lifetime.messageHash && f.blockhash === pending.lifetime.blockhash,
      'Finalized transaction differs from the saved signed message.',
    )
  requireValue(f.payer.toBase58() === pending.payer, 'Unexpected Solana transaction payer.')
  if (pending.phase === 'burn') {
    requireValue(
      pending.intent.sourceNetwork === 'solana' &&
        pending.payer === pending.intent.sourceOwner &&
        f.signers.length === 2 &&
        f.instructions.length === 1 &&
        matches(f.instructions[0], burnIx(pending.intent, f.payer, f.signers[1])),
      'Unexpected original burn terms.',
    )
    if (f.meta.err !== null) return { state: 'failed', slot: f.slot }
    const result = originalBurn(pending.intent, f)
    return { state: 'finalized', slot: f.slot, sourceMessage: result.sourceMessage }
  }
  const a = pending.attestation,
    intent = pending.intent
  requireValue(
    pending.phase === 'receive' && intent.destinationNetwork === 'solana' && a && pending.sourceMessage,
    'Missing original receive terms.',
  )
  validateCctpAttestation(intent, pending.sourceMessage, a)
  requireValue(
    f.signers.length === 1 && (f.instructions.length === 1 || f.instructions.length === 2),
    'Unexpected original receive instructions.',
  )
  const receiver = new PublicKey(intent.destinationOwner),
    withCreate = f.instructions.length === 2,
    receive = f.instructions.at(-1)!
  requireValue(
    !withCreate || matches(f.instructions[0], createAtaIx(receiver, f.payer)),
    'Unexpected ATA creation.',
  )
  requireValue(
    receive.keys.length === 20 && matches(receive, receiveIx(intent, f.payer, a, receive.keys[14])),
    'Unexpected original receive instruction.',
  )
  if (f.meta.err !== null) return { state: 'failed', slot: f.slot }
  const idx = f.keys.findIndex((k) => k.equals(ata(receiver)))
  const net = BigInt(a.receiveUnits),
    fee = BigInt(a.feeUnits)
  const delta =
    tokenBalance(f.meta.postTokenBalances, idx, intent.destinationOwner, false) -
    tokenBalance(f.meta.preTokenBalances, idx, intent.destinationOwner, withCreate)
  requireValue(
    delta === net + (receive.keys[14].equals(ata(receiver)) ? fee : 0n),
    'Finalized USDC recipient credit differs from the attested amount.',
  )
  const events = (Array.isArray(f.meta.innerInstructions) ? f.meta.innerInstructions : [])
    .map(record)
    .filter((v) => v.index === f.instructions.length - 1)
    .flatMap((v) => (Array.isArray(v.instructions) ? v.instructions : []))
    .map(record)
  const mintEvent = bytes(
    disc.eventCpi,
    disc.mintEvent,
    ata(receiver).toBytes(),
    little(net, 8),
    mint.toBytes(),
    little(fee, 8),
  )
  requireValue(
    events.filter(
      (e) =>
        typeof e.programIdIndex === 'number' &&
        f.keys[e.programIdIndex]?.equals(tm) &&
        e.data === bs58.encode(mintEvent),
    ).length === 1,
    'Finalized Circle mint event differs from this transfer.',
  )
  const [nonceAccount] = await accounts([pda(mt, 'used_nonce', getBytes(a.nonce))], signal, rpcClient)
  const nonceBytes = data(nonceAccount, mt, [212, 222, 157, 252, 130, 71, 179, 238])
  requireValue(nonceBytes.length === 9 && nonceBytes[8] === 1, 'The finalized Circle nonce is not marked used.')
  return { state: 'finalized', slot: f.slot }
}

export async function verifyCctpSolanaDestination(
  intent: CctpIntent,
  attestation: CctpAttestation,
  sourceMessage: string,
  reference: string,
  signal?: AbortSignal,
  rpcClient?: NativeRpc,
): Promise<CctpSolanaPending> {
  const f = await finalizedWire(reference, signal, rpcClient)
  requireValue(f && f.meta.err === null, 'No finalized Solana receive at this reference.')
  const pending: CctpSolanaPending = {
    phase: 'receive',
    intent,
    attestation,
    sourceMessage,
    signature: reference,
    payer: f.payer.toBase58(),
  }
  const observed = await readCctpSolanaStatus(pending, signal, rpcClient)
  requireValue(observed.state === 'finalized', 'Destination credit is not finalized.')
  return pending
}
