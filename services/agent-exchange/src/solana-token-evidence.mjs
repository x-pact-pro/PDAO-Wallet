const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MAX_U64 = (1n << 64n) - 1n;

function distributionAmount(value) {
  // Legacy batch quotes persist DynamoDB numbers. Accept them only while exact;
  // all comparisons and sums below still use integer arithmetic.
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value)) return null;
  const amount = BigInt(value);
  return amount <= MAX_U64 ? amount : null;
}

function tokenAmount(balance, quote) {
  if (balance?.mint !== quote.mint || balance.owner !== quote.treasuryOwner ||
      balance.programId !== TOKEN_PROGRAM || balance.uiTokenAmount?.decimals !== 6)
    return null;
  const amount = balance.uiTokenAmount.amount;
  if (typeof amount !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(amount)) return null;
  const atomic = BigInt(amount);
  return atomic <= MAX_U64 ? atomic : null;
}

/** Historical receipt evidence, not evidence of the treasury's current spendable balance. */
export function historicalTreasuryCredit(tx, quote, expected) {
  const keys = tx.transaction?.message?.accountKeys;
  const meta = tx.meta;
  if (!Array.isArray(keys) || !meta || meta.err !== null ||
      !Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) return false;
  const indices = keys.flatMap((key, index) =>
    (typeof key === "string" ? key : key?.pubkey) === quote.treasuryTokenAccount ? [index] : []);
  if (indices.length !== 1) return false;
  const index = indices[0];
  const before = meta.preTokenBalances.filter(balance => balance?.accountIndex === index);
  const after = meta.postTokenBalances.filter(balance => balance?.accountIndex === index);
  if (before.length > 1 || after.length !== 1) return false;
  const pre = before.length === 1 ? tokenAmount(before[0], quote)
    : meta.preBalances?.[index] === 0 ? 0n : null;
  const post = tokenAmount(after[0], quote);
  if (pre === null || post === null) return false;
  let required = expected;
  if (Array.isArray(quote.distribution)) {
    if (!quote.distribution.length) return false;
    let total = 0n;
    required = 0n;
    for (const item of quote.distribution) {
      if (!item || typeof item.destination !== "string" || !item.destination ||
          item.mint != null && item.mint !== quote.mint) return false;
      const amount = distributionAmount(item.amountAtomic);
      if (amount === null) return false;
      total += amount;
      if (total > MAX_U64) return false;
      if (item.destination === quote.treasuryTokenAccount) required += amount;
    }
    if (total !== expected) return false;
  }
  return required > 0n && post - pre >= required;
}
