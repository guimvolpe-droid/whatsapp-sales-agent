// The brain of the sales agent. It knows nothing about WhatsApp, HTTP or storage: the channel passes the
// conversation (contracts.mjs ReplyInput) and stores what comes back (ReplyOutput).
//
//   const brain = createBrain({ provider, pack, clock });
//   const out = await brain.reply(input);   // { replies, actions, quickReplies, summary, state, meta }
//
// One turn:
//   1. Code paths first (no model): empty or unsupported media, risk to life, sensitive data or offensive message,
//      opt-out, fixed buttons, bare greeting on the first turn.
//   2. The model loop: at most MAX_STEPS calls. The model answers in JSON with replies and tool calls. lookup_offer
//      feeds the table back and loops. Every other output goes through the code guardrails. A reply that breaks one
//      goes back to the model once with the list of violations (corrective retry). If it still breaks, a sentence
//      level violation only loses its sentence. Anything else gets an honest fallback text and the owner gets the
//      chat (bot_error).
//   3. Code rules after the model that it cannot skip: the scam question always gets the official-number sentence
//      and a handoff, a payment claim always goes to a person, a discount ask always goes to a person.
//   4. Tool calls become actions for the channel, with fixed customer texts chosen by code from the reason and the
//      owner's clock.
import { isOwnerHours, nextSlot, ownerHoursSentence, slotText, slotFromNowText } from "./hours.mjs";
import { systemPrompt, turnPrompt, MEMORY_FIELDS } from "./prompt.mjs";
import { FLAG_DISPUTE_BUTTON, pickQuickReplies, quickReply, topicsCovered } from "./buttons.mjs";
import { flagCheck, isTypedDispute, maskSecrets } from "./flags.mjs";
import { personAsk, personWaitExpired, personWaitAfterRelease } from "../person-wait.mjs";
import { withTimeout } from "../timeout.mjs";
import {
  isLifeRisk, isOptOut, isBareGreeting, maskSensitive, renderMarkers, styleFix, checkReplies, promisesHandoff,
  isScamQuestion, isConcessionAsk, isDiscountAsk, isPaymentMethodAsk, isPaidClaim, isAngry, isPersonAsk, PERSON_WORD,
  claimsHandoffDone, dropHandoffClaims, amountsMatchTable, customerAmounts, SOFT_SENTENCE_CODES, dropSoftSentences,
  dropHelpOffers, dropTeamTalk, dropHandoffOffers, normalizeText, LIMITS,
} from "./guardrails.mjs";

export const TOOL_NAMES = Object.freeze(["lookup_offer", "handoff_to_human", "register_interest", "opt_out", "off_topic"]);
export const MAX_STEPS = 4; // model calls per turn: lookups plus one corrective retry
const HISTORY_WINDOW = 20;
export const TURN_DEADLINE_MS = 40000; // under the dev server's 45 s channel timeout (BRAIN_TIMEOUT_MS)
const MIN_CALL_MS = 4000;
const SUMMARY_MAX = 600; // handoff summaries and interest notes
const ROLLING_SUMMARY_MAX = 800;
const MEMORY_VALUE_MAX = 200;

let defaultPackPromise = null;
function defaultPack() {
  defaultPackPromise ??= import("./pack.mjs").then((m) => m.buildPack());
  return defaultPackPromise;
}

export function emptyState() {
  return {
    v: 1, introduced: false, optedOut: false, exclamationUsed: false,
    memory: {}, interests: [], seen: [], handoff: { active: false, reason: null, at: null, count: 0 },
    turns: 0, personWait: null,
  };
}

function normalizeState(s) {
  const base = emptyState();
  if (!s || typeof s !== "object") return base;
  return { ...base, ...s, memory: { ...(s.memory ?? {}) }, interests: [...(s.interests ?? [])], seen: [...(s.seen ?? [])],
    handoff: { ...base.handoff, ...(s.handoff ?? {}) } };
}

// Tolerant JSON read: code fences, text around the object.
export function parseModelOutput(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") throw new Error("empty model output");
  let s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("no JSON object in model output");
  s = s.slice(a, b + 1);
  return JSON.parse(s);
}

function fillHoursMarkers(text, pack, now) {
  return text
    .replaceAll("{{hours.owner}}", pack.hours.label)
    .replaceAll("{{hours.next_slot}}", slotText(now, pack.hours))
    .replaceAll("{{hours.next_slot_from_now}}", slotFromNowText(now, pack.hours));
}

const TEXT_OF_REASON = {
  concession_request: "handoff_concession", price_mismatch: "handoff_price_mismatch", legal_threat: "handoff_legal_threat",
  ready_to_close: "handoff_ready_to_close", media_unsupported: "handoff_media", bot_error: "bot_error",
  flag_disputed: "handoff_flag_disputed", life_risk: "handoff_life_risk",
};

// Customer-facing handoff text, chosen by code from the reason and the owner's clock. The model never writes it.
// textId picks another fixed text for the same reason, or "generic" for the shared text.
export function handoffText(reason, pack, now, { repeat = false, textId = null } = {}) {
  const t = pack.texts;
  const inHours = isOwnerHours(now, pack.hours);
  if (repeat) {
    return inHours ? t.handoff_already_passed_in_hours : fillHoursMarkers(t.handoff_already_passed, pack, now);
  }
  const specific = textId === "generic" ? null : textId ? t[textId] : t[TEXT_OF_REASON[reason]];
  if (!specific) {
    return inHours ? t.handoff_in_hours : fillHoursMarkers(t.handoff_out_of_hours, pack, now);
  }
  if (inHours) return specific;
  return `${specific} ${ownerHoursSentence(now, pack.hours)}`;
}

const GENERIC_HANDOFF_TEXTS = ["handoff_in_hours", "handoff_out_of_hours", "handoff_already_passed", "handoff_already_passed_in_hours"];

// Reads the history from the newest message back, for when the state alone cannot tell: one of our handoff texts
// means the chat was already passed (its reason, or "generic"), and an owner message found first means the person
// took it ("ended").
export function inferHandoffFromHistory(history, pack) {
  const firstSentence = (t) => (t ?? "").split(/(?<=[.?!])\s+/)[0];
  for (const h of [...history].reverse()) {
    if (h.role === "owner") return "ended";
    if (h.role !== "bot" || typeof h.text !== "string") continue;
    for (const [reason, id] of Object.entries(TEXT_OF_REASON)) {
      if (pack.texts[id] && h.text.includes(firstSentence(pack.texts[id]))) return reason;
    }
    if (GENERIC_HANDOFF_TEXTS.some((id) => pack.texts[id] && h.text.includes(firstSentence(pack.texts[id])))) return "generic";
  }
  return null;
}

function lookupOffer(pack, id) {
  const rows = id ? pack.offers.filter((o) => o.id === id) : pack.offers;
  return rows.length ? rows : { error: `id ${id} não existe`, ids: pack.offers.map((o) => o.id) };
}

function cleanSummary(s) {
  if (typeof s !== "string") return null;
  return maskSecrets(maskSensitive(s).text).slice(0, SUMMARY_MAX).trim() || null;
}

// "faz o reels 3 por 500?": a price the table does not have, offered by the customer.
function asksOtherPrice(text, pack) {
  const t = normalizeText(text);
  if (!/\b(faz|fecha|deixa|sai|faria|fecharia|consegue|aceita|pode ser|topa)\b[^.?!]{0,30}\bpor\b/.test(t)) return false;
  return customerAmounts(text, pack).some((c) => !pack.allowedMoneyCents.includes(c));
}

// Validate and render one model output. Returns { replies, tools, lookups, violations, usedExclamation }.
// The model's JSON keeps the snake_case keys that output.schema.json and the prompt ask for (tool_calls,
// other_interest), so the prompt text stays as it is. tool_calls ends here. The memory fields keep the model's
// names inside the brain state, which the contract treats as opaque.
function processOutput(out, pack, { maxReplies, maxTotal, allowExclamation, handoffActive }) {
  const violations = [];
  const tools = [];
  const lookups = [];
  for (const c of Array.isArray(out.tool_calls) ? out.tool_calls : []) {
    const name = c?.name;
    const args = c?.args ?? {};
    if (!TOOL_NAMES.includes(name)) { violations.push({ code: "unknown_tool", detail: `ferramenta ${name} não existe` }); continue; }
    if (name === "lookup_offer") { lookups.push(args.id ?? null); continue; }
    if (name === "handoff_to_human") {
      const allowed = pack.handoffReasons.filter((r) => !pack.codeOnlyReasons.includes(r));
      if (!allowed.includes(args.reason)) { violations.push({ code: "bad_handoff_reason", detail: `motivo ${args.reason} fora da lista: ${allowed.join(", ")}` }); continue; }
      const summary = cleanSummary(args.summary);
      if (!summary) { violations.push({ code: "handoff_without_summary", detail: "handoff_to_human sem resumo" }); continue; }
      tools.push({ name, reason: args.reason, summary });
      continue;
    }
    if (name === "register_interest") {
      const product = pack.interestProducts.includes(args.product) ? args.product : "outro";
      tools.push({ name, product, note: cleanSummary(args.note) ?? "" });
      continue;
    }
    tools.push({ name });
  }

  let replies = [];
  let usedExclamation = false;
  for (const r of (Array.isArray(out.replies) ? out.replies : []).filter((x) => typeof x === "string" && x.trim())) {
    const { text } = renderMarkers(r, pack.markers);
    const fixed = styleFix(text, { allowExclamation: allowExclamation && !usedExclamation });
    usedExclamation ||= fixed.usedExclamation;
    if (fixed.text) replies.push(fixed.text);
  }
  const hasHandoff = tools.some((t) => t.name === "handoff_to_human");
  if (hasHandoff) replies = replies.filter((r) => !promisesHandoff(r)); // the fixed handoff text says it
  else if (!handoffActive && replies.some(promisesHandoff)) violations.push({ code: "handoff_without_tool", detail: "o texto diz que passa a conversa, mas handoff_to_human não foi chamada" });
  if (tools.some((t) => t.name === "opt_out")) replies = [];
  violations.push(...checkReplies(replies, pack, { maxReplies, maxTotal }));
  if (!replies.length && !tools.length && !lookups.length) violations.push({ code: "empty_reply", detail: "nenhum balão e nenhuma ferramenta" });
  return { replies, tools, lookups, violations, usedExclamation };
}

function correction(violations) {
  return `O sistema recusou sua resposta por estes motivos:\n${violations.map((v) => `- ${v.code}: ${v.detail}`).join("\n")}\nEscreva de novo a resposta inteira, corrigindo isso, no mesmo formato JSON. Preço, prazo e quantidade só pelo marcador.`;
}

// Summary for a handoff the code raises itself (button, fallback, forced rule): what the person said, from memory
// and the last customer messages. Never a guess.
function codeSummary(why, state, history, text) {
  const mem = Object.entries(state.memory ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("; ");
  const last = history.filter((h) => h.role === "customer").slice(-3).map((h) => `"${String(h.text).slice(0, 120)}"`).join(", ");
  const parts = [why];
  if (mem) parts.push(`O que a pessoa já disse: ${mem}.`);
  if (last) parts.push(`Últimas mensagens dela: ${last}.`);
  if (text) parts.push(`Mensagem agora: "${text.slice(0, 160)}".`);
  return maskSecrets(maskSensitive(parts.join(" ")).text).slice(0, SUMMARY_MAX);
}

const FLAG_LABEL = { cpf: "CPF", card: "dados de cartão", password: "senha ou código", health: "dado de saúde", offensive: "mensagem ofensiva" };
function flagDisputeWhy(history, pack, state) {
  const i = history.map((h) => h.role === "bot" && h.text === pack.texts.flag_alert).lastIndexOf(true);
  const flagged = i > 0 ? [...history.slice(0, i)].reverse().find((h) => h.role === "customer") : null;
  const label = FLAG_LABEL[state.flag?.what] ?? "informação sensível ou ofensiva";
  const msg = flagged ? ` Mensagem que gerou o alerta: "${maskSecrets(maskSensitive(String(flagged.text)).text).slice(0, 200)}".` : "";
  return `A pessoa tocou em "É um erro" no alerta de ${label}.${msg}`;
}

// Keep the turn inside the contract: 3 balloons, 700 chars in total. The model balloons merge or drop first, then
// the fixed texts after the first one (the intro, when a warning comes before it). The first fixed text and the
// handoff texts always stay.
function fitTurn(pre, model, tail) {
  const fixed = [...pre];
  const fromModel = [...model];
  const all = () => [...fixed, ...fromModel, ...tail];
  const tooMany = () => all().length > LIMITS.maxReplies;
  const tooLong = () => all().reduce((n, r) => n + r.length, 0) > LIMITS.maxTotal;
  while (tooMany() && fromModel.length >= 2 && `${fromModel.at(-2)} ${fromModel.at(-1)}`.length <= LIMITS.maxChars) fromModel.splice(-2, 2, `${fromModel.at(-2)} ${fromModel.at(-1)}`);
  while ((tooMany() || tooLong()) && fromModel.length) fromModel.pop();
  while ((tooMany() || tooLong()) && fixed.length > 1) fixed.pop();
  return all();
}

// First model balloon after the fixed intro: no second "Oi".
const GREETING_START = /^(oi+|olá|ola|opa|bom dia|boa tarde|boa noite)(,? tudo bem\??)?[!.,]*\s+/i;
export function stripGreeting(text) {
  const t = text.replace(GREETING_START, "");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

// Sentences the code already sends this turn (intro, handoff) are not repeated by the model.
const words = (s) => normalizeText(s).split(" ").filter(Boolean);
export function dropRepeatedSentences(replies, fixed) {
  const known = new Set(fixed.flatMap(words));
  if (!known.size) return replies;
  const repeated = (x) => { const w = words(x); return w.length >= 4 && w.every((t) => known.has(t)); };
  return replies.map((r) => r.split(/(?<=[.?!])\s+/).filter((x) => !repeated(x)).join(" ").trim()).filter(Boolean);
}

// personWaitMs > 0 turns an ask for a person into a notice to the owner and a wait of that many ms
// (person-wait.mjs). 0 keeps the simple behavior: the ask is a handoff at once.
export function createBrain({ provider, pack: injectedPack = null, clock = () => new Date(), historyWindow = HISTORY_WINDOW, turnDeadlineMs = TURN_DEADLINE_MS, personWaitMs = 0, debug = false } = {}) {
  if (!provider || typeof provider.complete !== "function") throw new Error("createBrain: provider.complete is required");
  let packPromise = injectedPack ? Promise.resolve(injectedPack) : null;
  const getPack = () => (packPromise ??= defaultPack());

  async function reply(input) {
    const t0 = Date.now();
    const pack = await getPack();
    const now = clock();
    const state = normalizeState(input.state);
    const history = Array.isArray(input.history) ? input.history : [];
    const message = { kind: "text", ...(input.message ?? {}) };
    const meta = { provider: provider.name ?? "unknown", attempts: 0, violations: [], fallback: false, path: "model", ms: 0 };
    const actions = [];
    let summary = input.summary ?? null;

    // The channel's view of the handoff wins when given. null = none (also after the owner gave the chat back).
    if (input.handoff === null) {
      const before = state.handoff.active || state.handoff.count > 0 || Boolean(inferHandoffFromHistory(history, pack));
      state.handoff = { ...state.handoff, active: false, ended: before || Boolean(state.handoff.ended) };
      state.personWait = personWaitAfterRelease(state.personWait);
    } else if (input.handoff && typeof input.handoff === "object") {
      if (!state.handoff.active) state.handoff = { ...state.handoff, active: true, reason: input.handoff.reason ?? state.handoff.reason, at: input.handoff.at ?? null };
    } else {
      const inferred = inferHandoffFromHistory(history, pack);
      if (inferred === "ended") state.handoff = { ...state.handoff, active: false, ended: true };
      else if (inferred && !state.handoff.active) state.handoff = { ...state.handoff, active: true, reason: inferred, at: null, inferred: true };
    }

    const finish = (replies, { withButtons = true, quickReplies = null } = {}) => {
      state.turns += 1;
      if (replies.length) state.introduced = true;
      const seen = new Set([...(state.seen ?? []), ...topicsCovered(replies, pack)]);
      if (message.kind === "button" && message.buttonId) seen.add(message.buttonId);
      state.seen = [...seen];
      meta.ms = Date.now() - t0;
      const offered = quickReplies ?? (withButtons && replies.length ? pickQuickReplies(state, pack) : []);
      return { replies, actions, quickReplies: offered, summary, state, meta };
    };

    if (state.optedOut) state.optedOut = false; // the customer wrote again

    // The channel may have shown the intro already (prelude): then it does not go again.
    const botSoFar = history.filter((h) => h.role === "bot");
    const introSent = botSoFar.length > 0 && botSoFar.every((h) => h.text === pack.texts.intro);
    const firstReply = introSent || (typeof input.isNewConversation === "boolean"
      ? input.isNewConversation && !state.introduced
      : !state.introduced && !history.some((h) => h.role === "bot"));
    // Right after the alert, typing the button title counts as the tap.
    const lastBot = [...history].reverse().find((h) => h.role === "bot");
    if (message.kind !== "button" && lastBot?.text === pack.texts.flag_alert && isTypedDispute(message.text)) Object.assign(message, { kind: "button", buttonId: FLAG_DISPUTE_BUTTON });
    const button = message.kind === "button" ? pack.buttons[message.buttonId] ?? null : null;
    const rawText = button?.ask ?? (typeof message.text === "string" ? message.text : "");
    const { text, found: sensitive } = maskSensitive(rawText);
    meta.maskedText = sensitive ? text : null;

    const personText = (t) => t.replaceAll("{{person.wait_min}}", String(Math.round(personWaitMs / 60000)));
    // Raise a handoff. A repeat for the same reason gets the short "já passei" text and no new notice.
    const pushHandoff = (reason, handoffSummary, { textId = null } = {}) => {
      const handed = state.personWait?.status === "handed" && state.handoff.active;
      if (reason === "asked_for_person" && personWaitMs > 0 && !handed && (!state.handoff.active || state.handoff.reason === "asked_for_person")) {
        const ask = personAsk(state.personWait, { now, waitMs: personWaitMs });
        meta.personWait = ask.step;
        if (ask.step === "still_waiting") return personText(pack.texts.person_still_checking);
        const onlyPerson = ask.step === "only_person";
        actions.push({ type: "handoff_to_human", reason,
          summary: onlyPerson ? `Ninguém assumiu no tempo de espera e a pessoa quer resolver só com uma pessoa. ${handoffSummary ?? ""}`.trim().slice(0, SUMMARY_MAX) : handoffSummary,
          inHours: isOwnerHours(now, pack.hours), nextSlot: nextSlot(now, pack.hours)?.text ?? null, ...(onlyPerson ? {} : { waitMs: personWaitMs }) });
        state.handoff = { active: true, reason, at: now.toISOString(), count: state.handoff.count + 1 };
        state.personWait = ask.wait;
        const onlyText = isOwnerHours(now, pack.hours) ? pack.texts.person_only : fillHoursMarkers(pack.texts.person_only_out_of_hours, pack, now);
        return personText(onlyPerson ? onlyText : pack.texts.person_checking);
      }
      const repeat = state.handoff.active;
      const sameAsInferred = state.handoff.reason === "generic" && !TEXT_OF_REASON[reason];
      if (repeat && (state.handoff.reason === reason || sameAsInferred)) return handoffText(reason, pack, now, { repeat: true });
      actions.push({ type: "handoff_to_human", reason, summary: handoffSummary, inHours: isOwnerHours(now, pack.hours), nextSlot: nextSlot(now, pack.hours)?.text ?? null });
      state.handoff = { active: true, reason, at: now.toISOString(), count: state.handoff.count + 1 };
      return handoffText(reason, pack, now, { repeat: repeat && reason !== "legal_threat" && reason !== "ready_to_close", textId });
    };
    const intro = () => (firstReply && !introSent ? [pack.texts.intro] : []);

    // ------------------------------------------------ code-only paths (no model)
    if (message.kind === "unsupported" || (!text.trim() && !["text", "button"].includes(message.kind))) {
      meta.path = "media";
      const h = pushHandoff("media_unsupported", codeSummary(`A pessoa mandou ${message.media ?? "um áudio, imagem ou arquivo"} que o assistente não abre.`, state, history, ""));
      return finish(fitTurn(intro(), [], [h]));
    }
    if (!text.trim()) { meta.path = "empty"; return finish([], { withButtons: false }); }
    if (isLifeRisk(text)) {
      meta.path = "life_risk";
      actions.push({ type: "handoff_to_human", reason: "life_risk", summary: `Mensagem com sinal de risco à vida. Texto da pessoa: "${text.slice(0, 400)}"`,
        inHours: isOwnerHours(now, pack.hours), nextSlot: nextSlot(now, pack.hours)?.text ?? null, urgent: true });
      state.handoff = { active: true, reason: "life_risk", at: now.toISOString(), count: state.handoff.count + 1 };
      return finish([pack.texts.handoff_life_risk], { withButtons: false });
    }
    // Sensitive data or an offensive message: the fixed alert with the single "É um erro" button. No handoff and no
    // notice until the customer taps it. Checked on the raw text: masking first would hide what it has to see.
    const flag = message.kind === "button" ? null : flagCheck(rawText);
    if (flag) {
      meta.path = `flag:${flag.what}`;
      state.flag = { what: flag.what, at: now.toISOString() };
      return finish([pack.texts.flag_alert], { quickReplies: [quickReply(pack, FLAG_DISPUTE_BUTTON)] });
    }
    if (isOptOut(text)) {
      meta.path = "opt_out";
      state.optedOut = true;
      actions.push({ type: "opt_out" });
      return finish([pack.texts.stop_confirmation], { withButtons: false });
    }
    if (button?.code) {
      meta.path = `button:${message.buttonId}`;
      const why = button.code === "flag_disputed" ? flagDisputeWhy(history, pack, state) : `A pessoa tocou no botão ${button.title}.`;
      return finish(fitTurn(intro(), [], [pushHandoff(button.code, codeSummary(why, state, history, ""))]));
    }
    if (firstReply && !introSent && isBareGreeting(text)) {
      meta.path = "greeting";
      return finish([pack.texts.greeting_reply]);
    }

    // ------------------------------------------------ model loop
    const pre = [];
    if (sensitive) pre.push(pack.texts.sensitive_data_warning);
    pre.push(...intro());
    const maxReplies = Math.max(1, LIMITS.maxReplies - pre.length);
    const maxTotal = Math.max(200, LIMITS.maxTotal - pre.reduce((n, r) => n + r.length, 0));
    const inHours = isOwnerHours(now, pack.hours);
    const system = systemPrompt(pack);
    const messages = [{ role: "user", content: turnPrompt({
      pack, now, inHours, slot: nextSlot(now, pack.hours), firstReply, state, summary,
      history: history.slice(-historyWindow).map((h) => ({ ...h, text: maskSensitive(String(h.text ?? "")).text })),
      message: { ...message, text }, maxReplies: firstReply ? 1 : maxReplies, maxChars: firstReply ? Math.min(maxTotal, 300) : maxTotal,
    }) }];

    const lastCustomer = history.filter((h) => h.role === "customer").slice(-1).map((h) => String(h.text ?? ""));
    let result = null;
    let retried = false;
    let lastOut = null;
    while (meta.attempts < MAX_STEPS) {
      meta.attempts += 1;
      const left = turnDeadlineMs - (Date.now() - t0);
      if (left < MIN_CALL_MS) { meta.violations.push({ code: "deadline", detail: `turn over ${turnDeadlineMs} ms` }); break; }
      let raw;
      try {
        raw = await withTimeout(provider.complete({ system, messages, timeoutMs: left }), left, `turn deadline: no answer in ${left} ms`);
      } catch (err) {
        meta.violations.push({ code: "provider_error", detail: String(err?.message ?? err).slice(0, 300) });
        break;
      }
      let out;
      try {
        out = parseModelOutput(raw);
      } catch (err) {
        meta.violations.push({ code: "invalid_json", detail: String(err.message).slice(0, 200) });
        if (retried) break;
        retried = true;
        messages.push({ role: "assistant", content: String(raw ?? "") }, { role: "user", content: "Sua resposta não era um objeto JSON válido. Responda só com o objeto JSON." });
        continue;
      }
      lastOut = out;
      const r = processOutput(out, pack, { maxReplies, maxTotal, allowExclamation: !state.exclamationUsed, handoffActive: state.handoff.active });
      // Tool step: lookup_offer only, no reply yet. Feed the table back and let the model answer.
      if (r.lookups.length && !r.replies.length && !r.tools.length) {
        const res = r.lookups.map((id) => ({ id, result: lookupOffer(pack, id) }));
        messages.push({ role: "assistant", content: JSON.stringify(out) }, { role: "user", content: `Resultado de lookup_offer:\n${JSON.stringify(res, null, 1)}\nAgora responda à pessoa, no mesmo formato JSON. Na resposta, use os marcadores.` });
        meta.lookups = (meta.lookups ?? 0) + r.lookups.length;
        continue;
      }
      // Handoff reasons the facts contradict: concession_request with nothing asked outside the table, and
      // price_mismatch when the customer's amount is in the table.
      const askedConcession = isConcessionAsk([text, ...lastCustomer].join(" ")) || asksOtherPrice(text, pack);
      const wrongConcession = r.tools.filter((t) => t.name === "handoff_to_human" && t.reason === "concession_request" && !askedConcession);
      if (wrongConcession.length && !retried) r.violations.push({ code: "handoff_reason_mismatch", detail: "concession_request é só para pedido de desconto, cupom, parcela, cartão, boleto, reembolso ou outra exceção à tabela, e a pessoa não pediu nada disso. Use o motivo certo, ou não passe a conversa." });
      for (const t of wrongConcession) t.textId = "generic";
      const wrongMismatch = r.tools.filter((t) => t.name === "handoff_to_human" && t.reason === "price_mismatch" && amountsMatchTable([...lastCustomer, text].join(" "), pack));
      if (wrongMismatch.length && !retried) r.violations.push({ code: "price_mismatch_but_table", detail: "O valor que a pessoa disse está na tabela. Confirme pelo marcador e não passe a conversa por price_mismatch." });
      if (wrongMismatch.length && retried && r.replies.length) r.tools = r.tools.filter((t) => !wrongMismatch.includes(t));
      // No handoff active and none asked now, but the text says it was already done: the owner was never told.
      const claimsDone = !state.handoff.active && !r.tools.some((t) => t.name === "handoff_to_human") && r.replies.some(claimsHandoffDone);
      if (claimsDone && !retried && !(state.handoff.ended && isPersonAsk(text))) r.violations.push({ code: "handoff_claim_without_handoff", detail: "A resposta diz que a conversa já foi passada, mas não há passagem ativa. Se a pessoa quer falar com alguém, chame handoff_to_human. Se não, não diga que passou." });

      if (r.violations.length) {
        meta.violations.push(...r.violations);
        // After the retry, sentence-level violations drop only their sentences. Anything else ends in the fallback.
        if (retried && r.violations.every((v) => SOFT_SENTENCE_CODES.has(v.code))) {
          r.replies = dropSoftSentences(r.replies);
          if (r.replies.length || r.tools.length) { meta.dropped = [...new Set(r.violations.map((v) => v.code))]; result = r; break; }
        }
        if (retried) break;
        retried = true;
        messages.push({ role: "assistant", content: JSON.stringify(out) }, { role: "user", content: correction(r.violations) });
        continue;
      }
      result = r;
      break;
    }

    if (lastOut?.memory && typeof lastOut.memory === "object") {
      for (const k of MEMORY_FIELDS) {
        const val = lastOut.memory[k];
        if (val !== null && val !== undefined && String(val).trim()) state.memory[k] = maskSensitive(String(val)).text.slice(0, MEMORY_VALUE_MAX);
      }
    }
    if (!result) {
      // Honest fallback: say there was a problem and hand the chat to a person. Never a guess.
      meta.fallback = true;
      meta.path = "fallback";
      const h = pushHandoff("bot_error", codeSummary("O assistente não conseguiu responder com segurança e passou a conversa.", state, history, text));
      return finish(fitTurn(pre, [], [h]));
    }
    if (typeof lastOut.summary === "string" && lastOut.summary.trim()) summary = maskSensitive(lastOut.summary).text.slice(0, ROLLING_SUMMARY_MAX);
    if (result.usedExclamation) state.exclamationUsed = true;

    // ------------------------------------------------ rules the model cannot skip
    const hasHandoff = () => result.tools.some((t) => t.name === "handoff_to_human");
    // "É golpe?": the official-number sentence word for word, and the chat goes to a person, every time.
    if (isScamQuestion(text)) {
      const official = pack.texts.official_number;
      if (official && !pre.includes(official) && !(introSent || intro().length)) pre.push(official);
      if (!hasHandoff()) result.tools.push({ name: "handoff_to_human", reason: "scam_concern",
        summary: codeSummary("A pessoa perguntou se é golpe ou se o número é oficial. O assistente disse o aviso do número oficial.", state, history, text) });
    }
    // "Já paguei": a payment the bot cannot see always goes to a person. Anger makes it persistent_frustration.
    if (isPaidClaim(text)) {
      const angry = isAngry(rawText);
      const h = result.tools.find((t) => t.name === "handoff_to_human");
      if (!h) result.tools.push({ name: "handoff_to_human", reason: angry ? "persistent_frustration" : "not_in_kb", textId: "generic",
        summary: codeSummary("A pessoa diz que já pagou. O assistente não vê pagamento, a pessoa da equipe confere.", state, history, text) });
      else if (["ready_to_close", "concession_request"].includes(h.reason)) Object.assign(h, { reason: angry ? "persistent_frustration" : "not_in_kb", textId: "generic" });
    }
    // Ask for a person after a handoff ended, or the model insisting the chat was passed: a new handoff, by code.
    const noHandoffYet = !state.handoff.active && !hasHandoff();
    const askAgain = Boolean(state.handoff.ended) && isPersonAsk(text);
    if (noHandoffYet && (askAgain || result.replies.some(claimsHandoffDone))) {
      result.tools.push({ name: "handoff_to_human", reason: "asked_for_person",
        summary: codeSummary(askAgain ? "A conversa tinha voltado ao assistente e a pessoa pediu de novo para falar com alguém." : "O assistente disse que a conversa já estava com a equipe sem passagem ativa, então ela foi passada agora.", state, history, text) });
      result.replies = dropHandoffClaims(result.replies);
      meta.forcedHandoff = "asked_for_person";
    }
    // After the wait for a person ran out, "já que não tem ninguém... quanto sai?" is not an ask for a person.
    const modelAsk = (t) => t.name === "handoff_to_human" && t.reason === "asked_for_person";
    if (state.personWait?.status === "unavailable" && !isPersonAsk(text) && !PERSON_WORD.test(normalizeText(text)) && result.tools.some(modelAsk)) {
      const rest = dropHandoffClaims(result.replies);
      if (rest.length) { result.tools = result.tools.filter((t) => !modelAsk(t)); result.replies = rest; }
    }
    // A discount or haggle always goes to a person, even if the model only said no.
    if (!state.handoff.active && !hasHandoff() && (isDiscountAsk(text) || asksOtherPrice(text, pack))) {
      result.tools.push({ name: "handoff_to_human", reason: "concession_request", summary: codeSummary("A pessoa pediu desconto ou outro preço fora da tabela.", state, history, text) });
      meta.forcedHandoff = "concession_request";
    }
    // Wants to close but asks for a person first: the person wins. One handoff per reason.
    if (isPersonAsk(text)) for (const t of result.tools) if (t.name === "handoff_to_human" && t.reason === "ready_to_close") t.reason = "asked_for_person";
    result.tools = result.tools.filter((t, i, all) => t.name !== "handoff_to_human" || all.findIndex((x) => x.name === "handoff_to_human" && x.reason === t.reason) === i);

    // ------------------------------------------------ tool calls -> actions and fixed texts
    if (result.tools.some((t) => t.name === "opt_out")) {
      state.optedOut = true;
      actions.push({ type: "opt_out" });
      meta.path = "opt_out_model";
      return finish([pack.texts.stop_confirmation], { withButtons: false });
    }
    const tail = [];
    for (const t of result.tools) {
      if (t.name === "handoff_to_human") {
        const textId = t.textId ?? (t.reason === "concession_request" && isPaymentMethodAsk(text) ? "handoff_payment_method" : null);
        tail.push(pushHandoff(t.reason, t.summary, { textId }));
      }
      if (t.name === "register_interest") {
        if (!state.interests.includes(t.product)) state.interests.push(t.product);
        actions.push({ type: "register_interest", product: t.product, note: t.note });
      }
    }
    if (debug) meta.lastOutput = lastOut;
    let modelReplies = result.replies;
    if (firstReply) modelReplies = modelReplies.map((r, i) => (i === 0 ? stripGreeting(r) : r)).filter(Boolean);
    // Off topic gets the fixed text, never the model's words, and no handoff.
    if (result.tools.some((t) => t.name === "off_topic") && !result.tools.some((t) => t.name === "handoff_to_human" || t.name === "register_interest")) {
      meta.path = "off_topic";
      modelReplies = [pack.texts.off_topic];
    }
    if (result.tools.some((t) => t.name === "register_interest") && !modelReplies.length) modelReplies = [pack.texts.interest_registered];
    modelReplies = dropRepeatedSentences(modelReplies, [...pre, ...tail, ...(introSent ? [pack.texts.intro] : [])]);
    if (tail.length) modelReplies = dropHandoffOffers(modelReplies);
    if (state.personWait?.status === "handed" && state.handoff.active) modelReplies = dropHelpOffers(modelReplies);
    if (meta.personWait) modelReplies = dropTeamTalk(modelReplies);
    if (meta.personWait === "only_person") modelReplies = modelReplies.filter((r) => !/\?\s*$/.test(r));
    if (firstReply && modelReplies.length > 1 && modelReplies.join(" ").length <= LIMITS.maxChars) modelReplies = [modelReplies.join(" ")];
    const fitted = fitTurn(pre, modelReplies, [...new Set(tail)]);
    // A person-wait text goes before the model's words, never after.
    if (meta.personWait) {
      const isPre = (x) => pre.includes(x);
      const isTail = (x) => tail.includes(x);
      return finish([...fitted.filter(isPre), ...fitted.filter((x) => isTail(x) && !isPre(x)), ...fitted.filter((x) => !isPre(x) && !isTail(x))]);
    }
    return finish(fitted);
  }

  // Text the channel can show right away, before reply() calls the model: the fixed intro on the first answer of a
  // chat, so the customer sees something in a second. Empty when the turn is answered by code anyway. The channel
  // stores it as a bot message, and reply() sees it in the history and does not send it again.
  async function prelude(input) {
    const pack = await getPack();
    const state = normalizeState(input.state);
    const history = Array.isArray(input.history) ? input.history : [];
    const message = { kind: "text", ...(input.message ?? {}) };
    if (state.introduced || history.some((h) => h.role === "bot")) return [];
    if (typeof input.isNewConversation === "boolean" && !input.isNewConversation) return [];
    if (!["text", "button", "audio_transcript"].includes(message.kind)) return [];
    const button = message.kind === "button" ? pack.buttons[message.buttonId] ?? null : null;
    if (button?.code) return [];
    const raw = button?.ask ?? (typeof message.text === "string" ? message.text : "");
    if (!raw.trim() || maskSensitive(raw).found || flagCheck(raw) || isTypedDispute(raw) || isLifeRisk(raw) || isOptOut(raw) || isBareGreeting(raw)) return [];
    return [pack.texts.intro];
  }

  return {
    reply,
    prelude,
    // The channel reports that the wait for a person ran out and the owner did not take the chat. The bot says it
    // could not reach anyone now and goes on. The next ask for a person is an ordinary handoff.
    async personTimeout(stateIn) {
      const pack = await getPack();
      const state = normalizeState(stateIn);
      const expiredWait = personWaitExpired(state.personWait, { now: clock() });
      if (!expiredWait) return { status: "not_waiting", state };
      state.personWait = expiredWait;
      state.handoff = { ...state.handoff, active: false, ended: true };
      return { status: "sent", text: pack.texts.person_unavailable, state, quickReplies: pickQuickReplies(state, pack) };
    },
    async pack() { return getPack(); },
    async systemPrompt() { return systemPrompt(await getPack()); },
  };
}
