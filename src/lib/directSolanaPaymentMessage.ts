/** Turn preflight and recovery errors into a short action the payer can take. */
export function directSolanaPaymentMessage(reason: unknown) {
  const message = reason instanceof Error ? reason.message : ''
  if (/^(Enter a valid amount|Use up to \d+ decimal places|Enter an amount within the network limit)/.test(message)) return message
  if (/balance does not cover/i.test(message)) return 'This wallet does not have enough of the selected asset and SOL for the network cost.'
  if (/^Your token account is missing|^Your .* token account is missing/i.test(message))
    return 'The selected wallet does not have an active account for this token. Choose the wallet that holds it, then try again.'
  if (/^Merchant token account/i.test(message)) return 'This merchant cannot receive the selected token at that address. Check the address and try again.'
  if (/^PDAO fee token account/i.test(message)) return 'The PDAO fee destination is not ready for this token. No payment was sent; try again later.'
  if (/different from the paying wallet/i.test(message)) return 'Choose a recipient address different from your paying wallet.'
  if (/review expired/i.test(message)) return 'The payment review expired. Review the latest amount and fees again.'
  if (/wallet changed|details or wallet changed/i.test(message)) return 'The wallet or payment details changed. Review this payment again.'
  if (/Unlock this wallet once/.test(message)) return 'This wallet locked after review. Unlock it with its current passphrase, then approve the payment again.'
  if (/previous|outstanding|already being recovered|already starting/i.test(message)) return 'Resolve the earlier wallet transaction before starting another.'
  if (/cannot safely lock|does not support the lock/i.test(message)) return 'This browser cannot safely prevent two payments at once. Use a supported browser window.'
  if (/network rpc|mainnet rpc|solana rpc|could not estimate the network fee|could not return|invalid payment response|incomplete payment response/i.test(message))
    return 'Solana could not prepare the payment right now. Check your connection and try again. No payment was sent.'
  return 'We could not prepare a verified Solana payment. Check the selected wallet and its available balance, then try again. No payment was sent.'
}
