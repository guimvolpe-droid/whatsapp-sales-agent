// Owner notifications: a handoff, or interest in a service that does not exist yet.
// Sinks are composable: the dev server uses the file and console sinks; email, WhatsApp and push are injected.
// Owner-facing texts are pt-BR, like the owner.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const REASON_LABELS = {
  asked_for_person: "pediu para falar com uma pessoa",
  ready_to_close: "quer fechar o pedido",
  concession_request: "pediu desconto ou condição especial",
  price_mismatch: "citou um preço diferente da tabela",
  large_or_custom_deal: "pedido grande ou fora dos pacotes",
  legal_threat: "falou em Procon, advogado ou processo",
  not_in_kb: "perguntou algo que o bot não sabe",
  persistent_frustration: "está frustrado com o atendimento",
  scam_concern: "desconfia de golpe",
  media_unsupported: "mandou mídia que o bot não lê",
  life_risk: "falou de risco à vida",
  bot_error: "o bot teve erro ao responder",
  flag_disputed: "tocou em É um erro no alerta de mensagem sensível ou ofensiva",
};

export function handoffText({ session, reason, summary, urgent = false, waitMin = 0 }) {
  const who = customerLabel(session);
  const last = session.history.filter((m) => m.role === "customer").slice(-4).map((m) => "> " + oneLine(m.text)).join("\n");
  return [
    urgent ? "URGENTE" : null,
    `Conversa passada para você: ${who}`,
    `Motivo: ${REASON_LABELS[reason] || reason}`,
    summary ? `Resumo: ${summary}` : null,
    last ? `Últimas mensagens do cliente:\n${last}` : null,
    waitMin ? `O bot disse que vai ver se tem alguém disponível. Se você não entrar na conversa em ${waitMin} minutos, o bot avisa o cliente que não conseguiu e segue o atendimento.` : null,
    session.channel === "whatsapp"
      ? `Para assumir, responda o cliente pelo app. O bot para nessa conversa quando você escreve. Para devolver ao bot, mande para o número da empresa: #bot ${session.id.replace(/^wa:/, "")}`
      : `Para assumir, abra o painel do dono.`,
  ].filter(Boolean).join("\n\n");
}

export function interestText({ session, product, contact }) {
  return `Interesse registrado: ${product}, de ${customerLabel(session)}${contact ? ", contato " + contact : ""}.`;
}

function customerLabel(session) {
  const name = session.customer?.name ? session.customer.name + " " : "";
  if (session.channel === "whatsapp") return `${name}(+${session.id.replace(/^wa:/, "")})`.trim();
  return `${name}conversa web ${session.id}`.trim();
}

const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").slice(0, 300);

// Appends one JSON line per event. The demo owner panel reads the session store, this is the audit trail.
export function fileSink(path) {
  mkdirSync(dirname(path), { recursive: true });
  return async (event) => appendFileSync(path, JSON.stringify(event) + "\n");
}

export function consoleSink(log = console.log) {
  return async (event) => log(`[aviso ao dono] ${event.kind}\n${event.text}\n`);
}

// sendEmail({ subject, text }) and sendWhatsApp(text) are injected so tests never touch the network.
export function emailSink(sendEmail) {
  return async (event) => sendEmail({ subject: (event.urgent ? "URGENTE " : "") + (event.kind === "handoff" ? "Chatbot: conversa passada para você" : "Chatbot: interesse registrado"), text: event.text });
}

export function whatsappOwnerSink(sendToOwner) {
  // WhatsApp only delivers free text inside the 24 h window opened by the owner. Outside it, the send fails
  // and the other sinks still carry the notice. An approved message template removes that limit.
  return async (event) => sendToOwner(event.text);
}

// Push to the owner's phone through any HTTP push service that takes a POST with a text body. The push carries no
// customer data (no name, number or text): a push URL is often readable by whoever knows it. Only events with
// push: true ring (wait for a person, urgent reason); the full notice goes by the other sinks.
export function pushText(event) {
  const where = event.channel === "whatsapp" ? "no WhatsApp" : "no chat do site";
  if (event.waitMin) return `Um cliente pediu para falar com uma pessoa ${where}. Se você responder em até ${event.waitMin} minutos, o bot para. Se não, ele avisa o cliente e segue.`;
  return `URGENTE: uma conversa ${where} precisa de você (${REASON_LABELS[event.reason] || "motivo urgente"}).`;
}

export function pushSink({ url, fetchImpl = globalThis.fetch, title = "Sales agent" }) {
  if (!/^https:\/\//.test(String(url || ""))) throw new Error("pushSink: url must be https");
  return async (event) => {
    if (!event.push) return;
    const res = await fetchImpl(url, { method: "POST", headers: { Title: title, Priority: event.urgent ? "urgent" : "high" }, body: pushText(event) });
    if (!res.ok) throw new Error(`push HTTP ${res.status}`);
  };
}

export function createNotifier(sinks = []) {
  const emit = async (event) => {
    const errors = [];
    for (const sink of sinks) {
      try { await sink(event); } catch (err) { errors.push(String(err?.message || err)); }
    }
    if (errors.length === sinks.length && sinks.length) throw new Error("all notify sinks failed: " + errors.join("; "));
    return { errors };
  };
  return {
    async handoff({ session, reason, summary, urgent = false, waitMin = 0 }) {
      // push: true asks the push sink to ring the owner's phone: a wait for a person or an urgent reason.
      return emit({ kind: "handoff", at: new Date().toISOString(), conversationId: session.id, reason, urgent, waitMin, push: Boolean(waitMin) || urgent,
        channel: session.channel, text: handoffText({ session, reason, summary, urgent, waitMin }) });
    },
    async interest({ session, product, contact }) {
      return emit({ kind: "interest", at: new Date().toISOString(), conversationId: session.id, product, text: interestText({ session, product, contact }) });
    },
  };
}
