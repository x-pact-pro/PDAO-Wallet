import { DirectSolanaPaymentIntegrityError, DirectSolanaWalletApprovalError } from './directSolanaPaymentErrors'

/** Turn preflight and recovery errors into a short action the payer can take. */
export function directSolanaPaymentMessage(reason: unknown) {
  const message = reason instanceof Error ? reason.message : ''
  if (/^(Enter a valid amount|Use up to \d+ decimal places|Enter an amount within the network limit)/.test(message)) return message
  if (reason instanceof DirectSolanaWalletApprovalError)
    return 'The wallet could not complete this payment signature. Check the wallet request and approve it again if you still want to pay. No payment was sent.'
  if (reason instanceof DirectSolanaPaymentIntegrityError)
    return 'The wallet returned a payment that differs from the reviewed transaction. No payment was sent. Prepare and review the payment again before approving.'
  if (/^Your SOL balance does not cover the amount, 10% fee, and network fee\./i.test(message))
    return 'This payment needs more SOL for the amount, 10% PDAO fee, and network fee. Lower the amount or add SOL, then review it again.'
  if (/^Your SOL balance does not cover the network fee and token-account rent\./i.test(message))
    return 'Add SOL to cover the network fee and one-time token-account setup, then review the payment again.'
  if (/^Your (?:USDC|USDT) balance does not cover the payment and 10% fee\./i.test(message))
    return 'The selected token balance is too low for the payment and 10% fee. Lower the amount or add that token.'
  if (/balance does not cover/i.test(message))
    return 'The payment needs more funds for its amount or setup costs. Review the amount and fee, or add the required token or SOL.'
  if (/^Your(?: .*?)? token account is missing, frozen, or does not match/i.test(message))
    return 'This wallet’s account for the selected token is unavailable or linked to a different token. Check the token, or choose a wallet with an active account for it.'
  if (/^Merchant token account/i.test(message)) return 'This merchant cannot receive the selected token from that account. Check the recipient address or choose another merchant address.'
  if (/^PDAO fee token account/i.test(message)) return 'The PDAO fee destination is not ready for this token. No payment was sent; try again later.'
  if (/different from the paying wallet/i.test(message)) return 'Choose a recipient address different from your paying wallet.'
  if (/review expired/i.test(message)) return 'The payment review expired. Review the latest amount and fees again.'
  if (/^(?:Payment details or wallet changed|The local wallet changed)\./i.test(message)) return 'The selected wallet or payment details changed. Select the wallet again and review the payment.'
  if (/wallet changed (?:the transaction|the merchant payment|another signer)|wallet returned an invalid (?:payment transaction|payment approval|payment signature|signature for the selected account)|invalid signature for the selected account|prepared solana transaction contains an invalid signature|changed another signer/i.test(message))
    return 'The wallet returned a payment that differs from the reviewed transaction. No payment was sent. Prepare and review the payment again before approving.'
  if (/Unlock this wallet once|passphrase did not unlock this wallet/i.test(message)) return 'This wallet locked after review or the passphrase did not unlock it. Unlock it with the current passphrase, then review the payment again.'
  if (/previous|outstanding|already being recovered|already starting/i.test(message)) return 'Resolve the earlier wallet transaction before starting another.'
  if (/cannot safely lock|does not support the lock/i.test(message)) return 'This browser cannot safely prevent two payments at once. Use a supported browser window.'
  if (/^(?:network rpc|mainnet rpc|solana rpc|invalid network rpc response|the solana rpc is not on mainnet|unexpected network response|solana (?:returned|did not return|could not)|this token account is not|the selected stablecoin mint is not|the official token precision does not)/i.test(message))
    return 'Solana could not verify the payment details or prepare the transaction. Check your connection and selected token, then try again. No payment was sent.'
  return 'We could not verify the payment details. Check the amount, selected token, and recipient, then try again. No payment was sent.'
}
