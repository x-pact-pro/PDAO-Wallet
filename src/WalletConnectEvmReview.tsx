import {
  walletConnectTokenAmount, walletConnectTransactionSummary, type WalletConnectEvmReview,
} from './lib/walletConnectTransaction'

export function WalletConnectEvmReviewDetails({ review, networkLabel }: {
  review: WalletConnectEvmReview
  networkLabel: string
}) {
  const summary = walletConnectTransactionSummary(review)
  const nft = summary.tokenKind === 'erc721'
  const fungible = summary.tokenKind === 'erc20'
  const tokenLabel = nft ? 'ERC-721' : fungible ? 'ERC-20-compatible' : 'Token'
  return <div className="wc-dapp-transaction-review">
    <b>Transaction review</b>
    <span>{review.to ? (summary.dataBytes ? 'Contract' : 'Recipient') : 'Contract creation'}: <bdi>{review.to ?? 'New contract'}</bdi></span>
    <span>Native amount: {summary.nativeValue} {summary.nativeSymbol}</span>
    <span>Network fee up to: {summary.maximumNetworkFee} {summary.nativeSymbol}</span>
    <strong>Maximum native debit: {summary.maximumDebit} {summary.nativeSymbol}</strong>
    {summary.erc20Transfer && <>
      <b>{tokenLabel} call: {summary.erc20Transfer.method}</b>
      <span>Token contract: <bdi>{summary.erc20Transfer.token}</bdi></span>
      {summary.erc20Transfer.sender && <span>Token sender: <bdi>{summary.erc20Transfer.sender}</bdi></span>}
      <span>Token recipient: <bdi>{summary.erc20Transfer.recipient}</bdi></span>
      {nft ? <span>Token ID: {summary.erc20Transfer.amountBaseUnits}</span> : <>
        <span>{fungible ? 'Token amount' : 'Raw amount / token ID'}: {fungible
          ? walletConnectTokenAmount(summary.erc20Transfer.amountBaseUnits, summary.erc20Transfer.decimals)
          : summary.erc20Transfer.amountBaseUnits}</span>
        {fungible && <span>Amount in base units: {summary.erc20Transfer.amountBaseUnits}</span>}
      </>}
    </>}
    {summary.approval && <>
      <b>{tokenLabel} call: approve</b>
      <span>Token contract: <bdi>{summary.approval.token}</bdi></span>
      <span>{nft ? 'Approved account' : 'Spender'}: <bdi>{summary.approval.spender}</bdi></span>
      {fungible ? <>
        <span>Spending allowance: {summary.approval.unlimited ? 'Unlimited' : walletConnectTokenAmount(summary.approval.amountBaseUnits, summary.approval.decimals)}</span>
        <span>Allowance in base units: {summary.approval.amountBaseUnits}</span>
      </> : <span>{nft ? 'Token ID' : 'Raw allowance / token ID'}: {summary.approval.amountBaseUnits}</span>}
    </>}
    {(summary.erc20Transfer || summary.approval) && !nft && !fungible && <span>Token standard or decimals unavailable; the raw argument is shown without assuming an amount or NFT ID.</span>}
    {summary.permit2Action && <span>Permit2 contract action. Review the token permissions and calldata before approving.</span>}
    {summary.dataBytes > 0 && <p>Contract actions can move tokens or change permissions in addition to the native amount shown above.</p>}
    <details><summary>Transaction details</summary>
      <div>Network: {networkLabel}</div>
      <div>Sending account: <bdi>{review.from}</bdi></div>
      <div>Nonce: {review.nonce.toString()} · gas limit: {summary.gasLimit}</div>
      <div>Maximum gas price: {summary.maxFeePerGasGwei} Gwei</div>
      {summary.accessListEntries > 0 && <div>Access-list entries: {summary.accessListEntries}</div>}
      <div>Data size: {summary.dataBytes} bytes · action code {summary.selector}</div>
      <pre className="wc-dapp-message">{review.data}</pre>
    </details>
  </div>
}
