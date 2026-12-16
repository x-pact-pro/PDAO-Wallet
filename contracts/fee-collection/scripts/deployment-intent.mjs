import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAddress, getCreateAddress, keccak256, Transaction } from 'ethers'

export function buildDeploymentConfirmation({ chainId, deployer, nonce, initCode }) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error('Deployment confirmation requires a valid chain ID and deployer nonce.')
  }
  const predictedAddress = getCreateAddress({ from: getAddress(deployer), nonce })
  const initCodeHash = keccak256(initCode)
  return {
    predictedAddress,
    initCodeHash,
    phrase: `DEPLOY:${chainId}:${predictedAddress}:${initCodeHash.slice(2, 14)}`,
  }
}

export function assertDeploymentConfirmation(typed, expected) {
  if (typeof expected !== 'string' || typed !== expected) {
    throw new Error('Final deployment confirmation did not match; no transaction was signed or sent.')
  }
}

export function buildPreparedDeploymentReceipt({
  chain,
  chainId,
  deployer,
  feeRecipient,
  allowedTokens,
  allowlistSha256,
  expectedInitCode,
  rawTransaction,
  deployedAt = new Date().toISOString(),
}) {
  let transaction
  try { transaction = Transaction.from(rawTransaction) }
  catch { throw new Error('Signed deployment transaction is invalid.') }
  const normalizedDeployer = getAddress(deployer)
  const normalizedRecipient = getAddress(feeRecipient)
  if (!transaction.from || getAddress(transaction.from) !== normalizedDeployer ||
      transaction.to !== null || transaction.chainId !== BigInt(chainId) ||
      transaction.value !== 0n || transaction.data.toLowerCase() !== expectedInitCode.toLowerCase()) {
    throw new Error('Signed deployment transaction does not match the reviewed deployer, chain, value, and contract configuration.')
  }
  if (!Array.isArray(allowedTokens) || allowedTokens.length > 32) {
    throw new Error('Deployment token allowlist is invalid.')
  }
  const address = getCreateAddress({ from: normalizedDeployer, nonce: transaction.nonce })
  if (address === normalizedRecipient) throw new Error('The fee recipient cannot be the predicted router address.')
  return {
    schema: 'pdao-direct-payment-router-deployment/v1',
    contract: 'PdaoDirectPaymentRouter',
    chain,
    chainId,
    address,
    deployer: normalizedDeployer,
    nonce: transaction.nonce,
    feeRecipient: normalizedRecipient,
    feeBps: 1_000,
    allowedTokens,
    allowlistSha256,
    deploymentTxHash: transaction.hash,
    rawTransaction,
    verification: 'pending',
    deploymentStatus: 'prepared',
    deployedAt,
  }
}

export function validatePreparedDeploymentReceipt(receipt, { chain, chainId, expectedInitCode }) {
  if (!receipt || receipt.chain !== chain || receipt.chainId !== chainId ||
      receipt.contract !== 'PdaoDirectPaymentRouter' || receipt.schema !== 'pdao-direct-payment-router-deployment/v1' ||
      typeof receipt.rawTransaction !== 'string' || typeof receipt.deploymentTxHash !== 'string') {
    throw new Error('Prepared deployment receipt is incomplete or targets a different chain.')
  }
  let transaction
  try { transaction = Transaction.from(receipt.rawTransaction) }
  catch { throw new Error('Prepared deployment receipt contains an invalid signed transaction.') }
  if (!transaction.from || getAddress(transaction.from) !== getAddress(receipt.deployer) ||
      transaction.to !== null || transaction.chainId !== BigInt(chainId) || transaction.value !== 0n ||
      transaction.hash !== receipt.deploymentTxHash || transaction.data.toLowerCase() !== expectedInitCode.toLowerCase() ||
      getCreateAddress({ from: transaction.from, nonce: transaction.nonce }) !== getAddress(receipt.address) ||
      transaction.nonce !== receipt.nonce) {
    throw new Error('Prepared deployment transaction failed its integrity checks.')
  }
  return transaction
}

export function writePrivateDeploymentReceipt(receiptPath, receipt, { create = false } = {}) {
  const directory = path.dirname(receiptPath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const tempPath = `${receiptPath}.${process.pid}.${Date.now()}.tmp`
  try {
    const descriptor = openSync(tempPath, 'wx', 0o600)
    try {
      writeFileSync(descriptor, `${JSON.stringify(receipt, null, 2)}\n`)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    if (create) {
      // A hard link creates the final name atomically without replacing an older intent.
      linkSync(tempPath, receiptPath)
      chmodSync(receiptPath, 0o600)
      unlinkSync(tempPath)
    } else {
      renameSync(tempPath, receiptPath)
      chmodSync(receiptPath, 0o600)
    }
    const directoryDescriptor = openSync(directory, 'r')
    try { fsyncSync(directoryDescriptor) }
    finally { closeSync(directoryDescriptor) }
  } finally {
    try { unlinkSync(tempPath) } catch {}
  }
}
