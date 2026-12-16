// One Gemini generateContent call with function calling: the agent orchestrator's
// "brain". The conversation (contents) is owned by the caller; this returns the
// model's content verbatim so it can be sent back unchanged on the next turn.
// Gemini 2.5 attaches a thoughtSignature to its parts, and dropping it loses the
// model's reasoning between tool calls.

export async function callGeminiTools({ model, system, contents, tools, apiKey = process.env.GEMINI_API_KEY }) {
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY.");

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [{ functionDeclarations: tools.map(toFunctionDeclaration) }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } }
      })
    }
  );

  const json = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`gemini API error (${response.status}): ${json?.error?.message || response.statusText}`);
  }

  const candidate = json?.candidates?.[0];
  const content = candidate?.content || { role: "model", parts: [] };
  content.role ||= "model";
  const parts = content.parts || [];
  const usage = json?.usageMetadata;

  return {
    provider: "gemini",
    model,
    content,
    text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("\n").trim() || null,
    calls: parts.filter((p) => p.functionCall).map((p) => ({ name: p.functionCall.name, args: p.functionCall.args || {} })),
    finishReason: candidate?.finishReason || null,
    usage: usage
      ? {
          inputTokens: usage.promptTokenCount ?? null,
          outputTokens: usage.candidatesTokenCount ?? null,
          thoughtsTokens: usage.thoughtsTokenCount ?? null,
          totalTokens: usage.totalTokenCount ?? null,
          // Prompt tokens served from the context cache (implicit caching reports this
          // automatically); lets priceOf and the trace show what caching really saves.
          cachedInputTokens: usage.cachedContentTokenCount ?? 0
        }
      : null
  };
}

/** Tool results for the calls of one model turn, in the same order. */
export function functionResponses(results) {
  return {
    role: "user",
    parts: results.map(({ name, result }) => ({ functionResponse: { name, response: result } }))
  };
}

// Gemini takes an OpenAPI subset: type/properties/required/enum/items/description.
function toFunctionDeclaration(tool) {
  const declaration = { name: tool.name, description: tool.description };
  if (tool.parameters && Object.keys(tool.parameters.properties || {}).length > 0) declaration.parameters = tool.parameters;
  return declaration;
}
