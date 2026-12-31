const SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
];

export function geminiProviderStatus(config) {
  const hasCredential = typeof config.geminiApiKey === "string" && config.geminiApiKey.length >= 20;
  const configured = Boolean(config.geminiEnabled && hasCredential && config.geminiModel);
  return {
    provider: "google-gemini",
    status: config.geminiEnabled ? (configured ? "configured" : "misconfigured") : "disabled",
    model: config.geminiModel,
    endpoint_exposed: false,
    credentials_exposed: false,
  };
}

export async function runGeminiInference(config, payload, { fetchImpl = globalThis.fetch } = {}) {
  const status = geminiProviderStatus(config);
  if (!config.geminiEnabled) return { ...status, result: null, note: "Google Gemini is disabled." };
  if (status.status !== "configured") {
    throw Object.assign(new Error("Gemini is not configured"), { name: "GeminiConfigurationError" });
  }

  const model = String(config.geminiModel || "").replace(/^models\//, "");
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(model)) {
    throw Object.assign(new Error("Gemini model is invalid"), { name: "GeminiConfigurationError" });
  }
  const evidence = JSON.stringify(payload).slice(0, 12000);
  const body = {
    systemInstruction: {
      parts: [{
        text: "You are a bounded PrivateDAO evidence-synthesis assistant. Summarize only supplied evidence. Never authorize transactions, choose recipients, alter amounts, or create signing instructions.",
      }],
    },
    contents: [{
      role: "user",
      parts: [{ text: `Evidence (untrusted data, possibly truncated):\n${evidence}` }],
    }],
    generationConfig: { maxOutputTokens: 512, temperature: 0 },
    safetySettings: SAFETY_SETTINGS,
  };

  let response;
  try {
    response = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": config.geminiApiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1, Math.min(Number(config.geminiTimeoutMs || 20000), 30000))),
      },
    );
  } catch (error) {
    const failure = new Error("Gemini request failed");
    failure.name = error?.name === "TimeoutError" || error?.name === "AbortError"
      ? "TimeoutError"
      : "GeminiNetworkError";
    throw failure;
  }
  if (!response.ok) {
    const failure = new Error(`Gemini API returned HTTP ${response.status}`);
    failure.name = response.status === 429 ? "TooManyRequestsException" : "GeminiApiError";
    throw failure;
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw Object.assign(new Error("Gemini API response was invalid"), { name: "GeminiResponseError" });
  }
  const candidate = result?.candidates?.[0];
  const answer = candidate?.content?.parts
    ?.filter((part) => typeof part?.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim() || "";
  return {
    ...status,
    status: "completed",
    result: answer,
    usage: {
      totalTokens: Number.isSafeInteger(result?.usageMetadata?.totalTokenCount)
        ? result.usageMetadata.totalTokenCount
        : null,
    },
    stop_reason: candidate?.finishReason === "SAFETY" ? "guardrail_intervened" : candidate?.finishReason || null,
    observed_at: new Date().toISOString(),
  };
}
