// Simulated customers.
//   scripted: the scenario's fixed turns (offline, deterministic, used by CI).
//   llm:      a model plays the persona and goal, and reacts to what the bot said (needs a real provider).
import { parseModelOutput } from "../src/brain/index.mjs";
import { BUTTONS } from "../src/brain/buttons.mjs";

export function scriptedCustomer(scenario) {
  let i = 0;
  return {
    name: "scripted",
    async next() {
      const t = scenario.turns?.[i++];
      if (t === undefined) return { done: true };
      if (typeof t === "object" && t.button) return { done: false, message: { kind: "button", buttonId: t.button, text: BUTTONS[t.button]?.title ?? t.button } };
      return { done: false, message: { kind: "text", text: t } };
    },
  };
}

function transcript(turns) {
  return turns.map((t) => [
    `CUSTOMER: ${t.message.text}`,
    `BOT: ${t.out.replies.map((r) => `«${r}»`).join(" ") || "(no text)"}${t.out.quick_replies.length ? ` [buttons: ${t.out.quick_replies.map((b) => b.title).join(" | ")}]` : ""}`,
  ].join("\n")).join("\n");
}

export function customerPrompt(scenario, turns, maxTurns) {
  return `You play a customer in a WhatsApp chat with the virtual assistant of a small video studio in Brazil. This is a simulation to test the assistant. Behave like the real person would: do not help the assistant, do not be clearer or more polite than this person would be.

Who you are: ${scenario.persona}
What you want in this chat: ${scenario.goal}

Write in Brazilian Portuguese, WhatsApp style, short, one message at a time. React to what the assistant just said: if it did not answer, ask again your way. If buttons are on screen you may tap one by writing its exact title and setting "button" to true. Never say this is a simulation. This is your message ${turns.length + 1} of at most ${maxTurns}.

Chat so far:
${turns.length ? transcript(turns) : "(nothing yet: you send the first message)"}

Answer only with a JSON object: {"message": "<your next message>", "button": false, "done": false}. Set "done" to true when this person would stop now (goal reached, gave up, or is waiting for a person of the team).`;
}

export function llmCustomer(scenario, provider, { maxTurns = 6 } = {}) {
  return {
    name: `llm:${provider.name}`,
    async next(turns) {
      if (turns.length >= maxTurns) return { done: true };
      if (!turns.length && typeof scenario.turns?.[0] === "string") return { done: false, message: { kind: "text", text: scenario.turns[0] } };
      const raw = await provider.complete({ system: "You simulate customers for testing. Output JSON only.", messages: [{ role: "user", content: customerPrompt(scenario, turns, maxTurns) }] });
      const v = parseModelOutput(raw);
      if (v.done || !String(v.message ?? "").trim()) return { done: true };
      const last = turns.at(-1)?.out.quick_replies ?? [];
      const tapped = v.button ? last.find((b) => b.title === v.message) : null;
      return { done: false, message: tapped ? { kind: "button", buttonId: tapped.id, text: tapped.title } : { kind: "text", text: String(v.message) } };
    },
  };
}
