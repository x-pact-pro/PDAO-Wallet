import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { getAddress } from 'ethers'

export function parseEvmFeeRecipientConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.schema !== 'pdao-fee-recipient/v1') {
    throw new Error('The shared EVM fee-recipient configuration is invalid.')
  }
  if (typeof config.evmFeeRecipient !== 'string' || !config.evmFeeRecipient.trim()) {
    throw new Error('Set the single shared EVM fee recipient in config/fee-recipient.json before deployment.')
  }
  let recipient
  try {
    recipient = getAddress(config.evmFeeRecipient.trim())
  } catch {
    throw new Error('The shared EVM fee recipient is not a valid address.')
  }
  if (recipient === '0x0000000000000000000000000000000000000000') {
    throw new Error('The shared EVM fee recipient cannot be the zero address.')
  }
  return recipient
}

export function readEvmFeeRecipient(path) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('The shared EVM fee-recipient configuration is missing or invalid JSON.')
  }
  return parseEvmFeeRecipientConfig(config)
}

export function readExistingEvmDeploymentReceipts(outputDir, chainIds) {
  const receipts = []
  for (const chainId of chainIds) {
    const receiptPath = path.join(outputDir, `${chainId}.json`)
    if (!existsSync(receiptPath)) continue
    let receipt
    try {
      receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    } catch {
      throw new Error(`Existing EVM deployment receipt ${chainId}.json is invalid; refusing deployment.`)
    }
    if (!receipt || receipt.chainId !== chainId || typeof receipt.feeRecipient !== 'string') {
      throw new Error(`Existing EVM deployment receipt ${chainId}.json is incomplete; refusing deployment.`)
    }
    receipts.push(receipt)
  }
  return receipts
}

export function assertSharedEvmFeeRecipient(recipient, receipts) {
  const expected = parseEvmFeeRecipientConfig({ schema: 'pdao-fee-recipient/v1', evmFeeRecipient: recipient })
  for (const receipt of receipts) {
    let existing
    try {
      existing = getAddress(receipt.feeRecipient)
    } catch {
      throw new Error(`Existing EVM deployment receipt ${receipt.chainId} has an invalid fee recipient; refusing deployment.`)
    }
    if (existing !== expected) {
      throw new Error(`Shared EVM fee recipient differs from the existing deployment receipt on chain ${receipt.chainId}; refusing deployment.`)
    }
  }
  return expected
}

export function assertEvmFeeRecipientNotPaymentToken(recipient, paymentTokens) {
  const expected = parseEvmFeeRecipientConfig({ schema: 'pdao-fee-recipient/v1', evmFeeRecipient: recipient })
  if (!Array.isArray(paymentTokens)) throw new Error('The EVM payment-token allowlist is invalid.')
  for (const token of paymentTokens) {
    let normalized
    try { normalized = getAddress(token) }
    catch { throw new Error('The EVM payment-token allowlist contains an invalid address.') }
    if (normalized === expected) {
      throw new Error('The EVM fee recipient cannot be an allowlisted payment-token contract.')
    }
  }
  return expected
}
