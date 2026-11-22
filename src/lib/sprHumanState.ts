import { SHIELDED_POOL_PROGRAM_ID, USER_REGISTRY_PROGRAM_ID, type Bytes32 } from '@heliuslabs/spr'
import { bytes32 } from '@heliuslabs/spr/keypair'
import { SprApi, SprIndexer, decodeTreeId, internalUserRecordPda, equalBytes, poseidon, bytesToBigInt, isCanonicalField } from '@heliuslabs/spr/internal'
import { DEFAULT_TREE_ID, decodeTreeFees, decodeTreeHeadRoots, UTXO_ROOT_HISTORY_LEN_OFFSET, UTXO_ROOT_HISTORY_OFFSET,
  NULLIFIER_ROOT_HISTORY_OFFSET, NULLIFIER_TREE_ROOT_HISTORY_CAPACITY } from '@heliuslabs/spr/interface'
import { getTreeAddress } from '@heliuslabs/spr/addresses'
import { resolveRegisteredAddress } from '@heliuslabs/spr/wallet'
import { type MerkleProof, type NonInclusionProof, type RpcAccount } from '@heliuslabs/spr/client'
import { address, getBase58Decoder, type Address, type createSolanaRpc } from '@solana/kit'
import { createSprReadGateway, sprEndpoint } from './sprReadGateway'
import { solanaMainnetRpcUrl } from './solanaMainnet'

export const defaultTree = getTreeAddress(DEFAULT_TREE_ID)
export const humanRpcUrl = solanaMainnetRpcUrl
export type HumanRpc = ReturnType<typeof createSolanaRpc<typeof humanRpcUrl>>
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const loader = address('BPFLoaderUpgradeab1e11111111111111111111111')
function accountBytes(base64: string) {
  const native = (Uint8Array as typeof Uint8Array & { fromBase64?: (text: string) => Uint8Array }).fromBase64
  if (native) return native(base64)
  const decoded = atob(base64), bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}
// Helius shielded-pool-v1.0.0 and user-registry-v1.0.0 ELF SHA256, excluding trailing allocation padding.
const programs = [
  { id: SHIELDED_POOL_PROGRAM_ID, data: address('CMV9fRyA66cwi1ce4bynyXR9zDU7f99gXZWCUNesp8xr'), sha: '682aba8ea8a2a9a7417124983b341b4636068a7ec0e88f875a4661cb418ecb12' },
  { id: USER_REGISTRY_PROGRAM_ID, data: address('J6vMbnvEFvjgGzYPvgp5XdS7qpxng2ETjDLCmbyj1dHA'), sha: 'f46624ad0ce5cc547c9d1677ab9601d1b511f3d0437f82965efc0d6d167167ee' },
] as const
export function requireState(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason) }
export const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
export const sha = async (b: Uint8Array) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(b))))

type Roots = ReturnType<typeof decodeTreeHeadRoots>

/** The released pool resolves the two signed history indices separately in resolve_tree_slot. */
export function humanTreeRoots(data: Uint8Array, expected?: Roots): Roots {
  const head = decodeTreeHeadRoots(data)
  if (!expected) return Object.freeze({ ...head, stateRoot: bytes32(Uint8Array.from(head.stateRoot)), nullifierRoot: bytes32(Uint8Array.from(head.nullifierRoot)) })
  const written = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(UTXO_ROOT_HISTORY_LEN_OFFSET, true)
  const retained = (index: number, size: number, offset: number, root: Bytes32) =>
    Number.isInteger(index) && index >= 0 && index < size && root.some(Boolean) &&
    equalBytes(root, data.subarray(offset + 32 * index, offset + 32 * (index + 1)))
  requireState(retained(expected.stateRootIndex, written, UTXO_ROOT_HISTORY_OFFSET, expected.stateRoot) &&
    retained(expected.nullifierRootIndex, NULLIFIER_TREE_ROOT_HISTORY_CAPACITY, NULLIFIER_ROOT_HISTORY_OFFSET, expected.nullifierRoot),
  'The reviewed proof roots are no longer retained in the finalized tree.')
  return expected
}

export async function humanBank(rpc: HumanRpc, sender: Address, recipient: Address, signal: AbortSignal, minContextSlot = 0n, expectedRoots?: Roots) {
  const opts = { abortSignal: signal }, commitment = 'finalized' as const
  requireState(await rpc.getGenesisHash().send(opts) === genesis, 'Unexpected Solana genesis.')
  const pda = await Promise.all([sender, recipient].map(internalUserRecordPda))
  const keys = [...new Set([...programs.flatMap(p => [p.id, p.data]), defaultTree, ...pda.map(p => p.address)])]
  const { context, value } = await rpc.getMultipleAccounts(keys, { commitment, encoding: 'base64', minContextSlot }).send(opts)
  requireState(context.slot > 0n && context.slot >= minContextSlot && value.length === keys.length, 'Invalid finalized bank response.')
  const time = await rpc.getBlockTime(context.slot).send(opts)
  const age = Date.now() - Number(time) * 1000
  requireState(time !== null && Number.isSafeInteger(age) && age >= -5000 && age < 120000, 'The finalized bank is stale.')
  const rows = new Map(keys.map((key, i) => {
    const row = value[i]
    requireState(row && row.data[1] === 'base64' && row.data[0].length <= 3_000_000, 'Required finalized account unavailable.')
    return [key, { owner: row.owner, executable: row.executable, lamports: row.lamports, data: accountBytes(row.data[0]) }] as const
  }))
  for (const pin of programs) {
    const program = rows.get(pin.id)!, image = rows.get(pin.data)!
    requireState(program.owner === loader && program.executable === true && program.data.length === 36 &&
      new DataView(program.data.buffer).getUint32(0, true) === 2 && getBase58Decoder().decode(program.data.slice(4)) === pin.data &&
      image.owner === loader && image.executable === false && image.data.length > 45 && new DataView(image.data.buffer).getUint32(0, true) === 3,
    'Unexpected SPR program deployment.')
    let end = image.data.length
    while (end > 45 && image.data[end - 1] === 0) end--
    requireState(await sha(image.data.subarray(45, end)) === pin.sha, 'SPR program differs from the reviewed release.')
  }
  const tree = rows.get(defaultTree)!
  requireState(tree.owner === SHIELDED_POOL_PROGRAM_ID && !tree.executable && tree.data[1] === 1 && decodeTreeId(tree.data) === DEFAULT_TREE_ID, 'Default tree unavailable or paused.')
  const reader = { getAccount: async (key: Address): Promise<RpcAccount | undefined> => { const row = rows.get(key); return row && !row.executable ? row : undefined } }
  const [owner, to] = await Promise.all([sender, recipient].map(key => resolveRegisteredAddress({ owner: key, rpc: reader }, { signal })))
  requireState(owner && to, 'Both accounts must be registered in the SPR registry.')
  return { slot: context.slot, owner: owner.address, to: to.address, roots: humanTreeRoots(tree.data, expectedRoots), perNullifier: decodeTreeFees(tree.data).fees.feePerNullifier }
}
export type HumanBank = Awaited<ReturnType<typeof humanBank>>

// The existing billing gateway forwards only public leaves/tags. A private witness never enters this transport.
export function humanIndexer(token: string, bank: HumanBank, signal: AbortSignal, send: typeof fetch) {
  requireState(token && bank.slot <= BigInt(Number.MAX_SAFE_INTEGER), 'A current private-read session is required.')
  const read = createSprReadGateway(token, Number(bank.slot), signal, send)
  const transport: typeof fetch = async (url, init) => {
    const { method, params, id } = JSON.parse(String(init?.body))
    if (method !== 'getMerkleProofs' && method !== 'getNonInclusionProofs') return read.transport(url, init)
    requireState(String(url) === `${sprEndpoint}/${method}` && params?.treeAccount === defaultTree && Object.keys(params).length === 2 &&
      Array.isArray(params.leaves) && params.leaves.length === 1 && typeof params.leaves[0] === 'string', 'Unexpected spend proof query.')
    const response = await send(String(url), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params }), credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal })
    requireState(response.ok, 'Private spend proofs unavailable.')
    const body = await response.json()
    requireState(body?.network === 'mainnet' && body.method === method && Number.isSafeInteger(body.result?.context?.slot) &&
      BigInt(body.result.context.slot) >= bank.slot && body.result.proofs?.length === 1 && body.result.proofs[0]?.leaf === params.leaves[0], 'Unexpected or stale spend proof.')
    return Response.json({ jsonrpc: '2.0', id, result: body.result })
  }
  return new SprIndexer(new SprApi({ url: sprEndpoint, fetch: transport }))
}

export function inspectSpendPath(proof: MerkleProof | NonInclusionProof, bank: HumanBank, leaf: Bytes32) {
  const inclusion = 'leafIndex' in proof
  const root = inclusion ? bank.roots.stateRoot : bank.roots.nullifierRoot
  const depth = inclusion ? 32 : 40
  requireState(isCanonicalField(leaf) && isCanonicalField(root) && proof.path.every(isCanonicalField) &&
    proof.merkleContext.tree === defaultTree && equalBytes(proof.leaf, leaf) && proof.path.length === depth &&
    equalBytes(proof.root, root) && proof.rootIndex === (inclusion ? bank.roots.stateRootIndex : bank.roots.nullifierRootIndex), 'Spend proof differs from finalized tree roots.')
  let index = inclusion ? proof.leafIndex : proof.lowElementIndex
  requireState(index >= 0n && index < (1n << BigInt(depth)), 'Invalid Merkle leaf index.')
  if (!inclusion) requireState(isCanonicalField(proof.lowElement) && isCanonicalField(proof.highElement) &&
    bytesToBigInt(proof.lowElement) < bytesToBigInt(leaf) && bytesToBigInt(leaf) < bytesToBigInt(proof.highElement), 'Nullifier is not absent.')
  let node = inclusion ? leaf : poseidon([proof.lowElement, proof.highElement])
  for (const sibling of proof.path) { node = poseidon(index & 1n ? [sibling, node] : [node, sibling]); index >>= 1n }
  requireState(equalBytes(node, root), 'Invalid Merkle opening.')
}
