/** Marks a wallet approval failure that happened before a payment was submitted. */
export class DirectSolanaWalletApprovalError extends Error {
  constructor() {
    super('The connected wallet could not complete this payment signature.')
    this.name = 'DirectSolanaWalletApprovalError'
  }
}

/** A wallet returned a transaction or signature that cannot be safely submitted. */
export class DirectSolanaPaymentIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DirectSolanaPaymentIntegrityError'
  }
}

/** Wallet Standard's request-rejected code, plus widely used provider equivalents. */
export function isDirectSolanaWalletApprovalRejection(reason: unknown) {
  if (!reason || typeof reason !== 'object') return false
  const error = reason as { code?: unknown; context?: { __code?: unknown }; message?: unknown }
  const code = error.code ?? error.context?.__code
  if (code === 4001000 || code === 4001 || code === '4001000' || code === '4001') return true
  return typeof error.message === 'string' && /user (?:rejected|declined|cancelled|canceled)|request (?:was )?rejected|approval (?:was )?rejected/i.test(error.message)
}
