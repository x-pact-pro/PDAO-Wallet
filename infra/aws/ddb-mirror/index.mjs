import { createHash } from "node:crypto";
import { Firestore, Timestamp } from "@google-cloud/firestore";

const projectId = process.env.GOOGLE_CLOUD_PROJECT;
const databaseId = process.env.PDAO_WALLET_FIRESTORE_DATABASE || "pdao-wallet-shadow";
if (!projectId) throw new Error("GOOGLE_CLOUD_PROJECT is required");
const firestore = new Firestore({ projectId, databaseId });
const supportedTables = new Set([
  "pdao-wallet-beta",
  "pdao-wallet-ai-quotas",
  "pdao-wallet-beta-public-trade-limits",
  "pdao-wallet-agent-bot-config",
]);

function refFor(table, image) {
  const pk = image?.pk?.S;
  const agentSub = image?.agentSub?.S;
  const resourceKey = image?.resourceKey?.S;
  let identity;
  if (table === "pdao-wallet-agent-bot-config" &&
    typeof agentSub === "string" && agentSub && agentSub.length <= 1024 &&
    typeof resourceKey === "string" && resourceKey && resourceKey.length <= 1024) {
    if (image.pk !== undefined) throw new Error("invalid_partition_key");
    identity = `${agentSub}\0${resourceKey}`;
  } else if (table !== "pdao-wallet-agent-bot-config" &&
    typeof pk === "string" && pk && pk.length <= 1024) identity = pk;
  else throw new Error("invalid_partition_key");
  const id = createHash("sha256").update(table).update("\0").update(identity).digest("hex");
  return firestore.collection("walletItems").doc(id);
}

function toRecord(table, image, sequence) {
  const record = { table, item: image, sourceSequence: sequence };
  const rawExpiry = image?.expiresAt?.N;
  if (typeof rawExpiry === "string" && /^\d+$/.test(rawExpiry)) {
    const seconds = Number(rawExpiry);
    if (Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 8_640_000_000_000) {
      record.ttlExpiresAt = Timestamp.fromMillis(seconds * 1000);
    }
  }
  return record;
}

async function applyRecord(record) {
  const table = record.eventSourceARN?.match(/:table\/([^/]+)\//)?.[1];
  if (!supportedTables.has(table)) return;
  const event = record.eventName;
  const image = event === "REMOVE" ? record.dynamodb?.OldImage : record.dynamodb?.NewImage;
  if (!image) throw new Error("missing_image");
  const sequence = record.dynamodb?.SequenceNumber;
  if (typeof sequence !== "string" || !/^\d+$/.test(sequence)) throw new Error("invalid_sequence");
  const ref = refFor(table, image);
  await firestore.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const previous = snapshot.exists ? snapshot.data().sourceSequence : undefined;
    if (typeof previous === "string" && BigInt(previous) >= BigInt(sequence)) return;
    if (event === "REMOVE") tx.delete(ref);
    else if (event === "INSERT" || event === "MODIFY") tx.set(ref, toRecord(table, image, sequence));
    else throw new Error("unsupported_event");
  });
}

export async function handler(event) {
  if (event?.probe === true) {
    const collections = await firestore.listCollections();
    return { status: "ok", firestoreCollections: collections.length };
  }
  const failures = [];
  for (const record of event?.Records || []) {
    try { await applyRecord(record); }
    catch (error) {
      console.error("PDAO_WALLET_DDB_MIRROR_RECORD_FAILED", {
        eventID: record?.eventID || "unknown",
        error: error?.name || "Error",
      });
      failures.push({ itemIdentifier: record?.eventID });
    }
  }
  return { batchItemFailures: failures };
}
