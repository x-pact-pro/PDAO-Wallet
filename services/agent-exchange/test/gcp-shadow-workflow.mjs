import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflowUrl = new URL("../../../.github/workflows/gcp-agent-exchange-shadow.yml", import.meta.url);

test("GCP Agent Exchange candidate declares its provider configuration and secret references", async () => {
  const workflow = await readFile(workflowUrl, "utf8");

  for (const required of [
    "AGENT_EXCHANGE_STORAGE_PROVIDER=firestore",
    "AGENT_EXCHANGE_FIRESTORE_PROJECT_ID=$PROJECT_ID",
    "AGENT_EXCHANGE_FIRESTORE_DATABASE=pdao-wallet-shadow",
    "AGENT_EXCHANGE_SHADOW_READ_ONLY=true",
    "AGENT_EXCHANGE_TELEMETRY_DISABLED=true",
    "BEDROCK_ENABLED=false",
    "PDAO_GEMINI_ENABLED=true",
    "AGENT_EXCHANGE_SOLANA_RPC_SECRET=pdao-agent-exchange-solana-rpc:latest",
    "AGENT_EXCHANGE_ADMIN_SECRET=pdao-agent-exchange-admin:latest",
    "AGENT_EXCHANGE_GITHUB_SECRET=pdao-agent-exchange-github:latest",
    "AGENT_EXCHANGE_MONGODB_SECRET=pdao-agent-exchange-mongodb:latest",
    "AGENT_EXCHANGE_PAYOUT_SECRET=pdao-agent-exchange-payout:latest",
    "AGENT_EXCHANGE_PRIVATEPAY_SECRET=pdao-agent-exchange-privatepay:latest",
    "PDAO_AI_GEMINI_API_KEY=pdao-wallet-gemini-api-key:latest",
  ]) assert.match(workflow, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  assert.match(workflow, /--update-env-vars=/);
  assert.match(workflow, /--update-secrets=/);
  assert.doesNotMatch(workflow, /--set-env-vars=/);
  assert.doesNotMatch(workflow, /--set-secrets=/);
});
