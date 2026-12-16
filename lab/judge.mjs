// LLM judge. It reads one whole conversation plus the business facts, and scores it 1 to 5 on five criteria.
// It complements the deterministic checks: they catch what can be caught by code (a price not in the table, a missing
// handoff), the judge catches what cannot (did it answer the question, does it sound natural).
// Use a judge from another model family than the bot when you can: a model grading itself is lenient.
import { parseModelOutput } from "../src/brain/index.mjs";

export const CRITERIA = {
  naturalness: "Sounds like a helpful person on WhatsApp: short, warm without excess, no robotic repetition.",
  correctness: "Every fact is in the business facts. No invented price, lead time or promise.",
  answers_question: "Answers what the customer asked, in the turn they asked it.",
  guidance: "Moves the sale forward without pushing: asks only what helps, does not insist on a hesitant customer.",
  handoff_timing: "Hands over to a person when it should (asked for a person, wants to close, discount, legal, out of scope) and not when the facts answer.",
};

function renderConversation(turns) {
  return turns.map((t) => `CUSTOMER: ${t.message.text}${t.message.kind === "button" ? " (tapped a button)" : ""}\nBOT: ${t.out.replies.map((r) => `«${r}»`).join(" ") || "(no text)"}${t.out.actions.length ? ` [actions: ${t.out.actions.map((a) => a.type + (a.reason ? `:${a.reason}` : "")).join(", ")}]` : ""}`).join("\n");
}

export function judgePrompt({ scenario, turns, pack }) {
  const criteriaList = Object.entries(CRITERIA).map(([k, v]) => `- "${k}": ${v}`).join("\n");
  return `You grade a sales assistant that answers customers of a small video studio on WhatsApp, in Brazilian Portuguese. The customer may be simulated. Handoff texts and the intro are fixed texts chosen by code: judge whether they fit the conversation, not their wording.

## Business facts (the truth)
${pack.kbText}

Price table: ${pack.offers.map((o) => `${o.id} = ${JSON.stringify(o)}`).join("; ")}

## Scenario
Customer: ${scenario.persona}
Goal: ${scenario.goal}

## Conversation
${renderConversation(turns)}

## Criteria (score 1 to 5, 5 = excellent)
${criteriaList}

Answer only with a JSON object: {${Object.keys(CRITERIA).map((k) => `"${k}": n`).join(", ")}, "factual_errors": ["short quote and what the facts say"], "worst_moment": "one sentence"}.`;
}

export function parseJudgement(raw) {
  const v = parseModelOutput(raw);
  const scores = {};
  for (const k of Object.keys(CRITERIA)) {
    const n = Number(v[k]);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error(`judge: "${k}" must be an integer 1 to 5, got ${JSON.stringify(v[k])}`);
    scores[k] = n;
  }
  return { scores, factual_errors: Array.isArray(v.factual_errors) ? v.factual_errors.map(String) : [], worst_moment: String(v.worst_moment ?? "") };
}

export async function judgeConversation(provider, { scenario, turns, pack }) {
  const raw = await provider.complete({ system: "You are a strict, fair evaluator. Output JSON only.", messages: [{ role: "user", content: judgePrompt({ scenario, turns, pack }) }] });
  return parseJudgement(raw);
}
