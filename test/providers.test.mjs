// Provider adapters, with a stubbed fetch: request shape, error handling, and no key in errors. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAnthropicProvider, OUTPUT_SCHEMA } from "../src/brain/providers/anthropic.mjs";
import { createOpenAICompatibleProvider } from "../src/brain/providers/openai-compatible.mjs";
import { createProvider } from "../src/brain/providers/index.mjs";
import { createDemoModel, demoAnswer } from "../src/brain/providers/demo-model.mjs";
import { MEMORY_FIELDS } from "../src/brain/prompt.mjs";
import { TOOL_NAMES } from "../src/brain/index.mjs";

const KEY = "test-key-not-real";
const reply = (body, status = 200) => async (url, init) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body), url, init });

function recording(body, status) {
  const calls = [];
  const f = reply(body, status);
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return f(url, init); } };
}

test("anthropic: system prompt cached, structured output schema, effort, version header", async () => {
  const r = recording({ content: [{ type: "text", text: '{"replies":["oi"],"tool_calls":[],"memory":{},"summary":""}' }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
  const usage = [];
  const p = createAnthropicProvider({ apiKey: KEY, model: "claude-test-model", fetchImpl: r.fetchImpl, onUsage: (u) => usage.push(u) });
  const text = await p.complete({ system: "SYS", messages: [{ role: "user", content: "oi" }] });
  assert.match(text, /"replies"/);
  const { url, init, body } = r.calls[0];
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(init.headers["x-api-key"], KEY);
  assert.equal(init.headers["anthropic-version"], "2023-06-01");
  assert.equal(body.model, "claude-test-model");
  assert.deepEqual(body.system, [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.equal(body.thinking, undefined, "thinking left to the model default");
  assert.equal(usage.length, 1);
});

test("anthropic: refusal, truncation and HTTP errors become errors without the key", async () => {
  const refused = createAnthropicProvider({ apiKey: KEY, model: "m", fetchImpl: reply({ content: [], stop_reason: "refusal" }) });
  await assert.rejects(refused.complete({ system: "s", messages: [] }), /refusal/);
  const cut = createAnthropicProvider({ apiKey: KEY, model: "m", fetchImpl: reply({ content: [{ type: "text", text: "{" }], stop_reason: "max_tokens" }) });
  await assert.rejects(cut.complete({ system: "s", messages: [] }), /max_tokens/);
  const down = createAnthropicProvider({ apiKey: KEY, model: "m", fetchImpl: reply({ error: { type: "overloaded_error" } }, 529) });
  await assert.rejects(down.complete({ system: "s", messages: [] }), (err) => /529/.test(err.message) && !err.message.includes(KEY));
});

test("anthropic: no key or no model fails at startup, not at the first customer", () => {
  assert.throws(() => createAnthropicProvider({ model: "m" }), /ANTHROPIC_API_KEY/);
  assert.throws(() => createAnthropicProvider({ apiKey: KEY }), /ANTHROPIC_MODEL/);
  assert.throws(() => createProvider("anthropic", {}), /ANTHROPIC_API_KEY/);
  assert.throws(() => createProvider("nope", {}), /unknown provider/);
});

test("output schema: tool names and memory fields match the brain", () => {
  assert.deepEqual(OUTPUT_SCHEMA.properties.tool_calls.items.properties.name.enum, [...TOOL_NAMES]);
  assert.deepEqual(OUTPUT_SCHEMA.properties.memory.required, MEMORY_FIELDS);
});

test("openai-compatible: chat completions shape, JSON mode, bearer only when a key is set", async () => {
  const r = recording({ choices: [{ message: { content: '{"replies":[]}' }, finish_reason: "stop" }] });
  const p = createOpenAICompatibleProvider({ baseUrl: "http://localhost:9999/v1/", model: "local-model", fetchImpl: r.fetchImpl });
  await p.complete({ system: "SYS", messages: [{ role: "user", content: "oi" }] });
  assert.equal(r.calls[0].url, "http://localhost:9999/v1/chat/completions");
  assert.equal(r.calls[0].init.headers.authorization, undefined);
  assert.deepEqual(r.calls[0].body.messages[0], { role: "system", content: "SYS" });
  assert.deepEqual(r.calls[0].body.response_format, { type: "json_object" });
  const cut = createOpenAICompatibleProvider({ baseUrl: "http://x.test", model: "m", fetchImpl: reply({ choices: [{ message: { content: "{" }, finish_reason: "length" }] }) });
  await assert.rejects(cut.complete({ system: "s", messages: [] }), /max_tokens/);
});

test("demo model: speaks the brain's JSON protocol and is labeled as fake", async () => {
  const m = createDemoModel();
  assert.match(m.name, /^fake:/);
  const first = demoAnswer("quanto custa?", "first");
  assert.deepEqual(first.tool_calls.map((t) => t.name), ["lookup_offer"]);
  const after = demoAnswer("quanto custa?", "after_lookup");
  assert.match(after.replies.join(" "), /\{\{offer\.reels-3\.price\}\}/);
  assert.match(demoAnswer("e 5 vídeos?", "first").replies[0], /R\$ \d+/, "the deliberate mistake the guardrails must catch");
  assert.doesNotMatch(demoAnswer("e 5 vídeos?", "correction").replies.join(" "), /R\$ \d/);
});
