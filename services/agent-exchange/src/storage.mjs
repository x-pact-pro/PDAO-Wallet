import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { matchesTreasurySnapshot, treasuryReservationTransaction } from "./treasury-conversion.mjs";
import { treasuryReconciliationTransaction } from "./treasury-reconciliation.mjs";
import { treasuryExecutionTransaction } from "./treasury-execution.mjs";

const matchesExpectedFields = (current, expected) => Boolean(current) &&
  Object.entries(expected || {}).every(([key, value]) => isDeepStrictEqual(current[key], value));

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JOB_JOURNAL_FIELDS = [
  "status", "payment_id", "execution_id", "execution_claim_id", "payment_phase",
  "execution_started_at", "privatepay_settlement", "privatepay_pdao_fee", "updated_at",
  "recovery_required_at", "recovery_reason", "recovery_error", "result", "receipt_id",
  "completed_at",
];
const jobJournalPatch = nextJob => Object.fromEntries(
  JOB_JOURNAL_FIELDS.filter(key => hasOwn(nextJob, key) && nextJob[key] !== undefined)
    .map(key => [key, structuredClone(nextJob[key])]),
);
const dynamoSetExpression = (patch, prefix = "journal") => {
  const entries = Object.entries(patch);
  if (!entries.length) throw new TypeError("paid execution journal patch is empty");
  const ExpressionAttributeNames = {};
  const ExpressionAttributeValues = {};
  const assignments = entries.map(([key, value], index) => {
    const name = `#${prefix}${index}`;
    const token = `:${prefix}${index}`;
    ExpressionAttributeNames[name] = key;
    ExpressionAttributeValues[token] = value;
    return `${name} = ${token}`;
  });
  return { UpdateExpression: `SET ${assignments.join(", ")}`, ExpressionAttributeNames, ExpressionAttributeValues };
};
const requiredString = (value, label) => {
  if (typeof value !== "string" || !value.length) throw new TypeError(`${label} is required`);
};
const validateTransactionToken = token => {
  if (token !== undefined && !UUID_PATTERN.test(token)) throw new TypeError("transactionToken must be a UUID");
};
const validateReservePaymentForJob = ({ payment, expectedJob, nextJob, transactionToken }) => {
  validateTransactionToken(transactionToken);
  for (const [value, label] of [
    [payment?.id, "payment.id"], [payment?.job_id, "payment.job_id"], [payment?.quote_id, "payment.quote_id"],
    [payment?.input_hash, "payment.input_hash"], [payment?.payment_mode, "payment.payment_mode"],
    [payment?.state, "payment.state"], [payment?.binding_digest, "payment.binding_digest"],
    [payment?.execution_id, "payment.execution_id"], [payment?.claim_installation_id, "payment.claim_installation_id"],
    [expectedJob?.id, "expectedJob.id"], [expectedJob?.status, "expectedJob.status"],
    [expectedJob?.quote_id, "expectedJob.quote_id"], [expectedJob?.input_hash, "expectedJob.input_hash"],
    [expectedJob?.payment_mode, "expectedJob.payment_mode"], [nextJob?.id, "nextJob.id"],
    [nextJob?.status, "nextJob.status"], [nextJob?.payment_id, "nextJob.payment_id"],
    [nextJob?.execution_id, "nextJob.execution_id"], [nextJob?.execution_claim_id, "nextJob.execution_claim_id"],
  ]) requiredString(value, label);
  if (expectedJob.id !== nextJob.id || payment.job_id !== expectedJob.id || payment.id !== nextJob.payment_id ||
      payment.quote_id !== expectedJob.quote_id || payment.quote_id !== nextJob.quote_id ||
      payment.input_hash !== expectedJob.input_hash || payment.input_hash !== nextJob.input_hash ||
      payment.payment_mode !== expectedJob.payment_mode || payment.payment_mode !== nextJob.payment_mode ||
      payment.execution_id !== nextJob.execution_id || payment.claim_installation_id !== nextJob.execution_claim_id)
    throw new TypeError("paid execution reservation bindings do not match");
};
const validateTransitionPaymentJob = ({ expectedPayment, nextPayment, expectedJob, nextJob, transactionToken }) => {
  validateTransactionToken(transactionToken);
  validateReservePaymentForJob({
    payment: expectedPayment,
    expectedJob: { ...expectedJob, status: expectedJob.status },
    nextJob: { ...expectedJob, status: expectedJob.status, payment_id: expectedPayment.id,
      execution_id: expectedPayment.execution_id, execution_claim_id: expectedPayment.claim_installation_id },
  });
  for (const [value, label] of [[nextPayment?.id, "nextPayment.id"], [nextPayment?.state, "nextPayment.state"]])
    requiredString(value, label);
  if (nextPayment.id !== expectedPayment.id || nextPayment.job_id !== expectedPayment.job_id ||
      nextPayment.quote_id !== expectedPayment.quote_id || nextPayment.input_hash !== expectedPayment.input_hash ||
      nextPayment.payment_mode !== expectedPayment.payment_mode || nextPayment.binding_digest !== expectedPayment.binding_digest ||
      nextPayment.execution_id !== expectedPayment.execution_id ||
      nextPayment.claim_installation_id !== expectedPayment.claim_installation_id ||
      nextJob.id !== expectedJob.id || nextJob.payment_id !== expectedPayment.id ||
      nextJob.execution_id !== expectedPayment.execution_id ||
      nextJob.execution_claim_id !== expectedPayment.claim_installation_id ||
      nextJob.quote_id !== expectedJob.quote_id || nextJob.input_hash !== expectedJob.input_hash ||
      nextJob.payment_mode !== expectedJob.payment_mode)
    throw new TypeError("paid execution transition bindings do not match");
};
const validateFinalizePaidJob = ({ expectedPayment, nextPayment, expectedJob, nextJob, receipt, revenue, settlement, transactionToken }) => {
  validateTransitionPaymentJob({ expectedPayment, nextPayment, expectedJob, nextJob, transactionToken });
  for (const [value, label] of [
    [receipt?.receipt_id, "receipt.receipt_id"], [receipt?.job_id, "receipt.job_id"],
    [revenue?.id, "revenue.id"], [revenue?.jobId, "revenue.jobId"],
    [nextJob?.receipt_id, "nextJob.receipt_id"], [nextJob?.completed_at, "nextJob.completed_at"],
    [nextPayment?.receipt_id, "nextPayment.receipt_id"], [nextPayment?.completed_at, "nextPayment.completed_at"],
  ]) requiredString(value, label);
  if (expectedPayment.state !== "execution_started" || expectedJob.status !== "running" ||
      nextPayment.state !== "completed" || nextJob.status !== "completed" ||
      receipt.job_id !== expectedJob.id || revenue.jobId !== expectedJob.id ||
      receipt.receipt_id !== nextJob.receipt_id || receipt.receipt_id !== nextPayment.receipt_id ||
      receipt.completed_at !== nextJob.completed_at || receipt.completed_at !== nextPayment.completed_at ||
      revenue.id !== `rev_${expectedJob.id}` || settlement && settlement.job_id !== expectedJob.id)
    throw new TypeError("paid execution finalization bindings do not match");
  if (settlement) requiredString(settlement.id, "settlement.id");
};

export class MemoryStore {
  constructor() { this.maps = new Map(); this.rateLimits = new Map(); }
  map(name) { if (!this.maps.has(name)) this.maps.set(name, new Map()); return this.maps.get(name); }
  async put(collection, key, value, condition = false) {
    const map = this.map(collection);
    if (condition && map.has(key)) throw new Error("conditional write failed");
    map.set(key, structuredClone(value)); return value;
  }
  async putJobAndQuote(job, quote) {
    const jobs = this.map("Jobs");
    const quotes = this.map("Quotes");
    if (jobs.has(job.id) || quotes.has(quote.quote_id)) throw new Error("conditional write failed");
    jobs.set(job.id, structuredClone(job));
    quotes.set(quote.quote_id, structuredClone(quote));
    return { job, quote };
  }
  async putExternalJobAndQuote(job, quote) { return this.putJobAndQuote(job, quote); }
  async reservePaymentForJob(input) {
    validateReservePaymentForJob(input);
    const { payment, expectedJob, nextJob } = input;
    const payments = this.map("Payments"), jobs = this.map("Jobs");
    const currentJob = jobs.get(expectedJob.id);
    if (payments.has(payment.id) || !matchesExpectedFields(currentJob, expectedJob) ||
        hasOwn(currentJob, "payment_id") || hasOwn(currentJob, "execution_id") || hasOwn(currentJob, "receipt_id"))
      throw Object.assign(new Error("conditional paid execution reservation failed"), { name: "ConditionalCheckFailedException" });
    const storedJob = { ...structuredClone(currentJob), ...jobJournalPatch(nextJob) };
    payments.set(payment.id, structuredClone(payment));
    jobs.set(expectedJob.id, storedJob);
    return { payment: structuredClone(payment), job: structuredClone(storedJob) };
  }
  async transitionPaymentJob(input) {
    validateTransitionPaymentJob(input);
    const { expectedPayment, nextPayment, expectedJob, nextJob } = input;
    const payments = this.map("Payments"), jobs = this.map("Jobs");
    if (!matchesExpectedFields(payments.get(expectedPayment.id), expectedPayment) ||
        !matchesExpectedFields(jobs.get(expectedJob.id), expectedJob))
      throw Object.assign(new Error("conditional paid execution transition failed"), { name: "ConditionalCheckFailedException" });
    const storedJob = { ...structuredClone(jobs.get(expectedJob.id)), ...jobJournalPatch(nextJob) };
    payments.set(nextPayment.id, structuredClone(nextPayment));
    jobs.set(expectedJob.id, storedJob);
    return { payment: structuredClone(nextPayment), job: structuredClone(storedJob) };
  }
  async finalizePaidJob(input) {
    validateFinalizePaidJob(input);
    const { expectedPayment, nextPayment, expectedJob, nextJob, receipt, revenue, settlement } = input;
    const payments = this.map("Payments"), jobs = this.map("Jobs");
    const receipts = this.map("Receipts"), revenueRecords = this.map("Revenue"), registry = this.map("Registry");
    if (!matchesExpectedFields(payments.get(expectedPayment.id), expectedPayment) ||
        !matchesExpectedFields(jobs.get(expectedJob.id), expectedJob) || receipts.has(receipt.receipt_id) ||
        revenueRecords.has(revenue.id) || settlement && registry.has(settlement.id))
      throw Object.assign(new Error("conditional paid execution finalization failed"), { name: "ConditionalCheckFailedException" });
    const storedJob = { ...structuredClone(jobs.get(expectedJob.id)), ...jobJournalPatch(nextJob) };
    payments.set(nextPayment.id, structuredClone(nextPayment));
    jobs.set(expectedJob.id, storedJob);
    receipts.set(receipt.receipt_id, structuredClone(receipt));
    revenueRecords.set(revenue.id, structuredClone(revenue));
    if (settlement) registry.set(settlement.id, structuredClone(settlement));
    return {
      payment: structuredClone(nextPayment), job: structuredClone(storedJob),
      receipt: structuredClone(receipt), revenue: structuredClone(revenue),
      ...(settlement ? { settlement: structuredClone(settlement) } : {}),
    };
  }
  async get(collection, key) { const value = this.map(collection).get(key); return value ? structuredClone(value) : null; }
  async reserveTreasuryConversion({ batch, checks, claims }) {
    const registry = this.map("Registry");
    if ([batch, ...claims].some(item => registry.has(item.id)) ||
        checks.some(check => !matchesTreasurySnapshot(this.map(check.collection).get(check.id), check.expected)))
      throw Object.assign(new Error("conditional treasury reservation failed"), { name: "ConditionalCheckFailedException" });
    // No await between validation and commit: the memory fixture mirrors atomicity.
    for (const item of [batch, ...claims]) registry.set(item.id, structuredClone(item));
  }
  async reconcileTreasuryRevenue({ record, journal, checks, absentIds }) {
    const registry = this.map("Registry");
    if (registry.has(journal.id) || absentIds.some(id => registry.has(id)) ||
        checks.some(check => !matchesTreasurySnapshot(this.map(check.collection).get(check.id), check.expected)))
      throw Object.assign(new Error("conditional revenue reconciliation failed"), { name: "ConditionalCheckFailedException" });
    this.map("Revenue").set(record.id, structuredClone(record));
    registry.set(journal.id, structuredClone(journal));
  }
  async transitionTreasuryConversion({ batch, next, claims, checks = [] }) {
    const registry = this.map("Registry");
    if (!matchesTreasurySnapshot(registry.get(batch.id), batch) || claims.some(item => registry.has(item.id)) ||
        checks.some(check => !matchesTreasurySnapshot(this.map(check.collection).get(check.id), check.expected)))
      throw Object.assign(new Error("conditional treasury execution failed"), { name: "ConditionalCheckFailedException" });
    registry.set(next.id, structuredClone(next));
    for (const claim of claims) registry.set(claim.id, structuredClone(claim));
  }
  async list(collection) { return [...this.map(collection).values()].map((v) => structuredClone(v)); }
  async claim(collection, key, claim) {
    const map = this.map(collection);
    const current = map.get(key);
    if (current?.claim_expires_at && Date.parse(current.claim_expires_at) > Date.now()) throw new Error("conditional claim failed");
    const next = { ...(current || {}), ...structuredClone(claim) };
    map.set(key, next);
    return next;
  }
  async prepareSellerSettlementBroadcast({ id, claimInstallationId, payout }) {
    const map = this.map("Registry");
    const current = map.get(id);
    const claimExpiresAt = Date.parse(current?.claim_expires_at || "");
    if (current?.kind !== "seller_settlement" || current.status !== "payable_pending_scheduled_settlement" ||
        current.claim_installation_id !== claimInstallationId || !Number.isFinite(claimExpiresAt) || claimExpiresAt <= Date.now()) {
      throw Object.assign(new Error("conditional seller settlement preparation failed"), { name: "ConditionalCheckFailedException" });
    }
    const next = { ...current, ...structuredClone(payout), status: "settlement_broadcast_pending" };
    map.set(id, next);
    return structuredClone(next);
  }
  async revokePublicTradeMandate({ id, scope, signature, revokedAt }) {
    const map = this.map("Registry");
    const current = map.get(id);
    const matches = current?.kind === "public_trade_mandate" && current.mandate_digest === scope.mandateDigest &&
      current.mandate_id === scope.mandateId && current.owner === scope.owner && current.agent === scope.agent;
    if (!matches) throw Object.assign(new Error("conditional mandate revocation failed"), { name: "ConditionalCheckFailedException" });
    if (current.revoked_at) return { updated: false, record: structuredClone(current) };
    const record = { ...current, state: "revoked", revoked_at: revokedAt, revocation_signature: signature };
    map.set(id, structuredClone(record));
    return { updated: true, record: structuredClone(record) };
  }
  async reservePublicTradeOrder({ mandateId, dailyId, orderId, scope, intent, limits, now }) {
    const registry = this.map("Registry");
    const existing = registry.get(orderId);
    if (existing) {
      if (existing.request_digest === intent.requestDigest && existing.mandate_digest === scope.mandateDigest)
        return { replay: true, order: structuredClone(existing) };
      throw Object.assign(new Error("conditional public trade order write failed"), { name: "ConditionalCheckFailedException" });
    }
    const mandate = registry.get(mandateId);
    if (!mandate || mandate.kind !== "public_trade_mandate" || mandate.mandate_digest !== scope.mandateDigest ||
        mandate.mandate_id !== scope.mandateId || mandate.owner !== scope.owner || mandate.agent !== scope.agent ||
        mandate.revoked_at || now < mandate.mandate.validFrom || now >= mandate.mandate.expiresAt)
      throw Object.assign(new Error("conditional public trade mandate write failed"), { name: "ConditionalCheckFailedException" });
    const daily = registry.get(dailyId);
    const toSafeNumber = (value) => {
      const result = Number(value);
      if (!Number.isSafeInteger(result) || result < 0) throw new Error("public trade reservation amount is invalid");
      return result;
    };
    const units = toSafeNumber(intent.reservedUnits), fee = toSafeNumber(intent.reservedFee);
    const usedOrders = Number(mandate.usage_orders ?? 0), usedUnits = Number(mandate.usage_total_units ?? 0), usedFee = Number(mandate.usage_total_fee ?? 0);
    const dailyUnits = Number(daily?.usage_daily_units ?? 0), dailyFee = Number(daily?.usage_daily_fee ?? 0);
    if (usedOrders >= limits.maxOrders || usedUnits + units > Number(limits.maxTotalUnits) || usedFee + fee > Number(limits.maxTotalFee) ||
        dailyUnits + units > Number(limits.maxDailyUnits) || dailyFee + fee > Number(limits.maxDailyFee))
      throw Object.assign(new Error("public trade mandate limit reached"), { name: "ConditionalCheckFailedException" });
    const order = { id: orderId, kind: "public_trade_order", mode: "public_trade", owner: scope.owner, agent: scope.agent,
      mandate_id: scope.mandateId, mandate_digest: scope.mandateDigest, reference: intent.reference,
      request_digest: intent.requestDigest, intent: intent.signedIntent, state: "reserved", created_at: new Date(now).toISOString(), expires_at: new Date(intent.expiresAt).toISOString() };
    registry.set(mandateId, { ...mandate, usage_orders: usedOrders + 1, usage_total_units: usedUnits + units, usage_total_fee: usedFee + fee });
    registry.set(dailyId, { ...(daily || { id: dailyId, kind: "public_trade_daily_usage", mandate_digest: scope.mandateDigest }),
      usage_daily_units: dailyUnits + units, usage_daily_fee: dailyFee + fee });
    registry.set(orderId, structuredClone(order));
    return { replay: false, order: structuredClone(order) };
  }
  async claimPublicTradeOrder({ id, mandateId, reference, scope, installationId, now, claimExpiresAt }) {
    const registry = this.map("Registry");
    const order = registry.get(id), mandate = registry.get(mandateId);
    if (!mandate || mandate.mandate_digest !== scope.mandateDigest || mandate.revoked_at ||
        now < mandate.mandate.validFrom || now >= mandate.mandate.expiresAt ||
        !order || order.kind !== "public_trade_order" || order.reference !== reference || order.mandate_digest !== scope.mandateDigest ||
        order.state !== "reserved" && !(order.state === "claimed" &&
          (order.claim_installation_id === installationId && Date.parse(order.claim_expires_at) > now || Date.parse(order.claim_expires_at) <= now)) ||
        Date.parse(order.expires_at) <= now)
      throw Object.assign(new Error("conditional public trade claim failed"), { name: "ConditionalCheckFailedException" });
    if (order.state === "claimed" && order.claim_installation_id === installationId && Date.parse(order.claim_expires_at) > now)
      return structuredClone(order);
    const claimed = { ...order, state: "claimed", claim_installation_id: installationId,
      claim_started_at: new Date(now).toISOString(), claim_expires_at: new Date(claimExpiresAt).toISOString() };
    registry.set(id, structuredClone(claimed));
    return structuredClone(claimed);
  }
  async beginPublicTradeOrder({ id, mandateId, reference, requestDigest, scope, installationId, now }) {
    const registry = this.map("Registry");
    const order = registry.get(id), mandate = registry.get(mandateId);
    const activeMandate = mandate?.kind === "public_trade_mandate" && mandate.mandate_digest === scope.mandateDigest &&
      mandate.mandate_id === scope.mandateId && mandate.owner === scope.owner && mandate.agent === scope.agent &&
      !mandate.revoked_at && now >= mandate.mandate.validFrom && now < mandate.mandate.expiresAt;
    if (!activeMandate || !order || order.kind !== "public_trade_order" || order.reference !== reference ||
        order.mandate_digest !== scope.mandateDigest || order.request_digest !== requestDigest || Date.parse(order.expires_at) <= now)
      throw Object.assign(new Error("public trade signing transition failed"), { name: "ConditionalCheckFailedException" });
    if (order.state === "signing" && order.claim_installation_id === installationId) return { replay: true, order: structuredClone(order) };
    if (order.state !== "claimed" || order.claim_installation_id !== installationId || Date.parse(order.claim_expires_at) <= now)
      throw Object.assign(new Error("public trade signing transition failed"), { name: "ConditionalCheckFailedException" });
    const signing = { ...order, state: "signing", signing_started_at: new Date(now).toISOString(), claim_expires_at: null };
    registry.set(id, structuredClone(signing));
    return { replay: false, order: structuredClone(signing) };
  }
  async pendingPublicTradeOrders({ scope, installationId, now, limit = 3 }) {
    return this.list("Registry").filter((item) => item.kind === "public_trade_order" && item.mandate_digest === scope.mandateDigest &&
      Date.parse(item.expires_at) > now && (item.state === "reserved" || (item.state === "claimed" &&
        (Date.parse(item.claim_expires_at) <= now || item.claim_installation_id === installationId && Date.parse(item.claim_expires_at) > now))))
      .sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, limit);
  }
  async update(collection, key, fn) { const current = await this.get(collection, key); const next = await fn(current); return this.put(collection, key, next); }
  async updatePrivatePayCheckout({ paymentId, requestId, payer, requestKey, changes, onlyIfUnpaid = false }) {
    const map = this.map("Payments");
    const paymentKey = `privatepay_checkout_${paymentId}`;
    const payment = map.get(paymentKey);
    const matches = (item) => item?.payment_id === paymentId && item?.request_id === requestId && item?.payer === payer;
    const terminal = (item) => ["paid", "settled"].includes(item?.state);
    const request = map.get(requestKey);
    const requestMatches = matches(request);
    if (!matches(payment) || (onlyIfUnpaid && (terminal(payment) || (requestMatches && terminal(request)))))
      return { updated: false, request_updated: false };

    const nextPayment = { ...payment, ...structuredClone(changes) };
    map.set(paymentKey, nextPayment);
    const requestUpdated = requestMatches && (!onlyIfUnpaid || !terminal(request));
    if (requestUpdated) map.set(requestKey, { ...request, ...structuredClone(changes) });
    return { updated: true, request_updated: requestUpdated };
  }
  async consumePdaoCredit({ entitlementId, claimId, creditAppliedUsd, requestLimit, serviceId, servicePrice }) {
    const map = this.map("Registry");
    const current = map.get(entitlementId);
    if (!current) throw new Error("PDAO entitlement record is unavailable");
    const claimKey = `pdao_benefit_claim_${claimId}`;
    if (map.has(claimKey)) return { consumed: false, reason: "already_consumed" };
    const credit = Number(creditAppliedUsd);
    const remaining = Number(current.credit_remaining_usd || 0);
    const used = Number(current.credit_requests_used || 0);
    if (!Number.isFinite(credit) || credit <= 0 || remaining < credit || used >= Number(requestLimit || 0))
      return { consumed: false, reason: "credit_unavailable", credit_remaining_usd: remaining, credit_requests_used: used };
    const next = {
      ...current,
      credit_remaining_usd: Number((remaining - credit).toFixed(6)),
      credit_requests_used: used + 1,
      last_benefit_service_id: serviceId || null,
      last_benefit_price_usd: Number(servicePrice || 0),
      last_benefit_consumed_at: new Date().toISOString(),
    };
    map.set(claimKey, { id: claimKey, kind: "pdao_benefit_claim", entitlement_id: entitlementId, created_at: new Date().toISOString() });
    map.set(entitlementId, structuredClone(next));
    return { consumed: true, credit_applied_usd: credit, credit_requests_used: next.credit_requests_used, credit_remaining_usd: next.credit_remaining_usd };
  }
  async consumeRateLimit(key, limit, windowMs) {
    const now = Date.now();
    const current = this.rateLimits.get(key);
    const entry = current && current.expiresAt > now ? current : { count: 0, expiresAt: now + windowMs };
    entry.count += 1;
    this.rateLimits.set(key, entry);
    return { allowed: entry.count <= limit, retryAfterSeconds: Math.max(1, Math.ceil((entry.expiresAt - now) / 1000)) };
  }

}

export async function createStore(config) {
  if (config.allowTestStorage || (config.tablePrefix === "memory" && process.env.AGENT_EXCHANGE_TEST_MODE === "true")) return new MemoryStore();
  if (config.storageProvider === "firestore") {
    const { createFirestoreStore } = await import("./firestore-storage.mjs");
    return createFirestoreStore(config);
  }
  try {
    const [{ DynamoDBClient }, { DynamoDBDocumentClient, PutCommand, GetCommand, ScanCommand, UpdateCommand, TransactWriteCommand }] = await Promise.all([
      import("@aws-sdk/client-dynamodb"), import("@aws-sdk/lib-dynamodb")
    ]);
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
    const table = (suffix) => config.tables?.[suffix] || `${config.tablePrefix}-${suffix}`;
    return {
      async put(collection, key, value, condition = false) {
        await client.send(new PutCommand({ TableName: table(collection), Item: { id: key, ...value }, ...(condition ? { ConditionExpression: "attribute_not_exists(id)" } : {}) }));
        return value;
      },
      async putJobAndQuote(job, quote) {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: table("Jobs"), Item: { id: job.id, ...job }, ConditionExpression: "attribute_not_exists(id)" } },
            { Put: { TableName: table("Quotes"), Item: { id: quote.quote_id, ...quote }, ConditionExpression: "attribute_not_exists(id)" } },
          ],
        }));
        return { job, quote };
      },
      async putExternalJobAndQuote(job, quote) { return this.putJobAndQuote(job, quote); },
      async reservePaymentForJob(input) {
        validateReservePaymentForJob(input);
        const { payment, expectedJob, nextJob, transactionToken } = input;
        if (!transactionToken) throw new TypeError("transactionToken is required for DynamoDB paid execution reservation");
        const update = dynamoSetExpression(jobJournalPatch(nextJob));
        await client.send(new TransactWriteCommand({
          ClientRequestToken: transactionToken,
          TransactItems: [
            { Put: { TableName: table("Payments"), Item: { id: payment.id, ...payment }, ConditionExpression: "attribute_not_exists(#id)", ExpressionAttributeNames: { "#id": "id" } } },
            { Update: {
              TableName: table("Jobs"), Key: { id: expectedJob.id },
              UpdateExpression: update.UpdateExpression,
              ConditionExpression: "attribute_exists(#id) AND #status = :status AND #quoteId = :quoteId AND #inputHash = :inputHash AND #paymentMode = :paymentMode AND attribute_not_exists(#paymentId) AND attribute_not_exists(#executionId) AND attribute_not_exists(#receiptId)",
              ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#id": "id", "#status": "status", "#quoteId": "quote_id", "#inputHash": "input_hash", "#paymentMode": "payment_mode", "#paymentId": "payment_id", "#executionId": "execution_id", "#receiptId": "receipt_id" },
              ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ":status": expectedJob.status, ":quoteId": expectedJob.quote_id, ":inputHash": expectedJob.input_hash, ":paymentMode": expectedJob.payment_mode },
            } },
          ],
        }));
        return { payment, job: { ...expectedJob, ...jobJournalPatch(nextJob) } };
      },
      async transitionPaymentJob(input) {
        validateTransitionPaymentJob(input);
        const { expectedPayment, nextPayment, expectedJob, nextJob, transactionToken } = input;
        if (!transactionToken) throw new TypeError("transactionToken is required for DynamoDB paid execution transition");
        const update = dynamoSetExpression(jobJournalPatch(nextJob));
        await client.send(new TransactWriteCommand({
          ClientRequestToken: transactionToken,
          TransactItems: [
            { Put: {
              TableName: table("Payments"), Item: { id: nextPayment.id, ...nextPayment },
              ConditionExpression: "attribute_exists(#id) AND #jobId = :jobId AND #state = :state AND #quoteId = :quoteId AND #inputHash = :inputHash AND #paymentMode = :paymentMode AND #bindingDigest = :bindingDigest AND #executionId = :executionId AND #claimId = :claimId",
              ExpressionAttributeNames: { "#id": "id", "#jobId": "job_id", "#state": "state", "#quoteId": "quote_id", "#inputHash": "input_hash", "#paymentMode": "payment_mode", "#bindingDigest": "binding_digest", "#executionId": "execution_id", "#claimId": "claim_installation_id" },
              ExpressionAttributeValues: { ":jobId": expectedPayment.job_id, ":state": expectedPayment.state, ":quoteId": expectedPayment.quote_id, ":inputHash": expectedPayment.input_hash, ":paymentMode": expectedPayment.payment_mode, ":bindingDigest": expectedPayment.binding_digest, ":executionId": expectedPayment.execution_id, ":claimId": expectedPayment.claim_installation_id },
            } },
            { Update: {
              TableName: table("Jobs"), Key: { id: expectedJob.id },
              UpdateExpression: update.UpdateExpression,
              ConditionExpression: "attribute_exists(#id) AND #status = :status AND #quoteId = :quoteId AND #inputHash = :inputHash AND #paymentMode = :paymentMode AND #paymentId = :paymentId AND #executionId = :executionId AND #executionClaimId = :executionClaimId AND attribute_not_exists(#receiptId)",
              ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#id": "id", "#status": "status", "#quoteId": "quote_id", "#inputHash": "input_hash", "#paymentMode": "payment_mode", "#paymentId": "payment_id", "#executionId": "execution_id", "#executionClaimId": "execution_claim_id", "#receiptId": "receipt_id" },
              ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ":status": expectedJob.status, ":quoteId": expectedJob.quote_id, ":inputHash": expectedJob.input_hash, ":paymentMode": expectedJob.payment_mode, ":paymentId": expectedJob.payment_id, ":executionId": expectedJob.execution_id, ":executionClaimId": expectedJob.execution_claim_id },
            } },
          ],
        }));
        return { payment: nextPayment, job: { ...expectedJob, ...jobJournalPatch(nextJob) } };
      },
      async finalizePaidJob(input) {
        validateFinalizePaidJob(input);
        const { expectedPayment, nextPayment, expectedJob, nextJob, receipt, revenue, settlement, transactionToken } = input;
        if (!transactionToken) throw new TypeError("transactionToken is required for DynamoDB paid execution finalization");
        const update = dynamoSetExpression(jobJournalPatch(nextJob), "final");
        const items = [
          { Put: {
            TableName: table("Payments"), Item: { id: nextPayment.id, ...nextPayment },
            ConditionExpression: "attribute_exists(#id) AND #jobId = :jobId AND #state = :state AND #quoteId = :quoteId AND #inputHash = :inputHash AND #paymentMode = :paymentMode AND #bindingDigest = :bindingDigest AND #executionId = :executionId AND #claimId = :claimId",
            ExpressionAttributeNames: { "#id": "id", "#jobId": "job_id", "#state": "state", "#quoteId": "quote_id", "#inputHash": "input_hash", "#paymentMode": "payment_mode", "#bindingDigest": "binding_digest", "#executionId": "execution_id", "#claimId": "claim_installation_id" },
            ExpressionAttributeValues: { ":jobId": expectedPayment.job_id, ":state": expectedPayment.state, ":quoteId": expectedPayment.quote_id, ":inputHash": expectedPayment.input_hash, ":paymentMode": expectedPayment.payment_mode, ":bindingDigest": expectedPayment.binding_digest, ":executionId": expectedPayment.execution_id, ":claimId": expectedPayment.claim_installation_id },
          } },
          { Update: {
            TableName: table("Jobs"), Key: { id: expectedJob.id }, UpdateExpression: update.UpdateExpression,
            ConditionExpression: "attribute_exists(#id) AND #status = :status AND #quoteId = :quoteId AND #inputHash = :inputHash AND #paymentMode = :paymentMode AND #paymentId = :paymentId AND #executionId = :executionId AND #executionClaimId = :executionClaimId AND attribute_not_exists(#receiptId)",
            ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#id": "id", "#status": "status", "#quoteId": "quote_id", "#inputHash": "input_hash", "#paymentMode": "payment_mode", "#paymentId": "payment_id", "#executionId": "execution_id", "#executionClaimId": "execution_claim_id", "#receiptId": "receipt_id" },
            ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ":status": expectedJob.status, ":quoteId": expectedJob.quote_id, ":inputHash": expectedJob.input_hash, ":paymentMode": expectedJob.payment_mode, ":paymentId": expectedJob.payment_id, ":executionId": expectedJob.execution_id, ":executionClaimId": expectedJob.execution_claim_id },
          } },
          { Put: { TableName: table("Receipts"), Item: { id: receipt.receipt_id, ...receipt }, ConditionExpression: "attribute_not_exists(#id)", ExpressionAttributeNames: { "#id": "id" } } },
          { Put: { TableName: table("Revenue"), Item: { id: revenue.id, ...revenue }, ConditionExpression: "attribute_not_exists(#id)", ExpressionAttributeNames: { "#id": "id" } } },
        ];
        if (settlement) items.push({ Put: { TableName: table("Registry"), Item: { id: settlement.id, ...settlement }, ConditionExpression: "attribute_not_exists(#id)", ExpressionAttributeNames: { "#id": "id" } } });
        await client.send(new TransactWriteCommand({ ClientRequestToken: transactionToken, TransactItems: items }));
        return { payment: nextPayment, job: { ...expectedJob, ...jobJournalPatch(nextJob) }, receipt, revenue, ...(settlement ? { settlement } : {}) };
      },
      async get(collection, key) {
        const result = await client.send(new GetCommand({ TableName: table(collection), Key: { id: key }, ConsistentRead: true }));
        if (!result.Item) return null; return result.Item;
      },
      async reserveTreasuryConversion(reservation) {
        await client.send(new TransactWriteCommand(treasuryReservationTransaction(reservation, table)));
      },
      async reconcileTreasuryRevenue(reconciliation) {
        await client.send(new TransactWriteCommand(treasuryReconciliationTransaction(reconciliation, table)));
      },
      async transitionTreasuryConversion(execution) {
        await client.send(new TransactWriteCommand(treasuryExecutionTransaction(execution, table)));
      },
      async list(collection, { consistentRead = false } = {}) {
        const items = [];
        let ExclusiveStartKey;
        do {
          const result = await client.send(new ScanCommand({
            TableName: table(collection),
            ...(consistentRead ? { ConsistentRead: true } : {}),
            ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
          }));
          items.push(...(result.Items || []));
          ExclusiveStartKey = result.LastEvaluatedKey;
        } while (ExclusiveStartKey);
        return items;
      },
      async claim(collection, key, claim) {
        const result = await client.send(new UpdateCommand({
          TableName: table(collection),
          Key: { id: key },
          UpdateExpression: "SET #claimStartedAt = :claimStartedAt, #claimExpiresAt = :claimExpiresAt, #claimInstallationId = :claimInstallationId",
          ConditionExpression: "attribute_not_exists(#claimExpiresAt) OR #claimExpiresAt < :now",
          ExpressionAttributeNames: { "#claimStartedAt": "claim_started_at", "#claimExpiresAt": "claim_expires_at", "#claimInstallationId": "claim_installation_id" },
          ExpressionAttributeValues: { ":claimStartedAt": claim.claim_started_at, ":claimExpiresAt": claim.claim_expires_at, ":claimInstallationId": claim.claim_installation_id, ":now": new Date().toISOString() },
          ReturnValues: "ALL_NEW",
        }));
        return result.Attributes;
      },
      async prepareSellerSettlementBroadcast({ id, claimInstallationId, payout }) {
        const result = await client.send(new UpdateCommand({
          TableName: table("Registry"),
          Key: { id },
          UpdateExpression: "SET #status = :nextStatus, #payoutSignature = :signature, #signedTransaction = :signedTransaction, #lastValidBlockhash = :blockhash, #lastValidBlockHeight = :blockHeight",
          ConditionExpression: "attribute_exists(#id) AND #kind = :kind AND #status = :expectedStatus AND #claimInstallationId = :claimId AND #claimExpiresAt > :now",
          ExpressionAttributeNames: {
            "#id": "id", "#kind": "kind", "#status": "status", "#claimInstallationId": "claim_installation_id",
            "#claimExpiresAt": "claim_expires_at", "#payoutSignature": "payout_signature",
            "#signedTransaction": "signed_transaction_base64", "#lastValidBlockhash": "last_valid_blockhash",
            "#lastValidBlockHeight": "last_valid_block_height",
          },
          ExpressionAttributeValues: {
            ":kind": "seller_settlement", ":expectedStatus": "payable_pending_scheduled_settlement",
            ":nextStatus": "settlement_broadcast_pending", ":claimId": claimInstallationId,
            ":now": new Date().toISOString(), ":signature": payout.payout_signature,
            ":signedTransaction": payout.signed_transaction_base64, ":blockhash": payout.last_valid_blockhash,
            ":blockHeight": payout.last_valid_block_height,
          },
          ReturnValues: "ALL_NEW",
        }));
        return result.Attributes;
      },
      async revokePublicTradeMandate({ id, scope, signature, revokedAt }) {
        try {
          const result = await client.send(new UpdateCommand({
            TableName: table("Registry"),
            Key: { id },
            UpdateExpression: "SET #state = :revoked, #revokedAt = :revokedAt, #revocationSignature = :signature",
            ConditionExpression: "attribute_exists(#id) AND #kind = :kind AND #mandateDigest = :digest AND #mandateId = :mandateId AND #owner = :owner AND #agent = :agent AND attribute_not_exists(#revokedAt)",
            ExpressionAttributeNames: {
              "#id": "id", "#kind": "kind", "#state": "state", "#mandateDigest": "mandate_digest",
              "#mandateId": "mandate_id", "#owner": "owner", "#agent": "agent", "#revokedAt": "revoked_at",
              "#revocationSignature": "revocation_signature",
            },
            ExpressionAttributeValues: {
              ":kind": "public_trade_mandate", ":digest": scope.mandateDigest, ":mandateId": scope.mandateId,
              ":owner": scope.owner, ":agent": scope.agent, ":revoked": "revoked", ":revokedAt": revokedAt,
              ":signature": signature,
            },
            ReturnValues: "ALL_NEW",
          }));
          return { updated: true, record: result.Attributes };
        } catch (error) {
          if (error?.name !== "ConditionalCheckFailedException") throw error;
          const current = await this.get("Registry", id);
          const matches = current?.kind === "public_trade_mandate" && current.mandate_digest === scope.mandateDigest &&
            current.mandate_id === scope.mandateId && current.owner === scope.owner && current.agent === scope.agent;
          if (!matches) throw error;
          if (current.revoked_at) return { updated: false, record: current };
          throw error;
        }
      },
      async reservePublicTradeOrder({ mandateId, dailyId, orderId, scope, intent, limits, now }) {
        const toSafeNumber = (value) => {
          const result = Number(value);
          if (!Number.isSafeInteger(result) || result < 0) throw new Error("public trade reservation amount is invalid");
          return result;
        };
        const units = toSafeNumber(intent.reservedUnits), fee = toSafeNumber(intent.reservedFee);
        const maxTotalUnitsRemaining = toSafeNumber(limits.maxTotalUnits) - units;
        const maxTotalFeeRemaining = toSafeNumber(limits.maxTotalFee) - fee;
        const maxDailyUnitsRemaining = toSafeNumber(limits.maxDailyUnits) - units;
        const maxDailyFeeRemaining = toSafeNumber(limits.maxDailyFee) - fee;
        if ([maxTotalUnitsRemaining, maxTotalFeeRemaining, maxDailyUnitsRemaining, maxDailyFeeRemaining].some(value => value < 0))
          throw Object.assign(new Error("public trade mandate limit reached"), { name: "ConditionalCheckFailedException" });
        const order = { id: orderId, kind: "public_trade_order", mode: "public_trade", owner: scope.owner, agent: scope.agent,
          mandate_id: scope.mandateId, mandate_digest: scope.mandateDigest, reference: intent.reference,
          request_digest: intent.requestDigest, intent: intent.signedIntent, state: "reserved", created_at: new Date(now).toISOString(), expires_at: new Date(intent.expiresAt).toISOString() };
        try {
          await client.send(new TransactWriteCommand({ TransactItems: [
            { Update: { TableName: table("Registry"), Key: { id: mandateId },
              UpdateExpression: "ADD #orders :one, #totalUnits :units, #totalFee :fee",
              ConditionExpression: "#kind = :mandateKind AND #mandateDigest = :digest AND #mandateId = :mandateId AND #owner = :owner AND #agent = :agent AND attribute_not_exists(#revokedAt) AND #validFrom <= :now AND #expiresAt > :now AND (attribute_not_exists(#orders) OR #orders < :maxOrders) AND (attribute_not_exists(#totalUnits) OR #totalUnits <= :maxTotalUnitsRemaining) AND (attribute_not_exists(#totalFee) OR #totalFee <= :maxTotalFeeRemaining)",
              ExpressionAttributeNames: { "#kind": "kind", "#mandateDigest": "mandate_digest", "#mandateId": "mandate_id", "#owner": "owner", "#agent": "agent", "#revokedAt": "revoked_at", "#validFrom": "valid_from", "#expiresAt": "expires_at", "#orders": "usage_orders", "#totalUnits": "usage_total_units", "#totalFee": "usage_total_fee" },
              ExpressionAttributeValues: { ":mandateKind": "public_trade_mandate", ":digest": scope.mandateDigest, ":mandateId": scope.mandateId, ":owner": scope.owner, ":agent": scope.agent,
                ":now": now, ":one": 1, ":units": units, ":fee": fee, ":maxOrders": limits.maxOrders,
                ":maxTotalUnitsRemaining": maxTotalUnitsRemaining, ":maxTotalFeeRemaining": maxTotalFeeRemaining } } },
            { Update: { TableName: table("Registry"), Key: { id: dailyId },
              UpdateExpression: "SET #kind = if_not_exists(#kind, :dailyKind), #digest = if_not_exists(#digest, :digest), #day = if_not_exists(#day, :day) ADD #dailyUnits :units, #dailyFee :fee",
              ConditionExpression: "attribute_not_exists(#id) OR (#kind = :dailyKind AND #digest = :digest AND #day = :day AND (attribute_not_exists(#dailyUnits) OR #dailyUnits <= :maxDailyUnitsRemaining) AND (attribute_not_exists(#dailyFee) OR #dailyFee <= :maxDailyFeeRemaining))",
              ExpressionAttributeNames: { "#id": "id", "#kind": "kind", "#digest": "mandate_digest", "#day": "utc_day", "#dailyUnits": "usage_daily_units", "#dailyFee": "usage_daily_fee" },
              ExpressionAttributeValues: { ":dailyKind": "public_trade_daily_usage", ":digest": scope.mandateDigest, ":day": new Date(now).toISOString().slice(0, 10),
                ":units": units, ":fee": fee, ":maxDailyUnitsRemaining": maxDailyUnitsRemaining, ":maxDailyFeeRemaining": maxDailyFeeRemaining } } },
            { Put: { TableName: table("Registry"), Item: order,
              ConditionExpression: "attribute_not_exists(id)" } },
          ] }));
          return { replay: false, order };
        } catch (error) {
          const existing = await this.get("Registry", orderId);
          if (existing?.kind === "public_trade_order" && existing.mandate_digest === scope.mandateDigest && existing.request_digest === intent.requestDigest)
            return { replay: true, order: existing };
          if (error?.name === "TransactionCanceledException")
            throw Object.assign(new Error("public trade reservation failed its atomic mandate or budget condition"), { name: "ConditionalCheckFailedException" });
          throw error;
        }
      },
      async claimPublicTradeOrder({ id, mandateId, reference, scope, installationId, now, claimExpiresAt }) {
        try {
          const result = await client.send(new TransactWriteCommand({ TransactItems: [
            { ConditionCheck: { TableName: table("Registry"), Key: { id: mandateId },
              ConditionExpression: "#kind = :mandateKind AND #mandateDigest = :digest AND #mandateId = :mandateId AND #owner = :owner AND #agent = :agent AND attribute_not_exists(#revokedAt) AND #validFrom <= :now AND #expiresAt > :now",
              ExpressionAttributeNames: { "#kind": "kind", "#mandateDigest": "mandate_digest", "#mandateId": "mandate_id", "#owner": "owner", "#agent": "agent", "#revokedAt": "revoked_at", "#validFrom": "valid_from", "#expiresAt": "expires_at" },
              ExpressionAttributeValues: { ":mandateKind": "public_trade_mandate", ":digest": scope.mandateDigest, ":mandateId": scope.mandateId,
                ":owner": scope.owner, ":agent": scope.agent, ":now": now } } },
            { Update: { TableName: table("Registry"), Key: { id },
              UpdateExpression: "SET #state = :claimed, #claimInstallationId = :installationId, #claimStartedAt = :startedAt, #claimExpiresAt = :expiresAt",
              ConditionExpression: "#kind = :orderKind AND #mandateDigest = :digest AND #reference = :reference AND (#state = :reserved OR (#state = :claimed AND (#claimExpiresAt <= :now OR (#claimInstallationId = :installationId AND #claimExpiresAt > :now)))) AND #orderExpiresAt > :now",
              ExpressionAttributeNames: { "#kind": "kind", "#mandateDigest": "mandate_digest", "#reference": "reference", "#state": "state", "#claimInstallationId": "claim_installation_id", "#claimStartedAt": "claim_started_at", "#claimExpiresAt": "claim_expires_at", "#orderExpiresAt": "expires_at" },
              ExpressionAttributeValues: { ":orderKind": "public_trade_order", ":digest": scope.mandateDigest, ":reference": reference,
                ":reserved": "reserved", ":claimed": "claimed", ":installationId": installationId, ":startedAt": new Date(now).toISOString(),
                ":expiresAt": new Date(claimExpiresAt).toISOString(), ":now": new Date(now).toISOString() } } },
          ] }));
          const order = await this.get("Registry", id);
          return order;
        } catch (error) {
          if (error?.name === "TransactionCanceledException")
            throw Object.assign(new Error("public trade claim failed its mandate or lease condition"), { name: "ConditionalCheckFailedException" });
          throw error;
        }
      },
      async beginPublicTradeOrder({ id, mandateId, reference, requestDigest, scope, installationId, now }) {
        try {
          await client.send(new TransactWriteCommand({ TransactItems: [
            { ConditionCheck: { TableName: table("Registry"), Key: { id: mandateId },
              ConditionExpression: "#kind = :mandateKind AND #mandateDigest = :digest AND #mandateId = :mandateId AND #owner = :owner AND #agent = :agent AND attribute_not_exists(#revokedAt) AND #validFrom <= :now AND #expiresAt > :now",
              ExpressionAttributeNames: { "#kind": "kind", "#mandateDigest": "mandate_digest", "#mandateId": "mandate_id", "#owner": "owner", "#agent": "agent", "#revokedAt": "revoked_at", "#validFrom": "valid_from", "#expiresAt": "expires_at" },
              ExpressionAttributeValues: { ":mandateKind": "public_trade_mandate", ":digest": scope.mandateDigest, ":mandateId": scope.mandateId,
                ":owner": scope.owner, ":agent": scope.agent, ":now": now } } },
            { Update: { TableName: table("Registry"), Key: { id },
              UpdateExpression: "SET #state = :signing, #signingStartedAt = :startedAt REMOVE #claimExpiresAt",
              ConditionExpression: "#kind = :orderKind AND #mandateDigest = :digest AND #reference = :reference AND #requestDigest = :requestDigest AND #state = :claimed AND #claimInstallationId = :installationId AND #claimExpiresAt > :now AND #orderExpiresAt > :now",
              ExpressionAttributeNames: { "#kind": "kind", "#mandateDigest": "mandate_digest", "#reference": "reference", "#requestDigest": "request_digest", "#state": "state", "#claimInstallationId": "claim_installation_id", "#claimExpiresAt": "claim_expires_at", "#orderExpiresAt": "expires_at", "#signingStartedAt": "signing_started_at" },
              ExpressionAttributeValues: { ":orderKind": "public_trade_order", ":digest": scope.mandateDigest, ":reference": reference,
                ":requestDigest": requestDigest, ":claimed": "claimed", ":signing": "signing", ":installationId": installationId,
                ":startedAt": new Date(now).toISOString(), ":now": new Date(now).toISOString() } } },
          ] }));
          return { replay: false, order: await this.get("Registry", id) };
        } catch (error) {
          if (error?.name !== "TransactionCanceledException") throw error;
          const order = await this.get("Registry", id);
          if (order?.kind === "public_trade_order" && order.mandate_digest === scope.mandateDigest &&
              order.reference === reference && order.request_digest === requestDigest && order.state === "signing" &&
              order.claim_installation_id === installationId) return { replay: true, order };
          throw Object.assign(new Error("public trade signing transition failed its mandate or claim condition"), { name: "ConditionalCheckFailedException" });
        }
      },
      async pendingPublicTradeOrders({ scope, installationId, now, limit = 3 }) {
        const items = [];
        let ExclusiveStartKey;
        do {
          const result = await client.send(new ScanCommand({
            TableName: table("Registry"),
            Limit: 100,
            FilterExpression: "#kind = :kind AND #digest = :digest AND #expiresAt > :now AND (#state = :reserved OR (#state = :claimed AND (#claimExpiresAt <= :now OR (#claimId = :installationId AND #claimExpiresAt > :now))))",
            ExpressionAttributeNames: { "#kind": "kind", "#digest": "mandate_digest", "#expiresAt": "expires_at", "#state": "state", "#claimId": "claim_installation_id", "#claimExpiresAt": "claim_expires_at" },
            ExpressionAttributeValues: { ":kind": "public_trade_order", ":digest": scope.mandateDigest, ":now": new Date(now).toISOString(),
              ":reserved": "reserved", ":claimed": "claimed", ":installationId": installationId },
            ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
          }));
          items.push(...(result.Items || []));
          ExclusiveStartKey = result.LastEvaluatedKey;
        } while (items.length < limit && ExclusiveStartKey);
        return items.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).slice(0, limit);
      },
      async update(collection, key, fn) {
        const current = await this.get(collection, key); const next = await fn(current);
        await this.put(collection, key, next);
        return next;
      },
      async updatePrivatePayCheckout({ paymentId, requestId, payer, requestKey, changes, onlyIfUnpaid = false }) {
        const paymentKey = `privatepay_checkout_${paymentId}`;
        const keys = [...new Set([paymentKey, requestKey])];
        const makeUpdate = (key) => {
          const names = { "#id": "id", "#paymentId": "payment_id", "#requestId": "request_id", "#payer": "payer", "#state": "state" };
          const values = { ":paymentId": paymentId, ":requestId": requestId, ":payer": payer };
          const sets = Object.entries(changes).filter(([, value]) => value !== undefined).map(([field, value], index) => {
            names[`#field${index}`] = field;
            values[`:field${index}`] = value;
            return `#field${index} = :field${index}`;
          });
          if (!sets.length) throw new Error("PrivatePAY checkout update must contain at least one field.");
          const unpaid = onlyIfUnpaid
            ? " AND (attribute_not_exists(#state) OR (#state <> :paid AND #state <> :settled))"
            : "";
          if (onlyIfUnpaid) {
            values[":paid"] = "paid";
            values[":settled"] = "settled";
          }
          return {
            Update: {
              TableName: table("Payments"),
              Key: { id: key },
              UpdateExpression: `SET ${sets.join(", ")}`,
              ConditionExpression: `attribute_exists(#id) AND #paymentId = :paymentId AND #requestId = :requestId AND #payer = :payer${unpaid}`,
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
            },
          };
        };
        try {
          await client.send(new TransactWriteCommand({ TransactItems: keys.map(makeUpdate) }));
          return { updated: true, request_updated: keys.includes(requestKey) };
        } catch (error) {
          if (error?.name !== "TransactionCanceledException") throw error;

          // A newer request may now occupy the reusable request key. Never overwrite it;
          // update the immutable payment-id record only, and only if its binding still matches.
          const requestRecord = await this.get("Payments", requestKey);
          if (onlyIfUnpaid && requestRecord?.payment_id === paymentId && requestRecord.request_id === requestId &&
              requestRecord.payer === payer && ["paid", "settled"].includes(requestRecord.state)) {
            return { updated: false, request_updated: false };
          }
          try {
            await client.send(new UpdateCommand(makeUpdate(paymentKey).Update));
            return { updated: true, request_updated: false };
          } catch (fallbackError) {
            if (fallbackError?.name === "ConditionalCheckFailedException") {
              return { updated: false, request_updated: false };
            }
            throw fallbackError;
          }
        }
      },
      async consumePdaoCredit({ entitlementId, claimId, creditAppliedUsd, requestLimit, serviceId, servicePrice }) {
        const credit = Number(creditAppliedUsd);
        const claimKey = `pdao_benefit_claim_${claimId}`;
        const nowIso = new Date().toISOString();
        try {
          await client.send(new TransactWriteCommand({
            TransactItems: [
              { Put: {
                TableName: table("Registry"),
                Item: { id: claimKey, kind: "pdao_benefit_claim", entitlement_id: entitlementId, created_at: nowIso },
                ConditionExpression: "attribute_not_exists(id)",
              } },
              { Update: {
                TableName: table("Registry"),
                Key: { id: entitlementId },
                UpdateExpression: "SET #remaining = #remaining - :credit, #lastService = :serviceId, #lastPrice = :servicePrice, #lastAt = :now ADD #used :one",
                ConditionExpression: "attribute_exists(id) AND #remaining >= :credit AND #used < :requestLimit",
                ExpressionAttributeNames: { "#remaining": "credit_remaining_usd", "#used": "credit_requests_used", "#lastService": "last_benefit_service_id", "#lastPrice": "last_benefit_price_usd", "#lastAt": "last_benefit_consumed_at" },
                ExpressionAttributeValues: { ":credit": credit, ":one": 1, ":requestLimit": Number(requestLimit || 0), ":serviceId": serviceId || null, ":servicePrice": Number(servicePrice || 0), ":now": nowIso },
              } },
            ],
          }));
          const current = await client.send(new GetCommand({ TableName: table("Registry"), Key: { id: entitlementId }, ConsistentRead: true }));
          return { consumed: true, credit_applied_usd: credit, credit_requests_used: Number(current.Item?.credit_requests_used || 0), credit_remaining_usd: Number(current.Item?.credit_remaining_usd || 0) };
        } catch (error) {
          const claim = await client.send(new GetCommand({ TableName: table("Registry"), Key: { id: claimKey }, ConsistentRead: true }));
          if (claim.Item) return { consumed: false, reason: "already_consumed" };
          const current = await client.send(new GetCommand({ TableName: table("Registry"), Key: { id: entitlementId }, ConsistentRead: true }));
          if (Number(current.Item?.credit_remaining_usd || 0) < credit || Number(current.Item?.credit_requests_used || 0) >= Number(requestLimit || 0))
            return { consumed: false, reason: "credit_unavailable", credit_remaining_usd: Number(current.Item?.credit_remaining_usd || 0), credit_requests_used: Number(current.Item?.credit_requests_used || 0) };
          throw error;
        }
      },
      async consumeRateLimit(key, limit, windowMs) {
        const bucket = Math.floor(Date.now() / windowMs);
        const expiresAt = Math.floor(((bucket + 1) * windowMs) / 1000);
        const result = await client.send(new UpdateCommand({
          TableName: table("RateLimits"),
          Key: { id: `${key}:${expiresAt}` },
          UpdateExpression: "ADD #count :one SET #expiresAt = :expiresAt",
          ExpressionAttributeNames: { "#count": "count", "#expiresAt": "expiresAt" },
          ExpressionAttributeValues: { ":one": 1, ":expiresAt": expiresAt },
          ReturnValues: "UPDATED_NEW",
        }));
        const count = Number(result.Attributes?.count || 0);
        return { allowed: count <= limit, retryAfterSeconds: Math.max(1, expiresAt - Math.floor(Date.now() / 1000)) };
      }
    };
  } catch (error) {
    if (process.env.AGENT_EXCHANGE_TEST_MODE === "true") return new MemoryStore();
    throw new Error(`DynamoDB storage unavailable: ${error.message}`);
  }
}

export const newId = (prefix) => `${prefix}_${randomUUID()}`;
