import assert from "node:assert/strict";
import test from "node:test";

import { getConfig } from "../src/config.mjs";
import { geminiProviderStatus, runGeminiInference } from "../src/gemini.mjs";

const configured = {
  geminiEnabled: true,
  geminiApiKey: "unit-test-key-not-real",
  geminiModel: "gemini-3.1-flash-lite",
  geminiTimeoutMs: 1000,
};

test("Gemini synthesis is bounded and keeps credentials out of the URL", async () => {
  let request;
  const result = await runGeminiInference(configured, { evidence: "fact" }, {
    fetchImpl: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Evidence-only summary." }] }, finishReason: "STOP" }],
        usageMetadata: { totalTokenCount: 11 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
  assert.equal(request.init.headers["x-goog-api-key"], configured.geminiApiKey);
  assert.doesNotMatch(request.url, /unit-test-key/);
  assert.match(request.body.systemInstruction.parts[0].text, /Never authorize transactions/);
  assert.equal(request.body.generationConfig.temperature, 0);
  assert.equal(request.body.generationConfig.maxOutputTokens, 512);
  assert.equal(result.provider, "google-gemini");
  assert.equal(result.status, "completed");
  assert.equal(result.result, "Evidence-only summary.");
  assert.equal(result.usage.totalTokens, 11);
});

test("Gemini provider is fail-closed when disabled or missing credentials", async () => {
  assert.equal(geminiProviderStatus({ geminiEnabled: false, geminiModel: "m" }).status, "disabled");
  assert.equal(geminiProviderStatus({ geminiEnabled: true, geminiModel: "m", geminiApiKey: "" }).status, "misconfigured");
  assert.equal(geminiProviderStatus({ geminiEnabled: true, geminiModel: "m", geminiApiKey: "too-short" }).status, "misconfigured");
  const disabled = await runGeminiInference({ geminiEnabled: false, geminiModel: "m" }, {});
  assert.equal(disabled.result, null);
  await assert.rejects(
    runGeminiInference({ geminiEnabled: true, geminiModel: "m", geminiApiKey: "" }, {}),
    { name: "GeminiConfigurationError" },
  );
});

test("Gemini configuration uses the dedicated secret environment without enabling itself", () => {
  const disabled = getConfig({ PDAO_AI_GEMINI_API_KEY: "a".repeat(39) });
  assert.equal(disabled.geminiEnabled, false);
  assert.equal(disabled.geminiApiKey, "a".repeat(39));
  const enabled = getConfig({
    PDAO_GEMINI_ENABLED: "true",
    PDAO_AI_GEMINI_API_KEY: "b".repeat(39),
    PDAO_AI_GEMINI_MODEL_ID: "gemini-test-model",
    PDAO_AI_GEMINI_TIMEOUT_MS: "5000",
  });
  assert.equal(enabled.geminiEnabled, true);
  assert.equal(enabled.geminiModel, "gemini-test-model");
  assert.equal(enabled.geminiTimeoutMs, 5000);
});

test("Gemini errors never include provider bodies or API keys", async () => {
  await assert.rejects(
    runGeminiInference(configured, {}, {
      fetchImpl: async () => new Response("unit-test-key-not-real provider details", { status: 429 }),
    }),
    (error) => {
      assert.equal(error.message, "Gemini API returned HTTP 429");
      assert.doesNotMatch(error.message, /unit-test-key|provider details/i);
      return true;
    },
  );
});
