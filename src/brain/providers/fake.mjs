// Scripted provider for unit tests. `script` is an array of outputs (objects or raw strings) served in order, or a
// function ({ system, messages, call }) => output. An Error in the script is thrown, to test the failure path.
// Every call is recorded in `calls`, so a test can assert on what the brain sent.
export function createFakeProvider(script = [], { name = "fake" } = {}) {
  const calls = [];
  return {
    name,
    calls,
    async complete({ system, messages }) {
      const call = calls.length;
      calls.push({ system, messages: messages.map((m) => ({ ...m })) });
      const item = typeof script === "function" ? await script({ system, messages, call }) : script[call];
      if (item === undefined) throw new Error(`fake provider: no scripted output for call ${call}`);
      if (item instanceof Error) throw item;
      return typeof item === "string" ? item : JSON.stringify(item);
    },
  };
}

// Helper to write a model output in tests.
export const out = (replies = [], tool_calls = [], memory = {}, summary = "") => ({
  replies,
  tool_calls: tool_calls.map((t) => ({ name: t.name, args: { reason: null, summary: null, product: null, note: null, id: null, ...(t.args ?? {}) } })),
  memory,
  summary,
});
