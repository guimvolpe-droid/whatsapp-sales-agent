// Claude through the Messages API, over plain fetch (the project keeps zero runtime dependencies).
// - The system prompt (persona + knowledge base) repeats every turn, so it goes with cache_control.
// - Structured output (output_config.format) pins the reply to output.schema.json.
// - effort defaults to "low": a sales chat turn needs speed more than deep reasoning.
// The model has no default on purpose: model choice is a cost decision. Set ANTHROPIC_MODEL.
import { readFileSync } from "node:fs";

export const OUTPUT_SCHEMA = JSON.parse(readFileSync(new URL("./output.schema.json", import.meta.url), "utf8"));

const ANTHROPIC_VERSION = "2023-06-01";
const ERROR_BODY_MAX = 300;

export class AnthropicError extends Error {}

export function createAnthropicProvider({
  apiKey, model, baseUrl = "https://api.anthropic.com", maxTokens = 2048, timeoutMs = 60000,
  outputSchema = OUTPUT_SCHEMA, effort = "low", onUsage = null, fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) throw new Error("anthropic provider: ANTHROPIC_API_KEY is not set");
  if (!model) throw new Error("anthropic provider: ANTHROPIC_MODEL is not set");
  return {
    name: `anthropic:${model}`,
    async complete({ system, messages, timeoutMs: callTimeout }) {
      const limit = Math.min(timeoutMs, callTimeout ?? timeoutMs);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), limit);
      const body = {
        model,
        max_tokens: maxTokens,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: messages.map((entry) => ({ role: entry.role, content: entry.content })),
      };
      const outputConfig = {};
      if (effort) outputConfig.effort = effort;
      if (outputSchema) outputConfig.format = { type: "json_schema", schema: outputSchema };
      if (Object.keys(outputConfig).length) body.output_config = outputConfig;
      try {
        const res = await fetchImpl(`${baseUrl}/v1/messages`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new AnthropicError(`anthropic ${res.status}: ${(await res.text()).slice(0, ERROR_BODY_MAX)}`);
        const message = await res.json();
        if (onUsage && message.usage) onUsage(message.usage, { model: message.model ?? model });
        if (message.stop_reason === "refusal") throw new AnthropicError("anthropic refusal");
        if (message.stop_reason === "max_tokens") throw new AnthropicError("anthropic answer cut at max_tokens");
        const text = (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
        if (!text.trim()) throw new AnthropicError("anthropic empty answer");
        return text;
      } catch (err) {
        if (err instanceof AnthropicError) throw err;
        throw new AnthropicError(`anthropic ${err?.name === "AbortError" ? `timeout after ${limit} ms` : String(err?.message ?? err)}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
