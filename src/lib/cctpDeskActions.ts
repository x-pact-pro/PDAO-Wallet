import { formatEther, formatUnits } from 'ethers'
import { checkNativeWallet, createAlchemyFirstNativeRpc, createNativeRpc, type WalletRpcTokenGetter } from './nativeSend'
import { signNativeEvmTransaction } from './walletVault'
import {
  CctpHandoffNotInvokedError, CctpUserRejectedError, observeCctpEthereum, readCctpEthereumBurn, readCctpEthereumDestinationReadiness, recoverCctpEthereum, reviewCctpEthereum,
  submitCctpEthereum, readCctpEthereumDestinationReceipt, type CctpEthereumPending, type CctpEthereumReview,
} from './cctpEthereum'
import {
  cctpSolanaUsdcAta, prepareCctpSolanaBurn, prepareCctpSolanaReceive, readCctpSolanaBurn, readCctpSolanaDestinationReadiness,
  readCctpSolanaStatus, submitCctpSolana, verifyCctpSolanaDestination, type CctpSolanaReview, type CctpSolanaPending,
} from './cctpSolana'
import { readCctpAttestation, type CctpAttestation, type CctpIntent, type CctpNetwork } from './cctpStatus'
import type { BridgeJournal } from './cctpJournal'
import type { DeskPayer } from './cctpDeskAccounts'

type Fee = { label: string; value: string }
export type BridgeReview =
  | { network: 'ethereum'; phase: 'approval' | 'burn' | 'receive'; fees: Fee[]; value: CctpEthereumReview; attestation: CctpAttestation | null }
  | { network: 'solana'; phase: 'burn' | 'receive'; fees: Fee[]; value: CctpSolanaReview; attestation: CctpAttestation | null }
export type BridgeSubmission =
  | { network: 'ethereum'; reference: string | null; value: CctpEthereumPending }
  | { network: 'solana'; reference: string; value: CctpSolanaPending }

export function definitelyNotSubmitted(reason: unknown) {
  return reason instanceof CctpUserRejectedError || reason instanceof CctpHandoffNotInvokedError
}

function ethereumRpc(signal: AbortSignal, getToken?: WalletRpcTokenGetter) {
  const request: typeof fetch = (url, init) => fetch(url, { ...init, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.any([signal, init?.signal ?? AbortSignal.timeout(12_000)]) })
  if (getToken) return createAlchemyFirstNativeRpc(getToken, request)
  return createNativeRpc({ evm: [window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://ethereum-rpc.publicnode.com'], solana: [] }, request)
}

function solanaRpc(getToken?: WalletRpcTokenGetter) {
  return getToken ? createAlchemyFirstNativeRpc(getToken) : undefined
}

export function bridgeMintRecipient(network: CctpNetwork, address: string) {
  return network === 'ethereum' ? address : cctpSolanaUsdcAta(address)
}

export async function checkBridgeDestination(intent: CctpIntent, payer: DeskPayer, signal: AbortSignal, getToken?: WalletRpcTokenGetter) {
  if (payer.chain !== intent.destinationNetwork) throw new Error('Choose a signer on the destination network.')
  await checkNativeWallet(payer.external, payer.address)
  if (payer.chain === 'ethereum') {
    const result = await readCctpEthereumDestinationReadiness(ethereumRpc(signal, getToken), intent, payer.address)
    return [{ label: 'Provisional destination gas budget', value: `${formatEther(result.provisionalFeeUnits)} ETH` }]
  }
  const result = await readCctpSolanaDestinationReadiness(intent, payer.address, signal, solanaRpc(getToken))
  return [
    { label: 'Estimated destination network fee', value: `${formatUnits(result.feeLamports, 9)} SOL` },
    { label: 'Estimated destination rent', value: `${formatUnits(result.rentLamports, 9)} SOL` },
  ]
}

export async function freshBridgeAttestation(saved: BridgeJournal, signal: AbortSignal, getToken?: WalletRpcTokenGetter) {
  const { intent, sourceReference, sourceMessage } = saved
  if (!sourceReference || !sourceMessage) throw new Error('A finalized source burn is required.')
  const source = intent.sourceNetwork === 'ethereum'
    ? await readCctpEthereumBurn(intent, sourceReference, ethereumRpc(signal, getToken))
    : await readCctpSolanaBurn(intent, sourceReference, signal, solanaRpc(getToken))
  if (source.sourceTransaction !== sourceReference || source.sourceMessage.toLowerCase() !== sourceMessage.toLowerCase()) {
    throw new Error('The finalized burn does not match the original saved reference.')
  }
  const proof = await readCctpAttestation(intent, sourceReference, source.sourceMessage, signal)
  if (proof && proof.sourceTransaction !== sourceReference) throw new Error('Circle returned an attestation for another burn.')
  return proof
}

export async function prepareBridgeStep(step: 'source' | 'receive', intent: CctpIntent, payer: DeskPayer,
  saved: BridgeJournal | null, signal: AbortSignal, getToken?: WalletRpcTokenGetter): Promise<BridgeReview> {
  const proof = step === 'receive' && saved ? await freshBridgeAttestation(saved, signal, getToken) : null
  if (step === 'receive' && !proof) throw new Error('The original burn is still awaiting Circle attestation.')
  if (payer.chain === 'ethereum') {
    const value = await reviewCctpEthereum({ rpc: ethereumRpc(signal, getToken), phase: proof ? 'receive' : 'source', payer: payer.address, intent, reviewDurationMs: 120_000,
      attestation: proof ?? undefined, readSolanaBurn: (original, reference) => readCctpSolanaBurn(original, reference, signal, solanaRpc(getToken)) })
    return { network: 'ethereum', phase: value.phase, value, attestation: proof, fees: [{ label: 'Maximum Ethereum network fee', value: `${formatEther(value.feeUnits)} ETH` }] }
  }
  const value = proof
    ? await prepareCctpSolanaReceive(intent, payer.address, proof, saved!.sourceMessage!, signal, ethereumRpc(signal, getToken), solanaRpc(getToken))
    : await prepareCctpSolanaBurn(intent, payer.address, signal, solanaRpc(getToken))
  return { network: 'solana', phase: proof ? 'receive' : 'burn', value, attestation: proof, fees: [
    { label: 'Solana network fee', value: `${formatUnits(value.feeLamports, 9)} SOL` },
    { label: 'Account rent', value: `${formatUnits(value.rentLamports, 9)} SOL` },
  ] }
}

export async function submitBridgeStep(review: BridgeReview, intent: CctpIntent, payer: DeskPayer, passphrase: string | undefined,
  persist: (submission: BridgeSubmission) => void, assertCurrent: () => void, signal: AbortSignal, getToken?: WalletRpcTokenGetter) {
  assertCurrent()
  if (review.network === 'ethereum') {
    const local = payer.local
    const external = payer.external
    const signer = local ? { kind: 'local' as const, sign: (tx: Parameters<typeof signNativeEvmTransaction>[2]) => signNativeEvmTransaction(local, passphrase, tx) }
      : external?.chain === 'evm' ? { kind: 'external' as const, provider: external.provider } : null
    if (!signer) throw new Error('Select the reviewed Ethereum signer.')
    await submitCctpEthereum({ rpc: ethereumRpc(signal, getToken), review: review.value, signer,
      persist: async value => persist({ network: 'ethereum', reference: value.reference, value }), isCurrent: () => { assertCurrent(); return true },
      readSolanaBurn: (original, reference) => readCctpSolanaBurn(original, reference, signal, solanaRpc(getToken)),
      refreshAttestation: (original, reference, sourceMessage) => readCctpAttestation(original, reference, sourceMessage, signal) })
    return
  }
  await submitCctpSolana(review.value, { ...payer, passphrase, assertCurrent, signal, intent,
    rpc: solanaRpc(getToken),
    onReference: value => persist({ network: 'solana', reference: value.signature, value }) })
}

export async function observeBridgeStep(saved: BridgeJournal, signal: AbortSignal, getToken?: WalletRpcTokenGetter): Promise<{
  status: 'pending' | 'failed' | 'finalized'; reference: string; sourceMessage?: string
}> {
  const submission = saved.submission
  if (!submission?.reference) throw new Error('Recover the original transaction reference first.')
  const expected = saved.phase === 'receive' ? saved.intent.destinationNetwork : saved.intent.sourceNetwork
  if (expected !== submission.network) throw new Error('Saved transaction network does not match this bridge step.')
  const reviewed = submission.network === 'ethereum' ? submission.value.review : submission.value
  if (reviewed.phase !== saved.phase ||
      Object.keys(saved.intent).some(key => saved.intent[key as keyof CctpIntent] !== reviewed.intent[key as keyof CctpIntent]) ||
      (saved.phase === 'receive' && reviewed.attestation?.sourceTransaction !== saved.sourceReference)) {
    throw new Error('The saved transaction does not match the original bridge step.')
  }
  if (submission.network === 'ethereum') {
    if (submission.value.reference !== submission.reference) throw new Error('The saved Ethereum hash changed.')
    const result = await observeCctpEthereum({ rpc: ethereumRpc(signal, getToken), pending: submission.value })
    if (result.status === 'unknown') throw new Error('Recover the original Ethereum hash first.')
    return { status: result.status, reference: submission.reference, sourceMessage: result.sourceMessage }
  }
  if (submission.value.signature !== submission.reference) throw new Error('The saved Solana signature changed.')
  const result = await readCctpSolanaStatus(submission.value, signal, solanaRpc(getToken))
  return { status: result.state, reference: submission.reference, sourceMessage: result.sourceMessage }
}

export async function recoverBridgeStep(saved: BridgeJournal, originalHash: string, signal: AbortSignal, getToken?: WalletRpcTokenGetter): Promise<BridgeSubmission> {
  if (saved.submission?.network !== 'ethereum' || saved.submission.reference) throw new Error('This transfer is already linked to its original transaction.')
  const value = await recoverCctpEthereum(ethereumRpc(signal, getToken), saved.submission.value, originalHash)
  return { network: 'ethereum', reference: value.reference, value }
}

export async function verifyExternalBridgeDelivery(saved: BridgeJournal, original: string, signal: AbortSignal, getToken?: WalletRpcTokenGetter) {
  const proof = await freshBridgeAttestation(saved, signal, getToken)
  if (!proof || !saved.sourceMessage) throw new Error('Circle has not attested the original burn.')
  if (saved.intent.destinationNetwork === 'ethereum') {
    const value = await readCctpEthereumDestinationReceipt(ethereumRpc(signal, getToken), saved.intent, proof, saved.sourceMessage, original)
    return { reference: value.reference, payer: value.payer, nonce: proof.nonce, receiveUnits: proof.receiveUnits }
  }
  const value = await verifyCctpSolanaDestination(saved.intent, proof, saved.sourceMessage, original, signal, solanaRpc(getToken))
  return { reference: value.signature, payer: value.payer, nonce: proof.nonce, receiveUnits: proof.receiveUnits }
}
