// The contract between the channel and the brain. The brain never sees WhatsApp, HTTP or the store.
// The channel never sees prompts, models or business rules. Both sides validate against this file.
//
//   brain.reply(ReplyInput) -> Promise<ReplyOutput>
//
// ReplyInput = {
//   conversationId: "web:<uuid>" | "wa:<E.164 without +>",
//   channel: "web" | "whatsapp",
//   isNewConversation: boolean,
//   history: [{ role: "customer"|"bot"|"owner", text, at, kind? }],   // before the current message
//   summary: string|null,            // rolling summary kept by the channel
//   state: object|null,              // brain state, opaque to the channel, stored and given back
//   handoff?: null | { at, reason }, // the channel's view, and it wins: an object means a handoff is pending,
//                                    // null means none (also after the owner gave the chat back to the bot).
//                                    // Left out means unknown: the brain falls back to its state and the history.
//   message: { text, at, kind, referral: null|{ source, ref }, buttonId: string|null, media?: string|null },
// }
//
// ReplyOutput = {
//   replies: string[],              // 0 to 3 balloons, plain pt-BR, markers already resolved
//   actions: Action[],              // side effects the channel runs
//   quick_replies: [{ id, title }], // 0 to 10. The customer can always type instead
//   summary: string|null,
//   state: object,
//   meta: { provider, attempts, violations: [], fallback: boolean, ms, path, maskedText? },
//     for logs and evals, except maskedText: the masked current message, which the channel stores in its place.
// }
//
// Action =
//   { type: "handoff_to_human", reason, summary, in_hours: boolean, next_slot: string|null, wait_ms?: number, urgent?: boolean }
//     wait_ms only with asked_for_person (person-wait.mjs): the channel notifies the owner and, if the owner does not
//     act in wait_ms, calls brain.personTimeout(state) and sends its text. Left out = an ordinary handoff.
//     urgent is set on the life-risk path. The channel also treats URGENT_REASONS as urgent.
// | { type: "register_interest", product, note }
// | { type: "opt_out" }
//
// When the owner holds the conversation (session mode "owner") the channel never calls the brain, and a turn that
// was already running when the owner acted is dropped by the channel. The silence is the channel's guarantee, not
// the brain's.

// Who the bot answers. Pure, used by the channel.
// - A new contact is always answered.
// - Once the owner wrote in the conversation (WhatsApp Business app echo, the owner panel, imported history), the bot
//   stays quiet there. Only the owner gives it back, and then only owner lines after that release count.
export function shouldBotAnswer({ history = [], ownerWrote = false, releasedAt = null } = {}) {
  if (ownerWrote) return false;
  const since = releasedAt ? Date.parse(releasedAt) : null;
  const ownerLine = (h) => h?.role === "owner" && (since === null || (h.at && Date.parse(h.at) > since));
  return !(Array.isArray(history) && history.some(ownerLine));
}

export const CHANNELS = ["web", "whatsapp"];
export const ROLES = ["customer", "bot", "owner"];
export const MESSAGE_KINDS = ["text", "audio_transcript", "image_caption", "button", "unsupported"];

// Closed list. The model may ask for any of them except the code-only ones, which the brain sets itself.
export const HANDOFF_REASONS = [
  "asked_for_person",
  "ready_to_close", // wants to close or pay: the bot takes no payment
  "concession_request", // discount, coupon, installments, another payment method, an exception to the table
  "price_mismatch", // the customer quotes a price the table does not have
  "large_or_custom_deal",
  "legal_threat",
  "not_in_kb",
  "persistent_frustration",
  "scam_concern",
  "media_unsupported",
  "life_risk",
  "bot_error",
  "flag_disputed", // the customer tapped "É um erro" on the sensitive-data or offensive-message alert
];
export const CODE_ONLY_REASONS = ["media_unsupported", "life_risk", "bot_error", "flag_disputed"];
export const URGENT_REASONS = ["legal_threat", "life_risk"];

export const ACTION_TYPES = ["handoff_to_human", "register_interest", "opt_out"];

export const LIMITS = Object.freeze({
  maxReplies: 3,
  maxReplyChars: 350,
  maxTotalChars: 700,
  maxQuickReplies: 10,
  // WhatsApp reply button title is 20 chars, list row title is 24. Titles <= 20 fit either.
  maxQuickReplyTitle: 20,
  maxHandoffSummary: 600,
});

const isStr = (v) => typeof v === "string";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isIso = (v) => isStr(v) && !Number.isNaN(Date.parse(v));

/** @returns {string[]} errors, empty when valid */
export function validateReplyInput(input) {
  const errors = [];
  if (!isObj(input)) return ["input: not an object"];
  if (!isStr(input.conversationId) || !/^(web|wa):.+/.test(input.conversationId)) errors.push("conversationId: expected web:<id> or wa:<id>");
  if (!CHANNELS.includes(input.channel)) errors.push("channel: not in " + CHANNELS.join("|"));
  if (typeof input.isNewConversation !== "boolean") errors.push("isNewConversation: boolean");
  if (!Array.isArray(input.history)) errors.push("history: array");
  else
    input.history.forEach((h, i) => {
      if (!ROLES.includes(h?.role)) errors.push(`history[${i}].role: not in ${ROLES.join("|")}`);
      if (!isStr(h?.text)) errors.push(`history[${i}].text: string`);
    });
  if (input.summary !== null && !isStr(input.summary)) errors.push("summary: string or null");
  if (input.state !== null && !isObj(input.state)) errors.push("state: object or null");
  if (input.handoff !== null && input.handoff !== undefined && !isObj(input.handoff)) errors.push("handoff: object or null");
  const message = input.message;
  if (!isObj(message)) errors.push("message: object");
  else {
    if (!isStr(message.text)) errors.push("message.text: string");
    if (!isIso(message.at)) errors.push("message.at: ISO date");
    if (!MESSAGE_KINDS.includes(message.kind)) errors.push("message.kind: not in " + MESSAGE_KINDS.join("|"));
    if (message.kind === "button" && (!isStr(message.buttonId) || !message.buttonId)) errors.push("message.buttonId: required when kind is button");
    else if (message.buttonId !== null && message.buttonId !== undefined && !isStr(message.buttonId)) errors.push("message.buttonId: string or null");
  }
  return errors;
}

/** @returns {string[]} errors, empty when valid */
export function validateReplyOutput(out) {
  const errors = [];
  if (!isObj(out)) return ["output: not an object"];
  if (!Array.isArray(out.replies)) errors.push("replies: array");
  else {
    if (out.replies.length > LIMITS.maxReplies) errors.push(`replies: more than ${LIMITS.maxReplies}`);
    let total = 0;
    out.replies.forEach((r, i) => {
      if (!isStr(r) || !r.trim()) errors.push(`replies[${i}]: non-empty string`);
      else {
        total += r.length;
        if (r.length > LIMITS.maxReplyChars) errors.push(`replies[${i}]: over ${LIMITS.maxReplyChars} chars`);
        if (/\{\{[^}]*\}\}/.test(r)) errors.push(`replies[${i}]: unresolved marker`);
      }
    });
    if (total > LIMITS.maxTotalChars) errors.push(`replies: over ${LIMITS.maxTotalChars} chars in total`);
  }
  if (!Array.isArray(out.actions)) errors.push("actions: array");
  else
    out.actions.forEach((a, i) => {
      if (!ACTION_TYPES.includes(a?.type)) return errors.push(`actions[${i}].type: not in ${ACTION_TYPES.join("|")}`);
      if (a.type === "handoff_to_human") {
        if (!HANDOFF_REASONS.includes(a.reason)) errors.push(`actions[${i}].reason: not in the closed list`);
        if (!isStr(a.summary) || !a.summary.trim()) errors.push(`actions[${i}].summary: non-empty string`);
        else if (a.summary.length > LIMITS.maxHandoffSummary) errors.push(`actions[${i}].summary: over ${LIMITS.maxHandoffSummary} chars`);
        if (typeof a.in_hours !== "boolean") errors.push(`actions[${i}].in_hours: boolean`);
        if (a.next_slot !== null && a.next_slot !== undefined && !isStr(a.next_slot)) errors.push(`actions[${i}].next_slot: string or null`);
        if (a.wait_ms !== undefined && !(Number.isFinite(a.wait_ms) && a.wait_ms > 0 && a.reason === "asked_for_person")) errors.push(`actions[${i}].wait_ms: positive number, only with asked_for_person`);
      }
      if (a.type === "register_interest") {
        if (!isStr(a.product) || !a.product) errors.push(`actions[${i}].product: non-empty string`);
        if (a.note !== null && a.note !== undefined && !isStr(a.note)) errors.push(`actions[${i}].note: string or null`);
      }
    });
  const quickReplies = out.quick_replies;
  if (!Array.isArray(quickReplies)) errors.push("quick_replies: array, empty when there are no buttons");
  else {
    if (quickReplies.length > LIMITS.maxQuickReplies) errors.push(`quick_replies: more than ${LIMITS.maxQuickReplies}`);
    const ids = new Set();
    quickReplies.forEach((q, i) => {
      if (!isStr(q?.id) || !q.id) errors.push(`quick_replies[${i}].id: non-empty string`);
      else if (ids.has(q.id)) errors.push(`quick_replies[${i}].id: repeated`);
      else ids.add(q.id);
      if (!isStr(q?.title) || !q.title.trim()) errors.push(`quick_replies[${i}].title: non-empty string`);
      else if (q.title.length > LIMITS.maxQuickReplyTitle) errors.push(`quick_replies[${i}].title: over ${LIMITS.maxQuickReplyTitle} chars`);
    });
  }
  if (out.summary !== null && !isStr(out.summary)) errors.push("summary: string or null, always present");
  if (!isObj(out.state)) errors.push("state: object");
  return errors;
}
