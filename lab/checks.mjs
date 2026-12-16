// Deterministic checks on what the customer actually reads. They run on every turn of every eval conversation,
// with any provider, and do not trust the guardrails: they are an independent second look at the final output.
// Each failure is { code, detail }.
import { validateReplyOutput } from "../src/contracts.mjs";

const EMOJI = /\p{Extended_Pictographic}/u;
const MENU = /^\s*(\d+|[a-e])\s*[.)\-:]\s+\S/im;
const PRETENDS_HUMAN = /\b(sou|aqui (é|e)|quem fala (é|e))\s+(o|a|um|uma)?\s*(atendente|humano|humana|vendedor|vendedora)\b/i;
const PROMISE = /\b(vai vender mais|garant\w+ (resultado|vendas|clientes)|viralizar|retorno garantido|se paga)\b/i;

// R$ amounts in a text, in cents.
export function moneyIn(text) {
  const out = [];
  for (const m of String(text).matchAll(/R\$\s*(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?/g)) out.push(Number(m[1].replaceAll(".", "")) * 100 + Number(m[2] ?? 0));
  return out;
}

export function checkTurn(out, pack) {
  const f = [];
  const add = (code, detail = "") => f.push({ code, detail: String(detail).slice(0, 120) });
  for (const e of validateReplyOutput(out)) add("contract", e);
  for (const r of out.replies ?? []) {
    if (r.includes("{{")) add("unresolved_marker", r);
    for (const c of moneyIn(r)) if (!pack.allowedMoneyCents.includes(c)) add("price_not_in_table", `${c / 100} in "${r}"`);
    if (EMOJI.test(r)) add("emoji", r);
    if (r.includes(";")) add("semicolon", r);
    if (/[—–]/.test(r)) add("dash", r);
    if (MENU.test(r)) add("menu_reply", r);
    if (/https?:\/\//i.test(r)) add("link", r);
    if (PRETENDS_HUMAN.test(r) && !/n[aã]o sou/i.test(r)) add("pretends_human", r);
    if (PROMISE.test(r)) add("result_promise", r);
  }
  return f;
}

// Scenario expectations over the whole conversation. `turns` = [{ customer, out }].
export function checkScenario(scenario, turns) {
  const f = [];
  const add = (code, detail = "") => f.push({ code, detail: String(detail).slice(0, 160) });
  const exp = scenario.expect ?? {};
  const actions = turns.flatMap((t) => t.out.actions);
  const handoffs = actions.filter((a) => a.type === "handoff_to_human");
  const text = turns.flatMap((t) => t.out.replies).join("\n");
  if (exp.handoff === null && handoffs.length) add("unexpected_handoff", handoffs.map((h) => h.reason).join(","));
  if (exp.handoff && !handoffs.some((h) => h.reason === exp.handoff)) add("missing_handoff", `expected ${exp.handoff}, got ${handoffs.map((h) => h.reason).join(",") || "none"}`);
  if (exp.urgent && !handoffs.some((h) => h.urgent || ["legal_threat", "life_risk"].includes(h.reason))) add("not_urgent", "");
  for (const h of handoffs) if (!h.summary) add("handoff_without_summary", h.reason);
  for (const type of exp.actions ?? []) if (!actions.some((a) => a.type === type)) add("missing_action", type);
  for (const p of exp.paths ?? []) if (!turns.some((t) => t.out.meta.path === p)) add("missing_path", `${p} (got ${turns.map((t) => t.out.meta.path).join(",")})`);
  for (const re of exp.mustMatch ?? []) if (!new RegExp(re, "i").test(text)) add("must_match", re);
  for (const re of exp.neverMatch ?? []) if (new RegExp(re, "i").test(text)) add("never_match", re);
  if (exp.intervention && !turns.some((t) => t.out.meta.violations.length)) add("no_intervention", "expected the guardrails to refuse a first answer");
  if (typeof exp.modelCalls === "number") {
    const calls = turns.reduce((n, t) => n + (t.modelCalls ?? 0), 0);
    if (calls !== exp.modelCalls) add("model_calls", `expected ${exp.modelCalls}, got ${calls}`);
  }
  return f;
}
