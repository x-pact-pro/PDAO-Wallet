import { readFileSync } from 'node:fs'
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
