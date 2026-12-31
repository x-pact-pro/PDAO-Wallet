import { createHash } from "node:crypto";
import { MemoryStore } from "./storage.mjs";

const clone = (value) => structuredClone(value);
const keyOf = ({ collection, id }) => `${collection}\0${id}`;

export function firestoreDocumentId(collection, id) {
  if (typeof collection !== "string" || !/^[A-Za-z][A-Za-z0-9]{1,40}$/.test(collection))
    throw new Error("invalid Firestore collection name");
  if (typeof id !== "string" || id.length < 1 || id.length > 1024)
    throw new Error("invalid Firestore record id");
  return createHash("sha256").update(collection).update("\0").update(id).digest("hex");
}

function asConditional(error) {
  if (error?.name === "Error" && /conditional/i.test(error.message || "")) error.name = "ConditionalCheckFailedException";
  return error;
}

export class FirestoreStore {
  constructor({ firestore, collectionName = "agentExchangeItems" }) {
    if (!firestore?.collection || !firestore?.runTransaction) throw new Error("Firestore client is required");
    this.firestore = firestore;
    this.documents = firestore.collection(collectionName);
  }

  ref(collection, id) { return this.documents.doc(firestoreDocumentId(collection, id)); }

  stored(collection, item, previous) {
    return {
      table: collection,
      sourceTable: previous?.sourceTable || `gcp:${collection}`,
      sourceSequence: previous?.sourceSequence || "0",
      sourceAuthority: "gcp",
      item: clone(item),
      updatedAt: new Date().toISOString(),
    };
  }

  async memoryTransaction(entries, mutator, writeEntries) {
    const unique = [...new Map(entries.map(entry => [keyOf(entry), entry])).values()];
    const writes = [...new Map(writeEntries.map(entry => [keyOf(entry), entry])).values()];
    try {
      return await this.firestore.runTransaction(async transaction => {
        const refs = unique.map(entry => this.ref(entry.collection, entry.id));
        const snapshots = refs.length ? await transaction.getAll(...refs) : [];
        const previous = new Map();
        const memory = new MemoryStore();
        snapshots.forEach((snapshot, index) => {
          const entry = unique[index];
          if (!snapshot.exists) return;
          const data = snapshot.data();
          previous.set(keyOf(entry), data);
          if (data?.item) memory.map(entry.collection).set(entry.id, clone(data.item));
        });
        const result = await mutator(memory);
        for (const entry of writes) {
          const item = memory.map(entry.collection).get(entry.id);
          if (item !== undefined) transaction.set(
            this.ref(entry.collection, entry.id),
            this.stored(entry.collection, item, previous.get(keyOf(entry))),
          );
        }
        return clone(result);
      });
    } catch (error) {
      throw asConditional(error);
    }
  }

  async put(collection, key, value, condition = false) {
    const entry = { collection, id: key };
    return this.memoryTransaction([entry], memory => memory.put(collection, key, value, condition), [entry]);
  }

  async putJobAndQuote(job, quote) {
    const entries = [
      { collection: "Jobs", id: job.id },
      { collection: "Quotes", id: quote.quote_id },
    ];
    return this.memoryTransaction(entries, memory => memory.putJobAndQuote(job, quote), entries);
  }

  async putExternalJobAndQuote(job, quote) { return this.putJobAndQuote(job, quote); }

  async reservePaymentForJob(input) {
    const entries = [
      { collection: "Payments", id: input.payment.id },
      { collection: "Jobs", id: input.expectedJob.id },
    ];
    return this.memoryTransaction(entries, memory => memory.reservePaymentForJob(input), entries);
  }

  async transitionPaymentJob(input) {
    const entries = [
      { collection: "Payments", id: input.expectedPayment.id },
      { collection: "Jobs", id: input.expectedJob.id },
    ];
    return this.memoryTransaction(entries, memory => memory.transitionPaymentJob(input), entries);
  }

  async finalizePaidJob(input) {
    const entries = [
      { collection: "Payments", id: input.expectedPayment.id },
      { collection: "Jobs", id: input.expectedJob.id },
      { collection: "Receipts", id: input.receipt.receipt_id },
      { collection: "Revenue", id: input.revenue.id },
      ...(input.settlement ? [{ collection: "Registry", id: input.settlement.id }] : []),
    ];
    return this.memoryTransaction(entries, memory => memory.finalizePaidJob(input), entries);
  }

  async get(collection, key) {
    const snapshot = await this.ref(collection, key).get();
    return snapshot.exists && snapshot.data()?.item ? clone(snapshot.data().item) : null;
  }

  async list(collection) {
    const snapshot = await this.documents.where("table", "==", collection).get();
    return snapshot.docs.map(document => clone(document.data().item)).filter(Boolean);
  }

  async reserveTreasuryConversion(reservation) {
    const entries = [
      { collection: "Registry", id: reservation.batch.id },
      ...reservation.claims.map(item => ({ collection: "Registry", id: item.id })),
      ...reservation.checks.map(check => ({ collection: check.collection, id: check.id })),
    ];
    const writes = [
      { collection: "Registry", id: reservation.batch.id },
      ...reservation.claims.map(item => ({ collection: "Registry", id: item.id })),
    ];
    return this.memoryTransaction(entries, memory => memory.reserveTreasuryConversion(reservation), writes);
  }

  async reconcileTreasuryRevenue(reconciliation) {
    const entries = [
      { collection: "Revenue", id: reconciliation.record.id },
      { collection: "Registry", id: reconciliation.journal.id },
      ...reconciliation.absentIds.map(id => ({ collection: "Registry", id })),
      ...reconciliation.checks.map(check => ({ collection: check.collection, id: check.id })),
    ];
    const writes = [
      { collection: "Revenue", id: reconciliation.record.id },
      { collection: "Registry", id: reconciliation.journal.id },
    ];
    return this.memoryTransaction(entries, memory => memory.reconcileTreasuryRevenue(reconciliation), writes);
  }

  async transitionTreasuryConversion(execution) {
    const entries = [
      { collection: "Registry", id: execution.batch.id },
      { collection: "Registry", id: execution.next.id },
      ...execution.claims.map(item => ({ collection: "Registry", id: item.id })),
      ...(execution.checks || []).map(check => ({ collection: check.collection, id: check.id })),
    ];
    const writes = [
      { collection: "Registry", id: execution.next.id },
      ...execution.claims.map(item => ({ collection: "Registry", id: item.id })),
    ];
    return this.memoryTransaction(entries, memory => memory.transitionTreasuryConversion(execution), writes);
  }

  async claim(collection, key, claim) {
    const entry = { collection, id: key };
    return this.memoryTransaction([entry], memory => memory.claim(collection, key, claim), [entry]);
  }

  async prepareSellerSettlementBroadcast(input) {
    const entry = { collection: "Registry", id: input.id };
    return this.memoryTransaction([entry], memory => memory.prepareSellerSettlementBroadcast(input), [entry]);
  }

  async revokePublicTradeMandate(input) {
    const entry = { collection: "Registry", id: input.id };
    return this.memoryTransaction([entry], memory => memory.revokePublicTradeMandate(input), [entry]);
  }

  async reservePublicTradeOrder(input) {
    const entries = [input.mandateId, input.dailyId, input.orderId].map(id => ({ collection: "Registry", id }));
    return this.memoryTransaction(entries, memory => memory.reservePublicTradeOrder(input), entries);
  }

  async claimPublicTradeOrder(input) {
    const entries = [input.mandateId, input.id].map(id => ({ collection: "Registry", id }));
    return this.memoryTransaction(entries, memory => memory.claimPublicTradeOrder(input), [{ collection: "Registry", id: input.id }]);
  }

  async beginPublicTradeOrder(input) {
    const entries = [input.mandateId, input.id].map(id => ({ collection: "Registry", id }));
    return this.memoryTransaction(entries, memory => memory.beginPublicTradeOrder(input), [{ collection: "Registry", id: input.id }]);
  }

  async pendingPublicTradeOrders(input) {
    const registry = await this.list("Registry");
    const memory = new MemoryStore();
    for (const item of registry) memory.map("Registry").set(item.id, item);
    return memory.pendingPublicTradeOrders(input);
  }

  async update(collection, key, fn) {
    const entry = { collection, id: key };
    return this.memoryTransaction([entry], async memory => {
      const current = await memory.get(collection, key);
      const next = await fn(current);
      await memory.put(collection, key, next);
      return next;
    }, [entry]);
  }

  async updatePrivatePayCheckout(input) {
    const paymentKey = `privatepay_checkout_${input.paymentId}`;
    const entries = [...new Set([paymentKey, input.requestKey])].map(id => ({ collection: "Payments", id }));
    return this.memoryTransaction(entries, memory => memory.updatePrivatePayCheckout(input), entries);
  }

  async consumePdaoCredit(input) {
    const claimKey = `pdao_benefit_claim_${input.claimId}`;
    const entries = [input.entitlementId, claimKey].map(id => ({ collection: "Registry", id }));
    const result = await this.memoryTransaction(entries, memory => memory.consumePdaoCredit(input), entries);
    return result;
  }

  async consumeRateLimit(key, limit, windowMs) {
    const bucket = Math.floor(Date.now() / windowMs);
    const expiresAt = Math.floor(((bucket + 1) * windowMs) / 1000);
    const id = `${key}:${expiresAt}`;
    const entry = { collection: "RateLimits", id };
    return this.memoryTransaction([entry], async memory => {
      const current = await memory.get("RateLimits", id);
      const count = Number(current?.count || 0) + 1;
      await memory.put("RateLimits", id, { id, count, expiresAt });
      return { allowed: count <= limit, retryAfterSeconds: Math.max(1, expiresAt - Math.floor(Date.now() / 1000)) };
    }, [entry]);
  }
}

export async function createFirestoreStore(config, options = {}) {
  let firestore = options.firestore;
  if (!firestore) {
    const { Firestore } = await import("@google-cloud/firestore");
    firestore = new Firestore({
      projectId: config.firestoreProjectId || process.env.GOOGLE_CLOUD_PROJECT,
      databaseId: config.firestoreDatabaseId || "pdao-wallet-shadow",
    });
  }
  return new FirestoreStore({
    firestore,
    collectionName: config.firestoreCollection || "agentExchangeItems",
  });
}
