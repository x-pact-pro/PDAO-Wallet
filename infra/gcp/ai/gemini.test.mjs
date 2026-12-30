import assert from "node:assert/strict";
import test from "node:test";
import { generateGeminiReply } from "../gemini.mjs";

test("sends normalized PDAO prompts to Gemini without putting the key in the URL", async () => {
  let request;
  const result = await generateGeminiReply({
    modelId: "gemini-3.1-flash-lite",
    system: [{ text: "Use supplied facts only." }],
    messages: [
      { role: "user", content: [{ text: "What is PDAO Wallet?" }] },
      { role: "assistant", content: [{ text: "A self-custody wallet." }] },
      { role: "user", content: [{ text: "Summarize it." }] },
    ],
    inferenceConfig: { maxTokens: 180, temperature: 0.2 },
  }, {
    apiKey: "unit-test-key-not-real",
    fetchImpl: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "A self-custody wallet." }] }, finishReason: "STOP" }],
        usageMetadata: { totalTokenCount: 17 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
  assert.equal(request.init.headers["x-goog-api-key"], "unit-test-key-not-real");
  assert.equal(request.init.method, "POST");
  assert.equal(request.body.systemInstruction.parts[0].text, "Use supplied facts only.");
  assert.equal(request.body.contents[1].role, "model");
  assert.equal(request.body.contents[2].role, "user");
  assert.equal(request.body.generationConfig.maxOutputTokens, 180);
  assert.equal(result.output.message.content[0].text, "A self-custody wallet.");
  assert.equal(result.usage.totalTokens, 17);
  assert.equal(result.stopReason, "STOP");
});

test("does not expose provider error bodies or keys", async () => {
  let message = "";
  try {
    await generateGeminiReply({
      modelId: "gemini-3.1-flash-lite",
      messages: [{ role: "user", content: [{ text: "hello" }] }],
    }, {
      apiKey: "unit-test-key-not-real",
      fetchImpl: async () => new Response("unit-test-key-not-real provider detail", { status: 429 }),
    });
  } catch (error) {
    message = error.message;
  }
  assert.equal(message, "Gemini API returned HTTP 429");
  assert.doesNotMatch(message, /unit-test-key|provider detail/i);
});
