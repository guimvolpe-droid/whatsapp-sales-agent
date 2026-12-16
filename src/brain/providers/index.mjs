// The provider seam. The brain only needs { name, complete({ system, messages, timeoutMs }) -> Promise<string> }.
// Pick one by name. Credentials come only from environment variables.
//
//   fake        rule-based demo model, offline (default)
//   anthropic   ANTHROPIC_API_KEY, ANTHROPIC_MODEL, optional ANTHROPIC_EFFORT
//   openai      OPENAI_BASE_URL, OPENAI_MODEL, optional OPENAI_API_KEY (any OpenAI-compatible endpoint)
import { createDemoModel } from "./demo-model.mjs";
import { createAnthropicProvider } from "./anthropic.mjs";
import { createOpenAICompatibleProvider } from "./openai-compatible.mjs";

export const PROVIDER_NAMES = ["fake", "anthropic", "openai"];

export function createProvider(name = "fake", env = process.env) {
  if (name === "fake") return createDemoModel({ latencyMs: Number(env.FAKE_LATENCY_MS || 0) });
  if (name === "anthropic") return createAnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL, effort: env.ANTHROPIC_EFFORT || "low" });
  if (name === "openai") return createOpenAICompatibleProvider({ apiKey: env.OPENAI_API_KEY || null, model: env.OPENAI_MODEL, baseUrl: env.OPENAI_BASE_URL });
  throw new Error(`unknown provider "${name}" (${PROVIDER_NAMES.join(" | ")})`);
}
