// Quick replies: shortcuts for the common paths. The customer can always type instead. The code picks them from the
// conversation state, so they are stable and cost no model call. A tap arrives as message.kind "button" with
// buttonId. A button with `ask` becomes that question for the model. A button with `code` takes a fixed path, no model.
// Titles up to 20 characters (contracts.mjs LIMITS.maxQuickReplyTitle).

export const BUTTONS = Object.freeze({
  "qr.prices": { title: "Ver preços", ask: "Quanto custa? Quero ver os preços dos pacotes." },
  "qr.how-it-works": { title: "Como funciona", ask: "Como funciona, do pedido até a entrega?" },
  "qr.portfolio": { title: "Ver portfólio", ask: "Onde vejo exemplos de vídeos que vocês fizeram?" },
  "qr.lead-time": { title: "Prazo de entrega", ask: "Quanto tempo demora para ficar pronto?" },
  "qr.payment": { title: "Como pago", ask: "Como é o pagamento?" },
  "qr.monthly-plan": { title: "Plano mensal", ask: "Como funciona o plano mensal?" },
  "qr.close-deal": { title: "Quero fechar", code: "ready_to_close" },
  "qr.person": { title: "Falar com uma pessoa", code: "asked_for_person" },
  // After the wait for a person ran out, the customer can still insist on a person.
  "qr.only-person": { title: "Só com uma pessoa", code: "asked_for_person" },
  // The only button under the sensitive-data or offensive-message alert. Never offered anywhere else.
  "qr.flag-dispute": { title: "É um erro", code: "flag_disputed" },
});
export const FLAG_DISPUTE_BUTTON = Object.freeze({ id: "qr.flag-dispute", title: "É um erro" });

// Topics a turn covered, read from the rendered replies (code, not the model).
export function topicsCovered(replies) {
  const t = replies.join(" ").toLowerCase();
  const seen = [];
  if (/r\$\s*\d/.test(t)) seen.push("qr.prices");
  if (/dias úteis/.test(t)) seen.push("qr.lead-time");
  if (/roteiro/.test(t) && /aprova/.test(t)) seen.push("qr.how-it-works");
  if (/portfólio/.test(t)) seen.push("qr.portfolio");
  if (/metade|link de pagamento/.test(t)) seen.push("qr.payment");
  if (/plano mensal/.test(t)) seen.push("qr.monthly-plan");
  return seen;
}

// Buttons for the next customer turn. Nothing after an opt-out. A person is always one tap away while no handoff
// is pending.
export function pickQuickReplies(state, { max = 4, buttons = BUTTONS } = {}) {
  if (state.optedOut) return [];
  const seen = new Set(state.seen ?? []);
  const order = seen.has("qr.prices")
    ? ["qr.close-deal", "qr.lead-time", "qr.how-it-works", "qr.portfolio", "qr.payment"]
    : ["qr.prices", "qr.how-it-works", "qr.portfolio", "qr.lead-time"];
  const handoff = Boolean(state.handoff?.active);
  let ids = order.filter((id) => !seen.has(id) && !(handoff && id === "qr.close-deal"));
  ids = ids.slice(0, handoff ? max : max - 1);
  if (!handoff) ids.push(state.personWait?.status === "unavailable" && buttons["qr.only-person"] ? "qr.only-person" : "qr.person");
  return ids.filter((id) => buttons[id]).map((id) => ({ id, title: buttons[id].title }));
}
