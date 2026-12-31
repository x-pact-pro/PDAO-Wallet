import { readRpc, treasuryTokenAccount } from "./solana.mjs";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const U64_MAX = (1n << 64n) - 1n;
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;
const unavailable = () => Object.assign(new Error("Treasury account evidence is temporarily unavailable."),
  { statusCode: 503, code: "TREASURY_BALANCE_UNAVAILABLE" });

function readBalances(result, config) {
  if (!safeInteger(result?.context?.slot) || !Array.isArray(result?.value) || result.value.length !== 2)
    throw unavailable();
  const [native, token] = result.value;
  if (native !== null && (!native || native.owner !== SYSTEM_PROGRAM || native.executable !== false ||
      !safeInteger(native.lamports))) throw unavailable();
  const solLamports = native === null ? 0 : native.lamports;
  const balances = { balanceContext: { slot: result.context.slot, commitment: "finalized" },
    solLamports, solLamportsBaseUnits: String(solLamports) };
  // Only an explicit null from a successful account read proves absence.
  if (token === null) return { ...balances, usdc: null, usdcBalanceBaseUnits: "0", usdcStatus: "ATA_NOT_INITIALIZED" };
  const parsed = token?.data?.parsed, info = parsed?.info;
  if (token?.owner !== TOKEN_PROGRAM || token.executable !== false || token.data?.program !== "spl-token" ||
      parsed?.type !== "account" || info?.owner !== config.treasury || info.mint !== config.usdcMint ||
      !["initialized", "frozen"].includes(info.state) || info.tokenAmount?.decimals !== 6 ||
      typeof info.tokenAmount?.amount !== "string" || !/^(0|[1-9]\d{0,19})$/.test(info.tokenAmount.amount))
    throw unavailable();
  const amount = BigInt(info.tokenAmount.amount);
  if (amount > U64_MAX) throw unavailable();
  const fraction = (amount % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  const uiAmountString = `${amount / 1000000n}${fraction ? `.${fraction}` : ""}`;
  return { ...balances, usdcBalanceBaseUnits: amount.toString(),
    usdc: { amount: amount.toString(), decimals: 6, uiAmountString,
      // Compatibility display only; accounting consumers use the exact strings.
      uiAmount: amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(uiAmountString) : null },
    usdcStatus: info.state === "frozen" ? "FROZEN" : "ready" };
}

/** Read-only chain observation. It does not reconcile liabilities or authorize a conversion. */
export async function readTreasuryStatus(config, { minContextSlot } = {}) {
  try {
    if (minContextSlot !== undefined && !safeInteger(minContextSlot)) throw unavailable();
    const ata = await treasuryTokenAccount(config);
    // A single bank snapshot keeps native gas and token balance observations together.
    const accounts = await readRpc(config, "getMultipleAccounts", [[config.treasury, ata],
      { commitment: "finalized", encoding: "jsonParsed", ...(minContextSlot === undefined ? {} : { minContextSlot }) }]);
    const balances = readBalances(accounts.result, config);
    if (minContextSlot !== undefined && (!safeInteger(minContextSlot) || balances.balanceContext.slot < minContextSlot))
      throw unavailable();
    let recentSignatures = null;
    try {
      const activity = await readRpc(config, "getSignaturesForAddress", [ata,
        { limit: 10, commitment: "finalized", minContextSlot: balances.balanceContext.slot }]);
      if (!Array.isArray(activity.result) || activity.result.length > 10 || activity.result.some(item =>
        !item || !/^[1-9A-HJ-NP-Za-km-z]{64,128}$/.test(item.signature) || !safeInteger(item.slot) ||
        !Object.hasOwn(item, "err") || item.err !== null && typeof item.err !== "object" && typeof item.err !== "string" ||
        item.blockTime != null && !safeInteger(item.blockTime))) throw unavailable();
      recentSignatures = activity.result.map(item => ({ signature: item.signature, slot: item.slot,
        status: item.err === null ? "finalized" : "failed", blockTime: item.blockTime ?? null }));
    } catch {
      // History nodes can lag the balance bank (-32016). Keep the independently
      // verified balances, without inventing an empty or stale history result.
    }
    return {
      network: "solana:mainnet-beta", owner: config.treasury, usdcMint: config.usdcMint, usdcAta: ata,
      ...balances,
      recentSignatures, historyStatus: recentSignatures === null ? "unavailable" : "available",
      notifications: { telegram: config.telegramNotifications ? "configured" : "disabled",
        discord: config.discordNotifications ? "configured" : "disabled", custody: "receive-only" },
      observedAt: new Date().toISOString(),
    };
  } catch {
    // Provider exception bodies can contain endpoint credentials. Never reflect them.
    throw unavailable();
  }
}
