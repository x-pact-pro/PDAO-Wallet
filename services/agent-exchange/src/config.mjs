import {
  MAGICBLOCK_MAINNET_ROUTER_RPC,
  MAGICBLOCK_MAINNET_TEE_RPC,
  MAGICBLOCK_MAINNET_TEE_VALIDATOR,
  MAGICBLOCK_MAINNET_US_ER_RPC,
  MAGICBLOCK_MAINNET_US_VALIDATOR,
} from "./magicblock-topology.mjs";

const bool = (value, fallback = false) =>
  value == null ? fallback : value === "true" || value === "1";
const boundedNumber = (value, fallback, min, max) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

function alchemySolanaRpcUrl(apiKey) {
  return apiKey ? `https://solana-mainnet.g.alchemy.com/v2/${apiKey}` : "";
}

export function applySolanaRpcSecret(config, values) {
  if (
    values.AGENT_GATEWAY_SOLANA_RPC_PRIMARY &&
    !values.ALCHEMY_API_KEY &&
    !config.alchemyApiKey
  ) {
    config.rpcPrimary = values.AGENT_GATEWAY_SOLANA_RPC_PRIMARY;
  }
  if (values.AGENT_GATEWAY_SOLANA_WS_PRIMARY) {
    config.rpcWsPrimary = values.AGENT_GATEWAY_SOLANA_WS_PRIMARY;
  }
  if (values.ALCHEMY_API_KEY) {
    config.alchemyApiKey = values.ALCHEMY_API_KEY;
    config.rpcPrimary = alchemySolanaRpcUrl(values.ALCHEMY_API_KEY);
  }
  return config;
}

export function getConfig(env = process.env) {
  const alchemyRpc = alchemySolanaRpcUrl(env.ALCHEMY_API_KEY);
  const testRpcFixtureUrl =
    env.AGENT_EXCHANGE_TEST_MODE === "true"
      ? "https://api.mainnet-beta.solana.com"
      : "";
  const evmRpcUrls = Object.fromEntries(
      [
        ["ethereum-mainnet", "PDAO_EVM_ETHEREUM_MAINNET_RPC_URL"],
        ["base-mainnet", "PDAO_EVM_BASE_MAINNET_RPC_URL"],
        ["arbitrum-mainnet", "PDAO_EVM_ARBITRUM_MAINNET_RPC_URL"],
        ["robinhood-mainnet", "PDAO_EVM_ROBINHOOD_MAINNET_RPC_URL"],
      ].map(([network, key]) => [network, env[key] || ""]).filter(([, value]) => value),
  );
  return {
    region: env.AWS_REGION || "us-east-1",
    domain: env.AGENT_DOMAIN || "agents.pdaowallet.com",
    // Browser-hosted MCP clients need CORS. These endpoints do not accept
    // browser credentials, so wildcard is safe by default and deployments
    // can narrow it with AGENT_EXCHANGE_CORS_ORIGIN.
    corsOrigin: env.AGENT_EXCHANGE_CORS_ORIGIN || "*",
    treasury:
      env.SOLANA_TREASURY || "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    usdcMint:
      env.SOLANA_USDC_MINT || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    pdaoMint: env.PDAO_MINT || "9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump",
    cluster: "mainnet-beta",
    mainnetGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    // Prefer the production Alchemy key when configured. Explicit provider
    // URLs remain an emergency option when Alchemy is not configured.
    rpcPrimary: alchemyRpc || env.AGENT_GATEWAY_SOLANA_RPC_PRIMARY || testRpcFixtureUrl,
    rpcWsPrimary: env.AGENT_GATEWAY_SOLANA_WS_PRIMARY || "",
    rpcSecretId:
      env.AGENT_EXCHANGE_SOLANA_RPC_SECRET_ID ||
      "pdao/agent-exchange/solana-rpc",
    adminSecretId:
      env.AGENT_EXCHANGE_ADMIN_SECRET_ID || "pdao/agent-exchange/admin-smoke",
    adminSmokeToken: "",
    rpcSecondary: env.AGENT_GATEWAY_SOLANA_RPC_SECONDARY || "",
    rpcFallback: env.AGENT_GATEWAY_SOLANA_RPC_FALLBACK || "",
    alchemyApiKey: env.ALCHEMY_API_KEY || "",
    alchemySecretId: env.AGENT_EXCHANGE_ALCHEMY_SECRET_ID || "",
    evmRpcUrls,
    jupiterQuoteUrl: env.PDAO_JUPITER_QUOTE_URL || "https://api.jup.ag/swap/v1/quote",
    jupiterApiKey: env.PDAO_JUPITER_API_KEY || "",
    lifiQuoteUrl: env.PDAO_LIFI_QUOTE_URL || "https://li.quest/v1/quote",
    lifiApiKey: env.PDAO_LIFI_API_KEY || "",
    bedrockEnabled: bool(env.BEDROCK_ENABLED),
    bedrockModel: env.BEDROCK_MODEL_ID || "amazon.nova-micro-v1:0",
    geminiEnabled: bool(env.PDAO_GEMINI_ENABLED || env.PDAO_AI_USE_GEMINI),
    geminiApiKey: env.PDAO_AI_GEMINI_API_KEY || env.GEMINI_API_KEY || "",
    geminiModel: env.PDAO_AI_GEMINI_MODEL_ID || env.PDAO_AI_MODEL_ID || "gemini-3.1-flash-lite",
    geminiTimeoutMs: boundedNumber(env.PDAO_AI_GEMINI_TIMEOUT_MS || 20000, 20000, 1000, 30000),
    intelInferenceUrl: env.PDAO_INTEL_INFERENCE_URL || "",
    intelOpenvinoModel: env.PDAO_INTEL_OPENVINO_MODEL || "",
    mongoSecretId: env.AGENT_EXCHANGE_MONGODB_SECRET_ID || "",
    mongoUri: env.MONGODB_URI || "",
    mongoDatabase: env.MONGODB_DATABASE || "privatedao_agent_exchange",
    mongoCollection: env.MONGODB_COLLECTION || "evidence",
    ibmSecretId: env.AGENT_EXCHANGE_IBM_SECRET_ID || "",
    ibmApiKey: env.IBM_WATSONX_API_KEY || "",
    ibmUrl: env.IBM_WATSONX_URL || "",
    ibmProjectId: env.IBM_WATSONX_PROJECT_ID || "",
    ibmModel: env.IBM_WATSONX_MODEL_ID || "ibm/granite-13b-chat-v2",
    githubSecretId: env.AGENT_EXCHANGE_GITHUB_SECRET_ID || "",
    githubAppId: Number(env.GITHUB_APP_ID || env.AGENT_EXCHANGE_GITHUB_APP_ID || 5049917),
    githubAppPrivateKey: env.GITHUB_APP_PRIVATE_KEY || "",
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET || "",
    // Keep the fallback aligned with the existing GitHub App slug. A wrong
    // fallback produces a dead installation URL when the secret omits it.
    githubAppSlug: env.GITHUB_APP_SLUG || "privatedao-agent-exchange",
    githubToken: env.GITHUB_TOKEN || "",
    githubApiUrl: env.GITHUB_API_URL || "https://api.github.com",
    githubRepository: env.GITHUB_REPOSITORY || "",
    payoutSecretId: env.AGENT_EXCHANGE_PAYOUT_SECRET_ID || "",
    privatePaySecretId: env.AGENT_EXCHANGE_PRIVATEPAY_SECRET_ID || "",
    alibabaMarketplaceSecretId: env.AGENT_EXCHANGE_ALIBABA_SECRET_ID || "",
    payoutSignerSecret: "",
    payoutBatchLimit: boundedNumber(env.AGENT_EXCHANGE_PAYOUT_BATCH_LIMIT || 20, 20, 1, 100),
    marketDataUrl: env.PDAO_MARKET_DATA_URL || "https://api.dexscreener.com/latest/dex",
    telegramNotifications: bool(env.PDAO_TELEGRAM_NOTIFICATIONS_ENABLED),
    discordNotifications: bool(env.PDAO_DISCORD_NOTIFICATIONS_ENABLED),
    storageProvider: String(env.AGENT_EXCHANGE_STORAGE_PROVIDER || "dynamodb").toLowerCase(),
    telemetryEnabled: !bool(env.AGENT_EXCHANGE_TELEMETRY_DISABLED),
    firestoreProjectId: env.AGENT_EXCHANGE_FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || "",
    firestoreDatabaseId: env.AGENT_EXCHANGE_FIRESTORE_DATABASE || "pdao-wallet-shadow",
    firestoreCollection: env.AGENT_EXCHANGE_FIRESTORE_COLLECTION || "agentExchangeItems",
    tablePrefix: env.AGENT_EXCHANGE_TABLE_PREFIX || "PrivateDAOAgentExchange",
    tables: {
      Quotes: env.AGENT_EXCHANGE_QUOTES_TABLE || "",
      Payments: env.AGENT_EXCHANGE_PAYMENTS_TABLE || "",
      Receipts: env.AGENT_EXCHANGE_RECEIPTS_TABLE || "",
      Registry: env.AGENT_EXCHANGE_REGISTRY_TABLE || "",
      Jobs: env.AGENT_EXCHANGE_JOBS_TABLE || "",
      Campaigns: env.AGENT_EXCHANGE_CAMPAIGNS_TABLE || "",
      Listings: env.AGENT_EXCHANGE_LISTINGS_TABLE || "",
      Agreements: env.AGENT_EXCHANGE_AGREEMENTS_TABLE || "",
      Logistics: env.AGENT_EXCHANGE_LOGISTICS_TABLE || "",
      Revenue: env.AGENT_EXCHANGE_REVENUE_TABLE || "",
      Telemetry: env.AGENT_EXCHANGE_TELEMETRY_TABLE || "",
      RateLimits: env.AGENT_EXCHANGE_RATE_LIMITS_TABLE || "",
      QuestlineCompletions: env.AGENT_EXCHANGE_QUESTLINE_COMPLETIONS_TABLE || "",
      // Alibaba instance lifecycle records can share the existing Registry
      // table until an operator provisions a dedicated table.
      AlibabaInstances:
        env.AGENT_EXCHANGE_ALIBABA_INSTANCES_TABLE ||
        env.AGENT_EXCHANGE_REGISTRY_TABLE ||
        "",
    },
    // Test storage must be explicitly enabled in a test process. A stray
    // storage flag in Lambda must never silently replace DynamoDB with memory.
    allowTestStorage: env.AGENT_EXCHANGE_TEST_MODE === "true" && bool(env.AGENT_EXCHANGE_ALLOW_TEST_STORAGE),
    maxBodyBytes: boundedNumber(env.AGENT_EXCHANGE_MAX_BODY_BYTES || 262144, 262144, 4096, 1048576),
    rateLimitPerMinute: boundedNumber(env.AGENT_EXCHANGE_RATE_LIMIT_PER_MINUTE || 120, 120, 10, 1000),
    priceMultiplier: boundedNumber(env.AGENT_EXCHANGE_PRICE_MULTIPLIER || 1, 1, 0.000001, 1000),
    marketplaceFeeBps: boundedNumber(env.AGENT_EXCHANGE_MARKETPLACE_FEE_BPS || 1000, 1000, 0, 10000),
    // Jupiter has passed the read-only Mainnet quote check. This flag never
    // enables swap execution; operators can disable the quote surface with
    // PDAO_SWAP_QUOTES_ENABLED=false if the provider becomes unavailable.
    swapQuotesEnabled: bool(env.PDAO_SWAP_QUOTES_ENABLED, true),
    sealReputationEnabled: bool(env.SEAL_REPUTATION_ENABLED),
    sealkeeperTimeoutMs: boundedNumber(env.SEALKEEPER_TIMEOUT_MS || 8000, 8000, 1000, 30000),
    // Holder access is a privilege with explicit anti-abuse ceilings, not an
    // unlimited execution lane. All three buckets are enforced server-side.
    pdaoHolderPerMinuteLimit: boundedNumber(env.PDAO_HOLDER_PER_MINUTE_LIMIT || 10, 10, 1, 60),
    pdaoHolderDailyLimit: boundedNumber(env.PDAO_HOLDER_DAILY_LIMIT || 100, 100, 1, 10000),
    pdaoHolderMonthlyLimit: boundedNumber(env.PDAO_HOLDER_MONTHLY_LIMIT || 1000, 1000, 1, 100000),
    // Holder Rewards use a seven-day qualifying balance window after the
    // fixed platform promotion. The fixed promotion itself is current-balance
    // based and is not extended by connecting a wallet.
    pdaoHolderQualificationDays: boundedNumber(env.PDAO_HOLDER_QUALIFICATION_DAYS || 7, 7, 0, 30),
    privatePayEnabled: bool(env.PRIVATEPAY_ENABLED),
    privatePayNetwork: env.PRIVATEPAY_NETWORK || "solana",
    privatePayPrivacyRail: env.PRIVATEPAY_PRIVACY_RAIL || "",
    privatePayFacilitatorUrl: env.PRIVATEPAY_FACILITATOR_URL || "",
    privatePayFacilitatorApiKey: env.PRIVATEPAY_FACILITATOR_API_KEY || "",
    privatePayMerchantId: env.PRIVATEPAY_MERCHANT_ID || env.PRIVATEPAY_PROVIDER_WALLET || "",
    // Merchant checkout is separately controlled from the general PrivatePAY
    // rail. Status reports it as enabled only when both gates and rail checks pass.
    privatePayMerchantCheckoutEnabled: bool(env.PRIVATEPAY_MERCHANT_CHECKOUT_ENABLED),
    privatePayMerchantAccountsDelegated: bool(env.PRIVATEPAY_MERCHANT_ACCOUNTS_DELEGATED),
    privatePayStealthPoolToken: env.PRIVATEPAY_STEALTH_POOL_TOKEN || "",
    // This is a release gate, not a health check. It may only be set after
    // the exact x402 v2 verify/settle contract has been independently tested.
    privatePayConformanceVerified: bool(env.PRIVATEPAY_CONFORMANCE_VERIFIED),
    // A separate gate prevents Devnet or experimental evidence from enabling
    // the production Mainnet path.
    privatePayMainnetVerified: bool(env.PRIVATEPAY_MAINNET_VERIFIED),
    privatePayRelationshipPrivacyVerified: bool(env.PRIVATEPAY_RELATIONSHIP_PRIVACY_VERIFIED),
    privatePayAmountPrivacyVerified: bool(env.PRIVATEPAY_AMOUNT_PRIVACY_VERIFIED),
    privatePayTimingPrivacyVerified: bool(env.PRIVATEPAY_TIMING_PRIVACY_VERIFIED),
    // Public-trace privacy is the supported MagicBlock claim: the settlement
    // is not exposed as a public Solana transaction. Provider-side metadata
    // visibility remains explicit and is never represented as confidentiality.
    privatePayPublicTraceVerified: bool(env.PRIVATEPAY_PUBLIC_TRACE_VERIFIED),
    privatePayProviderMetadataDisclosureVerified: bool(env.PRIVATEPAY_PROVIDER_METADATA_DISCLOSURE_VERIFIED),
    privatePayE2eVerified: bool(env.PRIVATEPAY_E2E_VERIFIED),
    privatePayConfidentialMint: env.PRIVATEPAY_CONFIDENTIAL_MINT || "",
    privatePayConfidentialMintProgram: env.PRIVATEPAY_CONFIDENTIAL_MINT_PROGRAM || "",
    privatePayProviderUrl: env.PRIVATEPAY_PROVIDER_URL || "https://payments.magicblock.app",
    privatePayProviderWallet: env.PRIVATEPAY_PROVIDER_WALLET || "",
    // MagicBlock stealth handles are required to avoid sending a provider
    // wallet directly in the private transfer request.
    privatePayProviderHandle: env.PRIVATEPAY_PROVIDER_HANDLE || "",
    privatePayProviderHandleVerified: bool(env.PRIVATEPAY_PROVIDER_HANDLE_VERIFIED),
    // Private transfer operations use a separate ingress; merchant x402 checkout
    // uses privatePayX402PayTo below and never falls back to the provider wallet.
    privatePayPaymentIngress: env.PRIVATEPAY_PAYMENT_INGRESS || "",
    // MagicBlock merchant checkout currently returns the configured treasury as
    // the x402 recipient. Keep this separate from the private transfer ingress.
    privatePayX402PayTo: env.PRIVATEPAY_X402_PAY_TO || env.PRIVATEPAY_TREASURY || env.SOLANA_TREASURY || "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    // Pin MagicBlock private transfers to the reviewed TEE validator. Regional
    // validators require a separately reviewed deployment decision.
    privatePayMainnetValidator: env.PRIVATEPAY_MAINNET_VALIDATOR || MAGICBLOCK_MAINNET_TEE_VALIDATOR,
    privatePayRpcUrl: env.PRIVATEPAY_RPC_URL || MAGICBLOCK_MAINNET_TEE_RPC,
    magicBlockRouterRpc: env.MAGICBLOCK_ROUTER_RPC || MAGICBLOCK_MAINNET_ROUTER_RPC,
    magicBlockUsErRpc: env.MAGICBLOCK_US_ER_RPC || MAGICBLOCK_MAINNET_US_ER_RPC,
    magicBlockUsValidator: env.MAGICBLOCK_US_VALIDATOR || MAGICBLOCK_MAINNET_US_VALIDATOR,
    magicBlockTeeRpc: env.MAGICBLOCK_TEE_RPC || MAGICBLOCK_MAINNET_TEE_RPC,
    magicBlockTeeValidator: env.MAGICBLOCK_TEE_VALIDATOR || MAGICBLOCK_MAINNET_TEE_VALIDATOR,
    privatePayCluster: env.PRIVATEPAY_CLUSTER || "mainnet-beta",
    privatePayRequireGasless: bool(env.PRIVATEPAY_REQUIRE_GASLESS, true),
    // A facilitator success response is not an on-chain settlement receipt.
    // Keep this proof requirement enabled for any future production activation.
    privatePayRequireOnchainSettlementProof: bool(env.PRIVATEPAY_REQUIRE_ONCHAIN_SETTLEMENT_PROOF, true),
    // Optional stronger gate: require a fresh MagicBlock TDX Quote whose
    // REPORTDATA commits to the exact x402 payment and finalized settlement.
    privatePayRequirePaymentBoundQuote: bool(env.PRIVATEPAY_REQUIRE_PAYMENT_BOUND_QUOTE),
    privatePayMinDelayMs: boundedNumber(env.PRIVATEPAY_MIN_DELAY_MS || 0, 0, 0, 600000),
    privatePayMaxDelayMs: boundedNumber(env.PRIVATEPAY_MAX_DELAY_MS || 0, 0, 0, 600000),
    privatePayFeeBps: boundedNumber(env.PRIVATEPAY_FEE_BPS || 250, 250, 0, 10000),
    privatePayMinimumFeeUsd: boundedNumber(env.PRIVATEPAY_MINIMUM_FEE_USD || 0.05, 0.05, 0, 1000),
    privatePayTreasurySplitVerified: bool(env.PRIVATEPAY_TREASURY_SPLIT_VERIFIED),
    // The private rail has a separate PDAO utility gate. Public USDC
    // services never read these fields or require the token.
    privatePayPdaoGateEnabled: bool(env.PRIVATEPAY_PDAO_GATE_ENABLED, true),
    privatePayPdaoMinHoldUsd: boundedNumber(env.PRIVATEPAY_PDAO_MIN_HOLD_USD || 25, 25, 25, 1000000),
    privatePayPdaoFeeBps: boundedNumber(env.PRIVATEPAY_PDAO_FEE_BPS || 100, 100, 0, 10000),
    privatePayPdaoFeeFloorUsd: boundedNumber(env.PRIVATEPAY_PDAO_FEE_FLOOR_USD || 0.05, 0.05, 0, 1000),
    privatePayPdaoFeeSplit: env.PRIVATEPAY_PDAO_FEE_SPLIT || "50_burn_50_treasury",
    privatePayPdaoTreasury: env.PRIVATEPAY_PDAO_TREASURY || env.SOLANA_TREASURY || "2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL",
    privatePayAutopilotEnabled: bool(env.PRIVATEPAY_AUTOPILOT_ENABLED),
    questline: {
      questId: Number(env.MAGICBLOCK_QUESTLINE_QUEST_ID || 94),
      questIds: String(env.MAGICBLOCK_QUESTLINE_QUEST_IDS || env.MAGICBLOCK_QUESTLINE_QUEST_ID || 94).split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0),
      baseUrl: env.MAGICBLOCK_QUESTLINE_BASE_URL || "",
      bearerToken: env.MAGICBLOCK_QUESTLINE_API_KEY || "",
      secretId: env.MAGICBLOCK_QUESTLINE_SECRET_ID || "",
      requireSecretManager: bool(env.MAGICBLOCK_QUESTLINE_REQUIRE_SECRET_MANAGER),
      pushPath: env.MAGICBLOCK_QUESTLINE_PUSH_PATH || "/api/validators/run",
      pushEnabled: bool(env.MAGICBLOCK_QUESTLINE_PUSH_ENABLED),
    },
    alibabaMarketplaceEnabled: bool(env.ALIBABA_MARKETPLACE_ENABLED),
    alibabaMarketplaceSpiSecret: env.ALIBABA_MARKETPLACE_SPI_SECRET || "",
  };
}

export async function hydrateConfig(config, env = process.env) {
  const parseSecret = (secret) => {
    const raw = String(secret || "").trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Secrets stored as dotenv text remain supported for existing integrations.
    }
    return Object.fromEntries(
      raw.split(/\r?\n/)
        .filter((line) => line && !line.trim().startsWith("#"))
        .map((line) => {
          const i = line.indexOf("=");
          return i > 0 ? [line.slice(0, i).trim(), line.slice(i + 1).trim()] : null;
        }).filter(Boolean),
    );
  };
  const inlineSecretNames = [
    "AGENT_EXCHANGE_SOLANA_RPC_SECRET",
    "AGENT_EXCHANGE_ALCHEMY_SECRET",
    "AGENT_EXCHANGE_ADMIN_SECRET",
    "AGENT_EXCHANGE_MONGODB_SECRET",
    "AGENT_EXCHANGE_IBM_SECRET",
    "AGENT_EXCHANGE_GITHUB_SECRET",
    "AGENT_EXCHANGE_PAYOUT_SECRET",
    "AGENT_EXCHANGE_PRIVATEPAY_SECRET",
    "AGENT_EXCHANGE_ALIBABA_SECRET",
    "MAGICBLOCK_QUESTLINE_SECRET",
  ];
  const awsSecretIdsConfigured = Boolean(
    env.AGENT_EXCHANGE_SOLANA_RPC_SECRET_ID ||
    config.alchemySecretId ||
    config.mongoSecretId ||
    config.ibmSecretId ||
    config.githubSecretId ||
    config.payoutSecretId ||
    config.privatePaySecretId ||
    config.alibabaMarketplaceSecretId ||
    config.questline.secretId ||
    env.AGENT_EXCHANGE_ADMIN_SECRET_ID
  );
  if (!awsSecretIdsConfigured && !inlineSecretNames.some((name) => env[name])) return config;

  let client = null;
  let GetSecretValueCommand = null;
  if (awsSecretIdsConfigured) {
    const secretsManager = await import("@aws-sdk/client-secrets-manager");
    client = new secretsManager.SecretsManagerClient({ region: config.region });
    GetSecretValueCommand = secretsManager.GetSecretValueCommand;
  }

  const values = env.AGENT_EXCHANGE_SOLANA_RPC_SECRET
    ? parseSecret(env.AGENT_EXCHANGE_SOLANA_RPC_SECRET)
    : env.AGENT_EXCHANGE_SOLANA_RPC_SECRET_ID
      ? parseSecret((await client.send(new GetSecretValueCommand({ SecretId: env.AGENT_EXCHANGE_SOLANA_RPC_SECRET_ID }))).SecretString)
      : {};
  applySolanaRpcSecret(config, values);
  if (values.JUPITER_API_KEY) config.jupiterApiKey = values.JUPITER_API_KEY;
  if (values.PDAO_JUPITER_API_KEY) config.jupiterApiKey = values.PDAO_JUPITER_API_KEY;
  for (const [network, key] of [
    ["ethereum-mainnet", "PDAO_EVM_ETHEREUM_MAINNET_RPC_URL"],
    ["base-mainnet", "PDAO_EVM_BASE_MAINNET_RPC_URL"],
    ["arbitrum-mainnet", "PDAO_EVM_ARBITRUM_MAINNET_RPC_URL"],
    ["robinhood-mainnet", "PDAO_EVM_ROBINHOOD_MAINNET_RPC_URL"],
  ]) if (values[key]) config.evmRpcUrls[network] = values[key];
  if (env.AGENT_EXCHANGE_ALCHEMY_SECRET || config.alchemySecretId) {
    const alchemyRaw = env.AGENT_EXCHANGE_ALCHEMY_SECRET || (await client.send(new GetSecretValueCommand({ SecretId: config.alchemySecretId }))).SecretString;
    const alchemyValues = parseSecret(alchemyRaw);
    if (alchemyValues.ALCHEMY_API_KEY) {
      config.alchemyApiKey = alchemyValues.ALCHEMY_API_KEY;
      config.rpcPrimary = alchemySolanaRpcUrl(alchemyValues.ALCHEMY_API_KEY);
    }
    for (const [network, key] of [
      ["ethereum-mainnet", "PDAO_EVM_ETHEREUM_MAINNET_RPC_URL"],
      ["base-mainnet", "PDAO_EVM_BASE_MAINNET_RPC_URL"],
      ["arbitrum-mainnet", "PDAO_EVM_ARBITRUM_MAINNET_RPC_URL"],
      ["robinhood-mainnet", "PDAO_EVM_ROBINHOOD_MAINNET_RPC_URL"],
    ]) if (alchemyValues[key]) config.evmRpcUrls[network] = alchemyValues[key];
  }
  if (env.AGENT_EXCHANGE_ADMIN_SECRET || env.AGENT_EXCHANGE_ADMIN_SECRET_ID) {
    const adminRaw = env.AGENT_EXCHANGE_ADMIN_SECRET || (await client.send(
      new GetSecretValueCommand({ SecretId: env.AGENT_EXCHANGE_ADMIN_SECRET_ID }),
    )).SecretString || "";
    const adminValues = parseSecret(adminRaw);
    config.adminSmokeToken = adminValues.AGENT_EXCHANGE_TEST_ADMIN_TOKEN || adminValues.ADMIN_SMOKE_TOKEN || adminRaw;
  }
  const parseOptional = (secret) => parseSecret(secret);
  const optionalSecrets = [
    [config.mongoSecretId, env.AGENT_EXCHANGE_MONGODB_SECRET, (values) => { if (values.MONGODB_URI) config.mongoUri = values.MONGODB_URI; if (values.MONGODB_DATABASE) config.mongoDatabase = values.MONGODB_DATABASE; if (values.MONGODB_COLLECTION) config.mongoCollection = values.MONGODB_COLLECTION; }],
    [config.ibmSecretId, env.AGENT_EXCHANGE_IBM_SECRET, (values) => { if (values.IBM_WATSONX_API_KEY) config.ibmApiKey = values.IBM_WATSONX_API_KEY; if (values.IBM_WATSONX_URL) config.ibmUrl = values.IBM_WATSONX_URL; if (values.IBM_WATSONX_PROJECT_ID) config.ibmProjectId = values.IBM_WATSONX_PROJECT_ID; if (values.IBM_WATSONX_MODEL_ID) config.ibmModel = values.IBM_WATSONX_MODEL_ID; }],
    [config.githubSecretId, env.AGENT_EXCHANGE_GITHUB_SECRET, (values) => { if (values.GITHUB_TOKEN) config.githubToken = values.GITHUB_TOKEN; if (values.GITHUB_REPOSITORY) config.githubRepository = values.GITHUB_REPOSITORY; if (values.GITHUB_APP_ID) config.githubAppId = Number(values.GITHUB_APP_ID); if (values.GITHUB_APP_PRIVATE_KEY) config.githubAppPrivateKey = values.GITHUB_APP_PRIVATE_KEY; if (values.GITHUB_WEBHOOK_SECRET) config.githubWebhookSecret = values.GITHUB_WEBHOOK_SECRET; if (values.GITHUB_APP_SLUG) config.githubAppSlug = values.GITHUB_APP_SLUG; }],
    [config.payoutSecretId, env.AGENT_EXCHANGE_PAYOUT_SECRET, (values, raw) => { config.payoutSignerSecret = values.SOLANA_PAYOUT_PRIVATE_KEY || values.PAYOUT_SIGNER_PRIVATE_KEY || values.secretKey || values.privateKey || raw || ""; }],
    [config.privatePaySecretId, env.AGENT_EXCHANGE_PRIVATEPAY_SECRET, (values) => { if (values.PRIVATEPAY_FACILITATOR_API_KEY) config.privatePayFacilitatorApiKey = values.PRIVATEPAY_FACILITATOR_API_KEY; if (values.PRIVATEPAY_MERCHANT_ID) config.privatePayMerchantId = values.PRIVATEPAY_MERCHANT_ID; if (values.PRIVATEPAY_STEALTH_POOL_TOKEN) config.privatePayStealthPoolToken = values.PRIVATEPAY_STEALTH_POOL_TOKEN; }],
    [config.alibabaMarketplaceSecretId, env.AGENT_EXCHANGE_ALIBABA_SECRET, (values) => { if (values.ALIBABA_MARKETPLACE_SPI_SECRET) config.alibabaMarketplaceSpiSecret = values.ALIBABA_MARKETPLACE_SPI_SECRET; }],
    [config.questline.secretId, env.MAGICBLOCK_QUESTLINE_SECRET, (values) => {
      if (values.MAGICBLOCK_QUESTLINE_API_KEY || values.QUESTLINE_API_KEY) config.questline.bearerToken = values.MAGICBLOCK_QUESTLINE_API_KEY || values.QUESTLINE_API_KEY;
      if (values.MAGICBLOCK_QUESTLINE_BASE_URL) config.questline.baseUrl = values.MAGICBLOCK_QUESTLINE_BASE_URL;
      if (values.MAGICBLOCK_QUESTLINE_QUEST_ID) config.questline.questId = Number(values.MAGICBLOCK_QUESTLINE_QUEST_ID);
      if (values.MAGICBLOCK_QUESTLINE_QUEST_IDS) config.questline.questIds = String(values.MAGICBLOCK_QUESTLINE_QUEST_IDS).split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0);
      if (values.MAGICBLOCK_QUESTLINE_PUSH_PATH) config.questline.pushPath = values.MAGICBLOCK_QUESTLINE_PUSH_PATH;
      if (values.MAGICBLOCK_QUESTLINE_PUSH_ENABLED != null) config.questline.pushEnabled = bool(values.MAGICBLOCK_QUESTLINE_PUSH_ENABLED);
    }],
  ];
  for (const [secretId, inlineSecret, apply] of optionalSecrets) {
    if (inlineSecret) apply(parseOptional(inlineSecret), inlineSecret);
    if (!secretId) continue;
    try {
      const optional = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      apply(parseOptional(optional.SecretString), optional.SecretString || "");
    } catch (error) {
      // Settlement is deliberately inert until the operator provisions the
      // signer. A missing payout secret must not take down buyer-facing APIs.
      if (
        (secretId === config.payoutSecretId ||
          secretId === config.privatePaySecretId ||
          secretId === config.alibabaMarketplaceSecretId) &&
        error?.name === "ResourceNotFoundException"
      ) continue;
      throw error;
    }
  }
  return config;
}
