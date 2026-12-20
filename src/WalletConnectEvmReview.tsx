import {
  walletConnectTokenAmount, walletConnectTransactionSummary, type WalletConnectEvmReview,
} from './lib/walletConnectTransaction'

export function WalletConnectEvmReviewDetails({ review, networkLabel }: {
  review: WalletConnectEvmReview
  networkLabel: string
}) {
  const summary = walletConnectTransactionSummary(review)
  return <div className="wc-dapp-transaction-review">
    <b>Transaction review</b>
    <span>{review.to ? (summary.dataBytes ? 'Contract' : 'Recipient') : 'Contract creation'}: <bdi>{review.to ?? 'New contract'}</bdi></span>
    <span>Native amount: {summary.nativeValue} {summary.nativeSymbol}</span>
    <span>Network fee up to: {summary.maximumNetworkFee} {summary.nativeSymbol}</span>
    <strong>Maximum native debit: {summary.maximumDebit} {summary.nativeSymbol}</strong>
    {summary.erc20Transfer && <>
      <b>ERC-20 call: {summary.erc20Transfer.method}</b>
      <span>Token contract: <bdi>{summary.erc20Transfer.token}</bdi></span>
      {summary.erc20Transfer.sender && <span>Token sender: <bdi>{summary.erc20Transfer.sender}</bdi></span>}
      <span>Token recipient: <bdi>{summary.erc20Transfer.recipient}</bdi></span>
      <span>Token amount: {walletConnectTokenAmount(summary.erc20Transfer.amountBaseUnits, summary.erc20Transfer.decimals)}</span>
      <span>Amount in base units: {summary.erc20Transfer.amountBaseUnits}</span>
    </>}
    {summary.approval && <>
      <b>ERC-20 call: approve</b>
      <span>Token contract: <bdi>{summary.approval.token}</bdi></span>
      <span>Spender: <bdi>{summary.approval.spender}</bdi></span>
      <span>Spending allowance: {summary.approval.unlimited ? 'Unlimited' : walletConnectTokenAmount(summary.approval.amountBaseUnits, summary.approval.decimals)}</span>
      <span>Allowance in base units: {summary.approval.amountBaseUnits}</span>
    </>}
    {summary.permit2Action && <span>Permit2 contract action. Review the token permissions and calldata before approving.</span>}
    {summary.dataBytes > 0 && <p>Contract actions can move tokens or change permissions in addition to the native amount shown above.</p>}
    <details><summary>Transaction details</summary>
      <span>Network: {networkLabel}</span>
      <span>Sending account: <bdi>{review.from}</bdi></span>
      <span>Nonce: {review.nonce.toString()} · gas limit: {summary.gasLimit}</span>
      <span>Maximum gas price: {summary.maxFeePerGasGwei} Gwei</span>
      {summary.accessListEntries > 0 && <span>Access-list entries: {summary.accessListEntries}</span>}
      <span>Data size: {summary.dataBytes} bytes · action code {summary.selector}</span>
      <pre className="wc-dapp-message">{review.data}</pre>
    </details>
  </div>
}
