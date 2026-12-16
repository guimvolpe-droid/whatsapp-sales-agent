// Quick replies: shortcuts for the common paths. The customer can always type instead. The code picks them from the
// conversation state, so they are stable and cost no model call. A tap arrives as message.kind "button" with
// buttonId. A button with `ask` becomes that question for the model. A button with `code` takes a fixed path, no model.
// Titles up to 20 characters (contracts.mjs LIMITS.maxQuickReplyTitle).

export const BUTTONS = Object.freeze({
  "qr.precos": { title: "Ver preços", ask: "Quanto custa? Quero ver os preços dos pacotes." },
  "qr.como-funciona": { title: "Como funciona", ask: "Como funciona, do pedido até a entrega?" },
  "qr.portfolio": { title: "Ver portfólio", ask: "Onde vejo exemplos de vídeos que vocês fizeram?" },
  "qr.prazo": { title: "Prazo de entrega", ask: "Quanto tempo demora para ficar pronto?" },
  "qr.pagamento": { title: "Como pago", ask: "Como é o pagamento?" },
  "qr.plano-mensal": { title: "Plano mensal", ask: "Como funciona o plano mensal?" },
  "qr.fechar": { title: "Quero fechar", code: "ready_to_close" },
  "qr.pessoa": { title: "Falar com uma pessoa", code: "asked_for_person" },
  // After the wait for a person ran out, the customer can still insist on a person.
  "qr.so-pessoa": { title: "Só com uma pessoa", code: "asked_for_person" },
  // The only button under the sensitive-data or offensive-message alert. Never offered anywhere else.
  "qr.flag-dispute": { title: "É um erro", code: "flag_disputed" },
});
export const FLAG_DISPUTE_BUTTON = Object.freeze({ id: "qr.flag-dispute", title: "É um erro" });

// Topics a turn covered, read from the rendered replies (code, not the model).
export function topicsCovered(replies) {
  const t = replies.join(" ").toLowerCase();
  const seen = [];
  if (/r\$\s*\d/.test(t)) seen.push("qr.precos");
  if (/dias úteis/.test(t)) seen.push("qr.prazo");
  if (/roteiro/.test(t) && /aprova/.test(t)) seen.push("qr.como-funciona");
  if (/portfólio/.test(t)) seen.push("qr.portfolio");
  if (/metade|link de pagamento/.test(t)) seen.push("qr.pagamento");
  if (/plano mensal/.test(t)) seen.push("qr.plano-mensal");
  return seen;
}

// Buttons for the next customer turn. Nothing after an opt-out. A person is always one tap away while no handoff
// is pending.
export function pickQuickReplies(state, { max = 4, buttons = BUTTONS } = {}) {
  if (state.optedOut) return [];
  const seen = new Set(state.seen ?? []);
  const order = seen.has("qr.precos")
    ? ["qr.fechar", "qr.prazo", "qr.como-funciona", "qr.portfolio", "qr.pagamento"]
    : ["qr.precos", "qr.como-funciona", "qr.portfolio", "qr.prazo"];
  const handoff = Boolean(state.handoff?.active);
  let ids = order.filter((id) => !seen.has(id) && !(handoff && id === "qr.fechar"));
  ids = ids.slice(0, handoff ? max : max - 1);
  if (!handoff) ids.push(state.personWait?.status === "unavailable" && buttons["qr.so-pessoa"] ? "qr.so-pessoa" : "qr.pessoa");
  return ids.filter((id) => buttons[id]).map((id) => ({ id, title: buttons[id].title }));
}
