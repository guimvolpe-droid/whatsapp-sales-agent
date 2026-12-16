// Any endpoint that speaks the OpenAI Chat Completions shape (hosted or local servers). Plain fetch.
// JSON mode keeps the answer an object. The brain still parses tolerantly and validates every field.
const ERROR_BODY_MAX = 300;

export class OpenAICompatibleError extends Error {}

export function createOpenAICompatibleProvider({
  apiKey = null, model, baseUrl, maxTokens = 2048, timeoutMs = 60000, jsonMode = true, fetchImpl = globalThis.fetch,
} = {}) {
  if (!baseUrl) throw new Error("openai-compatible provider: OPENAI_BASE_URL is not set");
  if (!model) throw new Error("openai-compatible provider: OPENAI_MODEL is not set");
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return {
    name: `openai-compatible:${model}`,
    async complete({ system, messages, timeoutMs: callTimeout }) {
      const limit = Math.min(timeoutMs, callTimeout ?? timeoutMs);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), limit);
      const body = {
        model,
        max_tokens: maxTokens,
        messages: [{ role: "system", content: system }, ...messages.map((entry) => ({ role: entry.role, content: entry.content }))],
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
      };
      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      try {
        const res = await fetchImpl(url, { method: "POST", signal: ctrl.signal, headers, body: JSON.stringify(body) });
        if (!res.ok) throw new OpenAICompatibleError(`openai-compatible ${res.status}: ${(await res.text()).slice(0, ERROR_BODY_MAX)}`);
        const completion = await res.json();
        const choice = completion.choices?.[0];
        if (choice?.finish_reason === "length") throw new OpenAICompatibleError("openai-compatible answer cut at max_tokens");
        const text = choice?.message?.content ?? "";
        if (!String(text).trim()) throw new OpenAICompatibleError("openai-compatible empty answer");
        return text;
      } catch (err) {
        if (err instanceof OpenAICompatibleError) throw err;
        throw new OpenAICompatibleError(`openai-compatible ${err?.name === "AbortError" ? `timeout after ${limit} ms` : String(err?.message ?? err)}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
