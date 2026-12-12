import { bytes32, SigningKey } from '@heliuslabs/spr/keypair'
import { SprApi, SprIndexer } from '@heliuslabs/spr/internal'
import { Wallet } from '@heliuslabs/spr/transaction'
import { initializePoseidon, getPrivateTokenBalances, getPrivateTransactions, LocalShieldedKeys, syncWallet, WalletError } from '@heliuslabs/spr/wallet'
import { address, type Rpc, type SolanaRpcApi } from '@solana/kit'
import { deriveLocalReadAuthority, type WalletRecord } from './walletVault'
import { createSprReadGateway, PrivateReadError, sprEndpoint, type PrivateSnapshot } from './sprReadGateway'
import { createJupiterTradeRpc } from './jupiterTradeRpc'
import { BILLING_API_ORIGIN } from './assistantBilling'

const finalizedRpc = (token: string) => createJupiterTradeRpc(() => Promise.resolve(token), {
  origin: BILLING_API_ORIGIN, jupiterTradeRpc: true,
}, true).rpc
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index])

export type PrivateReadInput = { record: WalletRecord; passphrase: string; token: string }

export async function readPrivateSnapshot(
  input: PrivateReadInput, signal: AbortSignal, rpc: Rpc<SolanaRpcApi> | undefined = undefined, send: typeof fetch = fetch,
): Promise<PrivateSnapshot> {
  const activeRpc = rpc ?? finalizedRpc(input.token)
  signal.throwIfAborted()
  await initializePoseidon().catch(() => { throw new PrivateReadError('runtime') })
  const { record } = input
  const owner = address(record.solanaAddress)
  const keys = await deriveLocalReadAuthority(record, input.passphrase, signal, accountSeed => {
    const checkedSeed = bytes32(accountSeed)
    const signing = SigningKey.fromEd25519Bytes(checkedSeed)
    checkedSeed.fill(0)
    try {
      const seed = signing.derivationSeed()
      try { return LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: owner, derivationSeed: seed }) }
      finally { seed.fill(0) }
    } finally { signing.destroy() }
  }).catch(() => { signal.throwIfAborted(); throw new PrivateReadError('unlock') })
  try {
    signal.throwIfAborted()
    const finalized = await activeRpc.getSlot({ commitment: 'finalized' }).send({ abortSignal: signal })
      .catch(() => { throw new PrivateReadError('unavailable') })
    const slot = Number(finalized)
    if (!Number.isSafeInteger(slot) || slot <= 0) throw new PrivateReadError('invalid')
    const gateway = createSprReadGateway(input.token, slot, signal, send)
    const indexer = new SprIndexer(new SprApi({ url: sprEndpoint, fetch: gateway.transport }))
    try {
      const identity = keys.address()
      const registration = await indexer.getUserRecords([owner], undefined, { signal })
      if (registration.records.length !== 1) throw new PrivateReadError('invalid')
      const row = registration.records[0]
      if (row && (row.owner !== owner || !equalBytes(row.nullifierPublicKey, identity.nullifierPublicKey) ||
          !equalBytes(row.viewingPublicKey.toBytes(), identity.viewingPublicKey.toBytes()))) throw new PrivateReadError('unsupported')
      const wallet = new Wallet({ identity })
      const report = await syncWallet({
        wallet, keys,
        client: {
          solanaRpc: activeRpc, commitment: 'finalized',
          getEncryptedUtxosByTags: indexer.getEncryptedUtxosByTags.bind(indexer),
          getShieldedTransactionsByTags: indexer.getShieldedTransactionsByTags.bind(indexer),
          getShieldedTransactionsByNullifiers: indexer.getShieldedTransactionsByNullifiers.bind(indexer),
        },
        config: { queryChunk: 16, pageLimit: 8, retry: { numRetries: 1, delayMs: 0n, maxDelayMs: 0n } },
      }, { signal })
      signal.throwIfAborted()
      if (report.undecryptableCandidates || report.unparsedTransactions || report.unknownAssetIds.length ||
          report.unknownAssetFields.length) throw new PrivateReadError('unsupported')
      return {
        slot,
        balances: [
          ...getPrivateTokenBalances(wallet).map(a => ({ mint: a.mint, baseUnits: String(a.amount) })),
          ...wallet.ringBalances(true).flatMap(r => r.assets.map(a => ({ mint: a.mint, baseUnits: String(a.amount), ring: r.ringProgramId }))),
        ],
        history: getPrivateTransactions(wallet).map(h => ({
          mint: h.asset, baseUnits: String(h.amount), signature: h.id.signature, index: String(h.id.index),
          slot: String(h.id.slot), kind: h.kind, direction: h.direction,
        })),
      }
    } catch (error) {
      signal.throwIfAborted()
      const gatewayFailure = gateway.failure()
      if (gatewayFailure) throw gatewayFailure
      if (error instanceof PrivateReadError) throw error
      const codes = error instanceof WalletError ? error.causeCodes ?? [] : []
      if (codes.includes('CLIENT_RPC')) throw new PrivateReadError('unavailable')
      if (codes.some(code => ['API_INVALID_RESULT', 'CLIENT_INVALID_RPC_RESPONSE', 'CLIENT_INVALID_RESPONSE'].includes(code))) {
        throw new PrivateReadError('invalid')
      }
      throw new PrivateReadError('unsupported')
    }
  } finally { keys.destroy() }
}
