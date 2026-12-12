import { verifyAsync } from '@noble/ed25519'
import { LocalKeys, ShieldedKeypair, SigningKey, SOL_MINT, Wallet, buildTransferTransaction, buildWithdrawalTransaction, initializePoseidon, syncWallet } from '@heliuslabs/spr'
import { bytes32 } from '@heliuslabs/spr/keypair'
import { DEFAULT_TREE_ID, DUMMY_DOMAIN, InstructionTag, SOL_INTERFACE, SHIELDED_POOL_PROGRAM_ID, UTXO_DOMAIN } from '@heliuslabs/spr/interface'
import { bytesToBigInt, addressBytes, hashBytesBigInt, signedField, emptyCachedInputs, bigintToBytes, solanaOwnerIdentity, equalBytes, LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from '@heliuslabs/spr/internal'
import { getNullifierPdaAddress } from '@heliuslabs/spr/addresses'
import { approveIntent, intentHash } from '@heliuslabs/spr/wallet'
import { SprClient, type ProverInputs, type ProofService } from '@heliuslabs/spr/client'
import { AccountRole, address, assertIsTransactionWithBlockhashLifetime, assertIsTransactionWithinSizeLimit, decompileTransactionMessage, getBase58Decoder,
  getBase64Decoder, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getSignatureFromTransaction,
  signature, type Transaction, type TransactionMessageBytesBase64 } from '@solana/kit'
import { deriveLocalReadAuthority, listWallets, type WalletRecord } from './walletVault'
import { defaultTree, humanBank, humanIndexer, inspectSpendPath, requireState, sha, type HumanRpc } from './sprHumanState'
import { assertNoPendingHumanSubmission, journalHumanBroadcast, recoverHumanSprSubmission, type HumanSprSubmission } from './sprHumanSubmission'
import { createJupiterTradeRpc } from './jupiterTradeRpc'
import { BILLING_API_ORIGIN } from './assistantBilling'
export { readHumanSprSubmission, recoverHumanSprSubmission, type HumanSprRecovery, type HumanSprSubmission } from './sprHumanSubmission'
import { verifyLocalHumanProof } from './sprHumanProof'
import { hasNativeSol1x2, enableNativeSol1x2, hasNativeSolWithdrawal1x2, enableNativeSolWithdrawal1x2 } from './sprLocalProver'

export function getHumanSprTransferCapability() {
  const canSimulateSigned = hasNativeSol1x2()
  return { action: 'default-ring-private-sol-transfer', canSimulateSigned, reason: canSimulateSigned ? null : 'LOCAL_PROVER_UNAVAILABLE' } as const
}
export type HumanSprInput = { record: WalletRecord; passphrase: string; recipient: string; amountLamports: string; token: string; signal: AbortSignal }
export type HumanSprWithdrawalInput = Omit<HumanSprInput, 'recipient'>
export function getHumanSprWithdrawalCapability() {
  const canSimulateSigned = hasNativeSolWithdrawal1x2()
  return { action: 'default-ring-private-sol-self-withdrawal', canSimulateSigned, reason: canSimulateSigned ? null : 'LOCAL_PROVER_UNAVAILABLE' } as const
}
export async function prepareHumanSprWithdrawal(input: HumanSprWithdrawalInput, rpc: HumanRpc = createHumanSprRpc(input.token)): Promise<Awaited<ReturnType<typeof prepareSelfWithdrawalWithLocalHumanProver>>> {
  input.signal.throwIfAborted()
  const { reason } = getHumanSprWithdrawalCapability()
  if (reason) throw Object.assign(new Error('The Default Ring self-withdrawal prover is unavailable on this device.'), { code: reason })
  const local = await enableNativeSolWithdrawal1x2(input.signal)
  try { return await prepareSelfWithdrawalWithLocalHumanProver(input, local.prove, rpc) }
  finally { local.close() }
}
export type HumanSprReceipt = Readonly<{ state: 'simulated'; signature: string; messageSha256: string; simulatedSlot: string; submitted: false }>
export type LocalHumanProver = (inputs: ProverInputs, signal: AbortSignal) => Promise<unknown>
const U64_MAX = (1n << 64n) - 1n
const computeLimit = 450_000
const matchesRecord = (r: WalletRecord) => JSON.stringify([r.id, r.solanaAddress, r.format, r.salt, r.iv, r.ciphertext])
const noOtherAction = () => { throw new Error('This action requires one Default Ring SOL input.') }
export function createHumanSprRpc(token: string): HumanRpc {
  return createJupiterTradeRpc(() => Promise.resolve(token), { origin: BILLING_API_ORIGIN, jupiterTradeRpc: true }, true).rpc
}
export function parseHumanTransferLamports(text: string) {
  requireState(typeof text === 'string' && /^[1-9]\d{0,19}$/.test(text) && BigInt(text) <= U64_MAX, 'Enter positive exact SOL base units.')
  return BigInt(text)
}
async function unlock(record: WalletRecord, passphrase: string, signal: AbortSignal) {
  return deriveLocalReadAuthority(record, passphrase, signal, seed => {
    const copy = bytes32(seed)
    try {
      const signing = SigningKey.fromEd25519Bytes(copy)
      try { return ShieldedKeypair.fromKeypair(signing) } catch (error) { signing.destroy(); throw error }
    } finally { copy.fill(0) }
  })
}

async function scanHumanNotes(wallet: Wallet, keys: LocalKeys, rpc: HumanRpc, indexer: ReturnType<typeof humanIndexer>, signal: AbortSignal) {
  const report = await syncWallet({ wallet, keys, client: { solanaRpc: rpc, commitment: 'finalized',
    getEncryptedUtxosByTags: indexer.getEncryptedUtxosByTags.bind(indexer), getShieldedTransactionsByTags: indexer.getShieldedTransactionsByTags.bind(indexer),
    getShieldedTransactionsByNullifiers: indexer.getShieldedTransactionsByNullifiers.bind(indexer) },
  config: { queryChunk: 16, pageLimit: 8, retry: { numRetries: 1, delayMs: 0n, maxDelayMs: 0n } } }, { signal })
  requireState(!report.unparsedTransactions && !report.undecryptableCandidates && !report.unknownAssetIds.length && !report.unknownAssetFields.length, 'Incomplete private note history.')
 }

/** Explicit user preparation initializes the on-device worker before taking the bank snapshot. */
export async function prepareHumanSprTransfer(input: HumanSprInput, rpc: HumanRpc = createHumanSprRpc(input.token)): Promise<Awaited<ReturnType<typeof prepareWithLocalHumanProver>>> {
  input.signal.throwIfAborted()
  const { reason } = getHumanSprTransferCapability()
  if (reason) throw Object.assign(new Error('The Default Ring transfer prover is unavailable on this device.'), { code: reason })
  const local = await enableNativeSol1x2(input.signal)
  try { return await prepareWithLocalHumanProver(input, local.prove, rpc) }
  finally { local.close() }
}

/** Trusted local worker/native integration seam. A prover receives spend secrets and must run on device. */
export function prepareWithLocalHumanProver(input: HumanSprInput, localProve: LocalHumanProver,
  rpc: HumanRpc, send: typeof fetch = fetch) {
  return prepareSpend({ ...input, kind: 'transfer' }, localProve, rpc, send)
}
export function prepareSelfWithdrawalWithLocalHumanProver(input: HumanSprWithdrawalInput, localProve: LocalHumanProver,
  rpc: HumanRpc, send: typeof fetch = fetch) {
  return prepareSpend({ ...input, kind: 'self-withdrawal' }, localProve, rpc, send)
}
async function prepareSpend(input: (HumanSprInput & {kind: 'transfer'}) | (HumanSprWithdrawalInput & {kind: 'self-withdrawal'}),
  localProve: LocalHumanProver, rpc: HumanRpc, send: typeof fetch) {
  const { signal } = input
  signal.throwIfAborted()
  const amount = parseHumanTransferLamports(input.amountLamports), owner = address(input.record.solanaAddress), to = input.kind === 'transfer' ? address(input.recipient) : owner
  const withdrawal = input.kind === 'self-withdrawal'
  requireState(withdrawal || owner !== to, 'Choose a separate registered recipient.')
  assertNoPendingHumanSubmission(owner)
  const recordFingerprint = matchesRecord(input.record)
  await initializePoseidon()
  const pair = await unlock(input.record, input.passphrase, signal)
  let recipientCommitment: string | null = null
  let tx: Transaction, change: bigint | undefined, nullifier: Uint8Array | undefined
  try {
    const bank = await humanBank(rpc, owner, to, signal)
    requireState(equalBytes(bank.owner.toBytes(), pair.shieldedAddress().toBytes()), 'Selected wallet differs from the registered shielded owner.')
    const indexer = humanIndexer(input.token, bank, signal, send)
    const opts = { abortSignal: signal }, finalized = { commitment: 'finalized', minContextSlot: bank.slot } as const
    let assembledBlock: Awaited<ReturnType<SprClient['getLatestBlockhash']>> | undefined
    let blockSlot = bank.slot
    // Assemble only inside the pinned SDK. No caller can supply a prepared transaction or instruction.
    class LocalAssembly extends SprClient {
      override getLatestBlockhash = async () => {
        // The SDK invokes this after the proof. Cold initialization and proving do not consume the signed lifetime.
        const block = await rpc.getLatestBlockhash(finalized).send(opts)
        requireState(block.context.slot >= bank.slot && block.value.lastValidBlockHeight > 0n, 'Missing fresh blockhash.')
        assembledBlock = block.value
        blockSlot = block.context.slot
        return assembledBlock
      }
      override getMerkleProofs: SprClient['getMerkleProofs'] = async (tree, leaves, config, ctx) => {
        const r = await indexer.getMerkleProofs(tree, leaves, config, ctx)
        requireState(tree === defaultTree && leaves.length === 1 && r.proofs.length === 1, 'Unsupported spend shape.')
        inspectSpendPath(r.proofs[0], bank, leaves[0]); return r
      }
      override getNonInclusionProofs: SprClient['getNonInclusionProofs'] = async (tree, leaves, config, ctx) => {
        const r = await indexer.getNonInclusionProofs(tree, leaves, config, ctx)
        requireState(tree === defaultTree && leaves.length === 1 && r.proofs.length === 1, 'Unsupported nullifier shape.')
        inspectSpendPath(r.proofs[0], bank, leaves[0]); nullifier = new Uint8Array(leaves[0]); return r
      }
    }
    const client = new LocalAssembly({ proofDataSource: 'client', treeId: DEFAULT_TREE_ID, computeUnitLimit: computeLimit,
      commitment: 'finalized', fetch: async () => { throw new Error('Unbound SDK transport.') } })
    const prove: ProofService['prove'] = async inputs => {
      signal.throwIfAborted()
      const p = inputs.payload, spend = p.inputs[0], senderHash = bytesToBigInt(bank.owner.ownerHash()), toHash = bytesToBigInt(bank.to.ownerHash())
      const sol = hashBytesBigInt(addressBytes(SOL_MINT))
      const signerHash = bytesToBigInt(solanaOwnerIdentity(addressBytes(owner)))
      const noCache = emptyCachedInputs(1), recipientSigner = bytesToBigInt(solanaOwnerIdentity(addressBytes(to)))
      requireState(p.signerPublicKeyHashes.filter(Boolean).length === 1 && p.signerPublicKeyHashes[0] === signerHash &&
        p.cacheTreeId === noCache.cacheTreeId && p.cacheReadHashChain === noCache.cacheReadHashChain && !p.cacheIsCached.length && !p.cacheReadHashes.length && !p.cacheReadIndex.length &&
        p.publishedOutputOwnerPublicKeyHashes.length === 2 && p.publishedOutputOwnerPublicKeyHashes.every((x, i) => x === p.outputs[i].ownerPublicKeyHash && (x === signerHash || x === recipientSigner)) &&
        p.publicAssets.length === 3 && p.publicAmounts.length === 3 && p.publicAssets.every((x, i) => x === (withdrawal && i === 0 ? sol : 0n)) &&
        p.publicAmounts.every((x, i) => x === (withdrawal && i === 0 ? signedField(-amount, 'withdrawal') : 0n)), 'Unexpected public settlement or signer.')
      requireState(inputs.circuit === 'transfer' && p.inputs.length === 1 && p.outputs.length === 2 && p.outputTreeId === 0n &&
        !p.ringProgramId && spend.treeSlot === 0n && p.treeSlots.slice(1).every(t => !t.id && !t.utxoRoot && !t.nullifierRoot) &&
        p.treeSlots[0].id === 0n && p.treeSlots[0].utxoRoot === bytesToBigInt(bank.roots.stateRoot) &&
        p.treeSlots[0].nullifierRoot === bytesToBigInt(bank.roots.nullifierRoot), 'Unexpected confidential statement.')
      requireState(nullifier && !spend.isDummy && spend.ownerPublicKeyHash === signerHash && spend.nullifier === bytesToBigInt(nullifier) && spend.circuit.domain === BigInt(UTXO_DOMAIN) &&
        spend.circuit.owner === senderHash && spend.circuit.asset === sol && !spend.circuit.ringProgramId && !spend.circuit.dataHash && !spend.circuit.ringDataHash,
      'Unexpected confidential input.')
      const outputs = p.outputs.filter(o => !o.isDummy)
      change = spend.circuit.amount - amount
      requireState(change > 0n, 'This one-input local prover requires positive private change.')
      requireState(outputs.every(o => o.circuit.domain === BigInt(UTXO_DOMAIN) && o.circuit.asset === sol && !o.circuit.ringProgramId && !o.circuit.dataHash && !o.circuit.ringDataHash), 'Unexpected confidential output.')
      const expectedOutputs = [...(withdrawal ? [] : [{ owner: toHash, amount }]), { owner: senderHash, amount: change }]
      requireState(outputs.length === expectedOutputs.length && expectedOutputs.every(expected => outputs.some(o => o.circuit.owner === expected.owner && o.circuit.amount === expected.amount)), 'Unexpected recipient, amount or change.')
      if (withdrawal) {
        const [changeOutput, padding] = p.outputs
        requireState(!changeOutput.isDummy && padding.isDummy && padding.circuit.domain === BigInt(DUMMY_DOMAIN) &&
          !padding.circuit.owner && !padding.circuit.asset && !padding.circuit.amount && !padding.circuit.ringProgramId &&
          !padding.circuit.ringDataHash && !padding.circuit.dataHash, 'Unexpected private self-withdrawal change or padding.')
      }
      if (!withdrawal) {
        const out = outputs.find(o => o.circuit.owner === toHash)!
        recipientCommitment = getBase58Decoder().decode(bigintToBytes(out.hash,'recipient output commitment'))
      }
      const raw = await localProve(inputs, signal)
      signal.throwIfAborted()
      return verifyLocalHumanProof(raw, p.publicInputHash)
    }
    const keys = LocalKeys.fromKeypair(pair, { prove, proveMerge: noOtherAction })
    try {
      const wallet = new Wallet({ identity: keys.address() })
      await scanHumanNotes(wallet, keys, rpc, indexer, signal)
      const expected = intentHash(withdrawal ? { kind: 'withdrawal', asset: SOL_MINT, amount, recipient: owner } : { kind: 'transfer', asset: SOL_MINT, amount, recipient: bank.to })
      const approve: NonNullable<Parameters<typeof buildTransferTransaction>[0]['approve']> = async req => {
        signal.throwIfAborted()
        requireState(req.solanaPublicKey === owner && equalBytes(intentHash(req.intent), expected), 'Changed private spend intent.')
        return approveIntent(req.intent) // Authorizes assembly. Signing requires a separate approval.
      }
      const common = { client, wallet, keys, feePayer: owner, amount, asset: SOL_MINT, approve }
      tx = withdrawal ? await buildWithdrawalTransaction({ ...common, recipient: owner }, { signal }) :
        await buildTransferTransaction({ ...common, recipient: bank.to }, { signal })
    } finally { keys.destroy() }
    assertIsTransactionWithBlockhashLifetime(tx)
    assertIsTransactionWithinSizeLimit(tx)
    const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
    const block = assembledBlock
    requireState(block && compiled.version === 1 && compiled.lifetimeToken === block.blockhash && nullifier && change !== undefined &&
      Object.keys(tx.signatures).length === 1 && tx.signatures[owner] === null, 'Unexpected transaction version, lifetime or signer.')
    const message = decompileTransactionMessage(compiled, { lastValidBlockHeight: block.lastValidBlockHeight })
    const pda = await getNullifierPdaAddress(defaultTree, nullifier)
    const expectedKeys = [owner, defaultTree, SHIELDED_POOL_PROGRAM_ID, SOL_MINT, defaultTree, pda, owner]
    const roles = [AccountRole.WRITABLE_SIGNER, AccountRole.WRITABLE, AccountRole.READONLY, AccountRole.READONLY, AccountRole.WRITABLE, AccountRole.WRITABLE, AccountRole.WRITABLE_SIGNER]
    if (withdrawal) { expectedKeys.push(SOL_INTERFACE, owner); roles.push(AccountRole.WRITABLE, AccountRole.WRITABLE_SIGNER) }
    const ix = message.instructions[0]
    requireState(message.instructions.length === 1 && message.feePayer.address === owner && ix.programAddress === SHIELDED_POOL_PROGRAM_ID && ix.data?.[0] === InstructionTag.transact &&
      ix.accounts?.length === expectedKeys.length && ix.accounts.every((a, i) => a.address === expectedKeys[i] && a.role === roles[i]) &&
      compiled.staticAccounts.length === new Set(expectedKeys).size && message.config?.computeUnitLimit === computeLimit &&
      message.config.loadedAccountsDataSizeLimit === LOADED_ACCOUNTS_DATA_SIZE_LIMIT && !message.config.priorityFeeLamports,
    'Unexpected signed pool instruction, accounts or fees.')
    const feeMessage = getBase64Decoder().decode(tx.messageBytes) as TransactionMessageBytesBase64
    const currentFees = async (s: AbortSignal, slot: bigint) => {
      const config = { commitment: 'finalized', minContextSlot: slot } as const
      const [fee, balance, valid, height, spent] = await Promise.all([rpc.getFeeForMessage(feeMessage, config).send({ abortSignal: s }),
        rpc.getBalance(owner, config).send({ abortSignal: s }), rpc.isBlockhashValid(block.blockhash, config).send({ abortSignal: s }),
        rpc.getBlockHeight(config).send({ abortSignal: s }), rpc.getAccountInfo(pda, { ...config, encoding: 'base64' }).send({ abortSignal: s })])
      requireState([fee, balance, valid, spent].every(r => r.context.slot >= slot) && fee.value !== null && fee.value > 0n && valid.value === true &&
        height < block.lastValidBlockHeight && spent.value === null && balance.value >= fee.value + bank.perNullifier, 'Spend state, payer fee balance or blockhash unavailable.')
      return fee.value
    }
    const checkedBank = async (s: AbortSignal, minSlot: bigint) => {
      const next = await humanBank(rpc, owner, to, s, minSlot, bank.roots)
      requireState(equalBytes(bank.owner.toBytes(), next.owner.toBytes()) && equalBytes(bank.to.toBytes(), next.to.toBytes()) &&
        bank.perNullifier === next.perNullifier, 'Registration or tree fee changed.')
      return next.slot
    }
    const reviewSlot = await checkedBank(signal, blockSlot)
    const fee = await currentFees(signal, reviewSlot), total = fee + bank.perNullifier
    const settlement = withdrawal ? { action: 'default-ring-private-sol-self-withdrawal' as const, publicRecipient: owner, publicAmountLamports: String(amount) } :
      { action: 'default-ring-private-sol-transfer' as const, publicRecipientTag: to, recipient: to, shieldedRecipient: getBase58Decoder().decode(bank.to.toBytes()) }
    const review = Object.freeze({ ...settlement, network: 'solana-mainnet' as const, owner, privateChangeLamports: String(change), amountLamports: String(amount), networkFeeLamports: String(fee),
      treeFeeLamports: String(bank.perNullifier), totalFeeLamports: String(total), tree: defaultTree, program: SHIELDED_POOL_PROGRAM_ID,
      slot: String(reviewSlot), expiresAt: Date.now() + 90_000, messageSha256: await sha(new Uint8Array(tx.messageBytes)), lastValidBlockHeight: String(block.lastValidBlockHeight) })
    const lifetime = new AbortController()
    let consumed = false, attempted = false
    let signedWire: ReturnType<typeof getBase64EncodedWireTransaction> | undefined, simulation: HumanSprReceipt | undefined
    const close = () => { lifetime.abort(); signedWire = undefined }
    const fresh = (record: WalletRecord, s: AbortSignal) => {
      s.throwIfAborted(); requireState(Date.now() < review.expiresAt && matchesRecord(record) === recordFingerprint, 'Review expired or selected vault changed.')
    }
    const revalidate = async (record: WalletRecord,s: AbortSignal,minSlot: bigint) => {
      fresh(record,s)
      const selected = (await listWallets()).find(r => r.id === record.id)
      requireState(selected && matchesRecord(selected) === recordFingerprint, 'The original vault changed or was removed.')
      const slot = await checkedBank(s, minSlot)
      requireState(await currentFees(s, slot) === fee, 'Network fee changed.'); fresh(record,s)
      return slot
    }
    signal.throwIfAborted()
    return Object.freeze({ review, close, async approveAndSimulate(approval: Pick<HumanSprInput, 'record' | 'passphrase' | 'signal'>): Promise<HumanSprReceipt> {
      const s = AbortSignal.any([signal, approval.signal, lifetime.signal])
      fresh(approval.record,s); requireState(!consumed, 'This review was already used.'); consumed = true
      assertNoPendingHumanSubmission(owner)
      assertIsTransactionWithBlockhashLifetime(tx)
      assertIsTransactionWithinSizeLimit(tx)
      const slot = await revalidate(approval.record,s,reviewSlot)
      const signer = await unlock(approval.record, approval.passphrase, s)
      let signed: Transaction
      try {
        fresh(approval.record,s)
        const [signatures] = await signer.toSolanaSigner().signTransactions([tx])
        requireState(signatures[owner]?.length === 64 && await verifyAsync(new Uint8Array(signatures[owner]), new Uint8Array(tx.messageBytes), addressBytes(owner)), 'Local signature verification failed.')
        signed = { ...tx, signatures }
      } finally { signer.destroy() }
      fresh(approval.record,s)
      const wire = getBase64EncodedWireTransaction(signed)
      const result = await rpc.simulateTransaction(wire, { encoding: 'base64', commitment: 'finalized', minContextSlot: slot,
        sigVerify: true, replaceRecentBlockhash: false }).send({ abortSignal: s })
      s.throwIfAborted()
      const sim = result.value
      const publicVaultIndex = compiled.staticAccounts.indexOf(SOL_INTERFACE)
      requireState(result.context.slot >= slot && sim.err === null && sim.replacementBlockhash === null && sim.fee === fee &&
        sim.preBalances?.length === compiled.staticAccounts.length && sim.postBalances?.length === compiled.staticAccounts.length &&
        (!withdrawal || (publicVaultIndex >= 0 && sim.preBalances[publicVaultIndex] - sim.postBalances[publicVaultIndex] === amount)) &&
        sim.postBalances[0] - sim.preBalances[0] === (withdrawal ? amount : 0n) - total && sim.unitsConsumed !== undefined && sim.unitsConsumed > 0n && sim.unitsConsumed <= BigInt(computeLimit) &&
        sim.logs?.includes(`Program ${SHIELDED_POOL_PROGRAM_ID} success`), 'Signed simulation failed or payer debit did not match review.')
      fresh(approval.record,s)
      signedWire = wire
      simulation = Object.freeze({ state: 'simulated', signature: getSignatureFromTransaction(signed), messageSha256: review.messageSha256, simulatedSlot: String(result.context.slot), submitted: false })
      return simulation
    }, async submit(approval: Pick<HumanSprInput,'record'|'signal'>, accepted: HumanSprReceipt): Promise<HumanSprSubmission> {
      const s = AbortSignal.any([signal,approval.signal,lifetime.signal])
      fresh(approval.record,s)
      requireState(!attempted && simulation && simulation === accepted && signedWire, 'Approve this exact signed simulation before submitting once.')
      attempted = true
      const wire = signedWire; signedWire = undefined
      const receipt: HumanSprSubmission = Object.freeze({state:'outcome-unknown',action:review.action,owner,recipient:to,recipientCommitment,
        signature:simulation.signature,messageSha256:simulation.messageSha256,simulatedSlot:simulation.simulatedSlot})
      let minContextSlot = BigInt(receipt.simulatedSlot)
      return journalHumanBroadcast(receipt, async () => { minContextSlot = await revalidate(approval.record,s,minContextSlot) }, async () => {
        fresh(approval.record,s)
        return rpc.sendTransaction(wire,{encoding:'base64',skipPreflight:false,preflightCommitment:'finalized',minContextSlot,maxRetries:0n}).send({abortSignal:s})
      })
    } })
  } finally { pair.destroy() }
}

/** A read of the original outer signature cannot attest to private recipient credit. */
export async function observeHumanSprReceipt(receipt: HumanSprReceipt, signal: AbortSignal, rpc: HumanRpc) {
  requireState(receipt.state === 'simulated' && receipt.submitted === false, 'Expected an original simulation receipt.')
  const opts = { abortSignal: signal }
  requireState(await rpc.getGenesisHash().send(opts) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'Unexpected status network.')
  const original = signature(receipt.signature)
  const { value, context } = await rpc.getSignatureStatuses([original], { searchTransactionHistory: true }).send(opts)
  requireState(value.length === 1 && context.slot >= BigInt(receipt.simulatedSlot), 'Invalid signature status.')
  const row = value[0]
  if (row === null) return 'unobserved' as const
  requireState(row.slot <= context.slot && row.err !== undefined && ['processed','confirmed','finalized'].includes(String(row.confirmationStatus)), 'Invalid signature status.')
  return row.err !== null ? 'failed' as const : row.confirmationStatus
}

/** Call only in the recipient’s separately unlocked local wallet. The original transfer commitment,
 * confirmed transaction row and anchored Default Ring leaf must agree before credit is reported. */
export async function observeHumanSprRecipientCredit(sourceOwner: string,
  receiver: Pick<HumanSprInput,'record'|'passphrase'|'token'|'signal'>, rpc: HumanRpc = createHumanSprRpc(receiver.token), send: typeof fetch = fetch) {
  const recovered = await recoverHumanSprSubmission(sourceOwner, receiver.signal, rpc)
  if (!recovered || recovered.outerStatus !== 'finalized' || recovered.receipt.action !== 'default-ring-private-sol-transfer' ||
    recovered.receipt.recipient !== receiver.record.solanaAddress || !recovered.receipt.recipientCommitment || !recovered.slot) return {state:'unverified' as const}
  await initializePoseidon()
  const who = address(receiver.record.solanaAddress), bank = await humanBank(rpc,who,who,receiver.signal,BigInt(recovered.slot))
  const pair = await unlock(receiver.record,receiver.passphrase,receiver.signal)
  try {
    requireState(equalBytes(pair.shieldedAddress().toBytes(),bank.owner.toBytes()),'Recipient registration changed.')
    const keys = LocalKeys.fromKeypair(pair,{prove:noOtherAction,proveMerge:noOtherAction})
    try {
      const indexer = humanIndexer(receiver.token,bank,receiver.signal,send), wallet = new Wallet({identity:keys.address()})
      await scanHumanNotes(wallet,keys,rpc,indexer,receiver.signal)
      const {receipt} = recovered
      const rows = wallet.utxos().filter(u => u.outputContext.tree === defaultTree && !u.utxo.ringProgramId && u.utxo.asset === SOL_MINT &&
        getBase58Decoder().decode(u.outputContext.hash) === receipt.recipientCommitment)
      if (rows.length !== 1) return {state:'unverified' as const}
      const note = rows[0], history = wallet.privateTransactions().filter(row => row.id.signature === receipt.signature && String(row.id.slot) === recovered.slot &&
        row.id.index === note.outputContext.leafIndex && row.direction === 'inbound' && row.kind === 'privateTransfer' && row.status === 'confirmed' && row.asset === SOL_MINT && row.amount === note.utxo.amount)
      if (history.length !== 1) return {state:'unverified' as const}
      const {proofs} = await indexer.getMerkleProofs(defaultTree,[note.outputContext.hash],undefined,{signal:receiver.signal})
      requireState(proofs.length === 1 && proofs[0].leafIndex === note.outputContext.leafIndex,'Unexpected recipient leaf.')
      inspectSpendPath(proofs[0],bank,note.outputContext.hash)
      receiver.signal.throwIfAborted()
      return {state:'verified' as const,amountLamports:String(note.utxo.amount),signature:receipt.signature,slot:recovered.slot}
    } finally { keys.destroy() }
  } finally { pair.destroy() }
}
