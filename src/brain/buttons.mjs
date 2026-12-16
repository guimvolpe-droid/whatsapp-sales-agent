// Quick replies: shortcuts for the common paths. The customer can always type instead. The code picks them from the
// conversation state, so they are stable and cost no model call. A tap arrives as message.kind "button" with
// buttonId. A button with `ask` becomes that question for the model. A button with `code` takes a fixed path, no model.
// The buttons, their order and the patterns that mark a topic as covered come from the business pack.
// Titles up to 20 characters (contracts.mjs LIMITS.maxQuickReplyTitle).

export const PERSON_BUTTON = "qr.person";
// After the wait for a person ran out, the customer can still insist on a person.
export const ONLY_PERSON_BUTTON = "qr.only-person";
// The only button under the sensitive-data or offensive-message alert. Never offered anywhere else.
export const FLAG_DISPUTE_BUTTON = "qr.flag-dispute";

export const quickReply = (pack, id) => ({ id, title: pack.buttons[id].title });

const compiled = new Map();
const pattern = (source) => {
  if (!compiled.has(source)) compiled.set(source, new RegExp(source));
  return compiled.get(source);
};

// Topics a turn covered, read from the rendered replies (code, not the model). A button counts as covered when every
// one of its patterns matches.
export function topicsCovered(replies, pack) {
  const t = replies.join(" ").toLowerCase();
  return Object.entries(pack.buttons)
    .filter(([, b]) => b.coveredWhen.length && b.coveredWhen.every((p) => pattern(p).test(t)))
    .map(([id]) => id);
}

// Buttons for the next customer turn. Nothing after an opt-out. A person is always one tap away while no handoff
// is pending. While one is pending, no button that starts a handoff (`code`) is offered.
export function pickQuickReplies(state, pack, { max = 4 } = {}) {
  if (state.optedOut) return [];
  const seen = new Set(state.seen ?? []);
  const order = pack.buttonOrder.find((rule) => !rule.after || seen.has(rule.after))?.ids ?? [];
  const handoff = Boolean(state.handoff?.active);
  let ids = order.filter((id) => pack.buttons[id] && !seen.has(id) && !(handoff && pack.buttons[id].code));
  ids = ids.slice(0, handoff ? max : max - 1);
  if (!handoff) ids.push(state.personWait?.status === "unavailable" ? ONLY_PERSON_BUTTON : PERSON_BUTTON);
  return ids.map((id) => quickReply(pack, id));
}
