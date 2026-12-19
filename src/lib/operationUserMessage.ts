export function exchangeRequestUserMessage(value: string) {
  if (/timeout|network|fetch|429|502|503|unavailable/i.test(value))
    return 'This service is temporarily unavailable. Check the saved request again shortly.'
  if (/expired/i.test(value)) return 'This service quote expired. Request a fresh quote before continuing.'
  if (/payer|wallet|sign/i.test(value)) return 'Choose the original wallet and review the request again.'
  if (/pending|uncertain|proof|already submitted/i.test(value))
    return 'This service request may still be processing. Refresh its status before trying again.'
  if (/seller.*checkout|privatepay|protected checkout/i.test(value))
    return 'This protected checkout is temporarily unavailable. Check the saved request again shortly.'
  if (/input|schema|required field|invalid/i.test(value)) return 'Check the service information and try again.'
  return 'We couldn’t complete this service request. Refresh its status before trying again.'
}

export function delegatedTradeUserMessage(value: string) {
  if (/declined|rejected by user/i.test(value)) return 'Your wallet declined this trading request.'
  if (/insufficient funds|not enough/i.test(value)) return 'Your wallet may not have enough funds for this trade and its network fee.'
  if (/unlock this pdao wallet/i.test(value)) return 'Unlock this PDAO wallet in Wallets first. Local signing will use that unlock session without asking for another password.'
  if (/local wallet changed/i.test(value)) return 'The local wallet changed. Review the trading approval again.'
  if (/dedicated trading wallet|source wallet/i.test(value)) return 'Connect the dedicated trading wallet with Solana message signing, then review this request again.'
  if (/owner wallet|connect.*wallet|wallet.*connect/i.test(value)) return 'Connect the listed owner wallet and review this request again.'
  if (/expired|slippage|minimum output|price moved/i.test(value)) return 'The quote changed. Refresh it and review the updated terms.'
  if (/sign in|authentication required|unauthorized|forbidden/i.test(value)) return 'Sign in to your PDAO account, then review this request again.'
  return 'We couldn’t complete this trading step. Check the saved mandate before trying again.'
}

export function bridgeUserMessage(value: string) {
  if (/order id/i.test(value)) return 'Enter the complete order ID from deBridge.'
  if (/recipient|address/i.test(value)) return 'Check the receiving address and try again.'
  if (/amount|decimal/i.test(value)) return 'Enter a valid amount and request a fresh estimate.'
  if (/declined|rejected by user/i.test(value)) return 'Your wallet declined the request.'
  if (/expired|slippage|minimum/i.test(value)) return 'The estimate changed. Request a fresh estimate before continuing.'
  if (/timeout|network|fetch|429|502|503|unavailable/i.test(value)) return 'The bridge service did not respond. Check your connection and try again.'
  return 'We couldn’t prepare this route safely. Check the amount and addresses, then try again.'
}
