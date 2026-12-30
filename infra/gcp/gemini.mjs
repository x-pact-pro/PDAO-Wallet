const SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
];

export async function generateGeminiReply(input, {
  apiKey,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof apiKey !== "string" || apiKey.length < 20) {
    throw Object.assign(new Error("Gemini API key is not configured"), { name: "GeminiConfigurationError" });
  }
  const modelId = String(input?.modelId || "");
  const model = modelId.replace(/^models\//, "");
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(model)) {
    throw Object.assign(new Error("Gemini model is not configured"), { name: "GeminiConfigurationError" });
  }
  const contents = (Array.isArray(input?.messages) ? input.messages : []).map(message => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: (Array.isArray(message.content) ? message.content : [])
      .filter(part => typeof part?.text === "string")
      .map(part => ({ text: part.text })),
  }));
  if (!contents.length || contents.some(item => !item.parts.length)) {
    throw Object.assign(new Error("Gemini request has no text content"), { name: "GeminiRequestError" });
  }
  const systemParts = (Array.isArray(input?.system) ? input.system : [])
    .filter(part => typeof part?.text === "string")
    .map(part => ({ text: part.text }));
  const body = {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    generationConfig: {
      maxOutputTokens: input?.inferenceConfig?.maxTokens ?? 350,
      temperature: input?.inferenceConfig?.temperature ?? 0.2,
    },
    safetySettings: SAFETY_SETTINGS,
  };
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) + ":generateContent";
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, 30_000))),
    });
  } catch (error) {
    const failure = new Error("Gemini request failed");
    failure.name = error?.name === "TimeoutError" || error?.name === "AbortError"
      ? "TimeoutError" : "GeminiNetworkError";
    throw failure;
  }
  if (!response.ok) {
    const failure = new Error("Gemini API returned HTTP " + response.status);
    failure.name = response.status === 429 ? "TooManyRequestsException" : "GeminiApiError";
    throw failure;
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw Object.assign(new Error("Gemini API response was invalid"), { name: "GeminiResponseError" });
  }
  const candidate = payload?.candidates?.[0];
  const answer = candidate?.content?.parts
    ?.filter(part => typeof part?.text === "string")
    .map(part => part.text)
    .join("\n")
    .trim();
  const tokenCount = payload?.usageMetadata?.totalTokenCount;
  return {
    output: { message: { content: answer ? [{ text: answer }] : [] } },
    usage: { totalTokens: Number.isSafeInteger(tokenCount) ? tokenCount : null },
    stopReason: candidate?.finishReason === "SAFETY" ? "guardrail_intervened" : candidate?.finishReason,
  };
}
