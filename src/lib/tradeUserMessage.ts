export function tradeUserMessage(value: string) {
  if (/sign in|authentication required|unauthorized/i.test(value))
    return 'Sign in to your PDAO account, then review the swap again.'
  if (/compute price|compute unit|simulation|could not verify instruction|program error|blockhash/i.test(value))
    return 'We couldn’t prepare this swap safely. Refresh the quote and try again.'
  if (/insufficient funds|too little SOL|InsufficientFunds/i.test(value))
    return 'Your wallet may not have enough tokens or SOL for this swap and its network fee.'
  if (/price floor|fell below your minimum|Jupiter 6001|minimum output|slippage/i.test(value))
    return 'The price moved beyond your protection limit. Refresh the quote to continue.'
  if (/declined|rejected by user|user rejected/i.test(value)) return 'Your wallet declined the swap.'
  if (/timeout|network|fetch|429|503|unavailable/i.test(value))
    return 'The swap service did not respond. Check your connection and request a fresh quote.'
  return 'We couldn’t complete this step. Review your wallet and try again.'
}
