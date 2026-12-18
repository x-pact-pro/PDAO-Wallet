/** Marks a wallet approval failure that happened before a payment was submitted. */
export class DirectSolanaWalletApprovalError extends Error {
  constructor() {
    super('The connected wallet could not complete this payment signature.')
    this.name = 'DirectSolanaWalletApprovalError'
  }
}
