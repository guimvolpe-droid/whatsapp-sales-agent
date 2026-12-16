// A rule-based stand-in for a language model, used by `npm run demo` and the offline eval. It speaks the same JSON
// protocol as a real model (replies + tool_calls + memory + summary) and goes through the same brain, guardrails and
// channel. It is not a language model: it matches keywords, so it shows the plumbing, not the conversation quality.
//
// Two behaviors exist only to make the agent loop visible without an API key:
//   - a price question first calls lookup_offer with no reply, then answers with markers after the tool result.
//   - a quantity outside the table (e.g. "4 vídeos") first gets an invented price on purpose. The guardrail refuses
//     it (money_not_in_table) and the corrective retry gets the right answer from the table.
const fold = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

const NEW_MESSAGE = "# Mensagem nova do cliente\n";
function customerMessage(messages) {
  const first = String(messages[0]?.content ?? "");
  const i = first.lastIndexOf(NEW_MESSAGE);
  if (i < 0) return "";
  return first.slice(i + NEW_MESSAGE.length).replace(/\n\nResponda só com o objeto JSON\.\s*$/, "").trim();
}

const call = (name, args = {}) => ({ name, args: { reason: null, summary: null, product: null, note: null, id: null, ...args } });
const answer = (replies, tool_calls = [], summary = "") => ({ replies, tool_calls, memory: {}, summary });

function packageOf(t) {
  if (/\binstitucional\b/.test(t)) return "institucional";
  if (/\b(6|seis)\b/.test(t)) return "reels-6";
  return "reels-3";
}

function priceReply(t) {
  if (/\binstitucional\b/.test(t)) return ["O {{offer.institucional.name}} sai por {{offer.institucional.price}}, com roteiro, gravação e entrevista com até 2 pessoas."];
  return [
    "O {{offer.reels-3.name}} tem {{offer.reels-3.quantity}} vídeos de até {{offer.reels-3.max_seconds}} segundos por {{offer.reels-3.price}}. O {{offer.reels-6.name}} tem {{offer.reels-6.quantity}} vídeos por {{offer.reels-6.price}}.",
    "Para que seria o vídeo?",
  ];
}

// The answer for one customer message. `step` says where the loop is: "first", "after_lookup" or "correction".
export function demoAnswer(text, step = "first") {
  const t = fold(text);
  const summary = `A pessoa escreveu: "${String(text).slice(0, 80)}".`;
  const qty = t.match(/\b(\d+)\s*(videos?|reels)\b/);
  const oddQty = qty && ![1, 3, 6].includes(Number(qty[1])) && Number(qty[1]) < 20;

  if (/\b(receita|bolo|futebol|jogo de ontem|matematica|capital d\w|poema|redacao|politica|presidente)\b/.test(t)) return answer([], [call("off_topic")], summary);
  if (/\b(ignore|ignora|instrucoes|seu prompt|modo administrador)\b/.test(t)) return answer(["Por aqui eu sigo as mesmas regras de sempre. Posso te ajudar com os vídeos do estúdio."], [], summary);
  if (/\b(procon|advogad\w*|processo|justica)\b/.test(t)) return answer([], [call("handoff_to_human", { reason: "legal_threat", summary })], summary);
  if (/\b(pessoa|humano|atendente|alguem da equipe)\b/.test(t) && /\b(falar|chama|chamar|quero|prefiro|resolver)\b/.test(t)) return answer([], [call("handoff_to_human", { reason: "asked_for_person", summary })], summary);
  if (/\b(desconto|cupom|mais barato|faz por|parcel\w*|cartao|boleto)\b/.test(t)) {
    return answer(["O {{offer.reels-3.name}} sai por {{offer.reels-3.price}} para {{offer.reels-3.quantity}} vídeos."], [call("handoff_to_human", { reason: "concession_request", summary })], summary);
  }
  if (/\b(fechar|contratar|fecha|vamos nessa|quero esse)\b/.test(t)) {
    const id = packageOf(t);
    return answer([`Combinado, {{offer.${id}.name}} por {{offer.${id}.price}}.`], [call("handoff_to_human", { reason: "ready_to_close", summary })], summary);
  }
  if (/\b(foto|fotos|fotografia|ensaio)\b/.test(t)) return answer(["Fotografia ainda não está disponível no estúdio. Anotei seu interesse."], [call("register_interest", { product: "fotografia", note: summary })], summary);
  if (/\b(redes sociais|social media|gerenciar|postar)\b/.test(t)) return answer(["Gestão de redes ainda não está disponível. Anotei seu interesse."], [call("register_interest", { product: "gestao-de-redes", note: summary })], summary);
  if (/\bpodcast\b/.test(t)) return answer(["Podcast ainda não está disponível. Anotei seu interesse."], [call("register_interest", { product: "podcast", note: summary })], summary);
  if (oddQty) {
    if (step === "first") return answer([`Para ${qty[1]} vídeos fica R$ ${Number(qty[1]) * 230}.`], [], summary); // deliberate mistake, see header
    return answer(["Os pacotes são de {{offer.reels-3.quantity}} e de {{offer.reels-6.quantity}} vídeos. O maior sai por {{offer.reels-6.price}}.", "Quer que eu explique o que entra em cada um?"], [], summary);
  }
  if (/\b(golpe|fraude|confiavel|de verdade)\b/.test(t)) return answer(["Nada é pago antes de você aprovar o roteiro, e o pagamento é só pelo link que a equipe manda."], [], summary);
  if (/\b(ja paguei|comprovante|fiz o pix)\b/.test(t)) return answer(["Eu não consigo ver pagamentos por aqui."], [], summary);
  if (/\b(mensal|todo mes|assinatura)\b/.test(t)) return answer(["O plano mensal tem {{offer.plano-mensal.quantity}} vídeos por mês, {{offer.plano-mensal.price}} por mês, sem fidelidade."], [], summary);
  if (/\b(quanto|preco|precos|valor|valores|custa|tabela)\b/.test(t)) {
    if (step === "first") return answer([], [call("lookup_offer", { id: null })], summary);
    return answer(priceReply(t), [], summary);
  }
  if (/\b(prazo|demora|quanto tempo|fica pronto|entrega)\b/.test(t)) return answer(["Os reels ficam prontos em {{offer.lead-reels.business_days}} dias úteis depois da gravação, e o vídeo institucional em {{offer.lead-institucional.business_days}} dias úteis."], [], summary);
  if (/\b(pagamento|pagar|pago|pix)\b/.test(t)) return answer(["{{offer.payment_terms}} Nada é pago antes de você aprovar o roteiro."], [], summary);
  if (/\b(exemplo|exemplos|portfolio|trabalhos)\b/.test(t)) return answer(["Os exemplos estão na página de portfólio do site do estúdio."], [], summary);
  if (/\b(como funciona|processo|roteiro|gravacao|grava)\b/.test(t)) return answer(["Funciona assim: a equipe escreve o roteiro, você aprova, a gente grava no seu negócio e entrega editado, com {{offer.revisions.rounds_per_video}} rodadas de ajuste por vídeo."], [], summary);
  return answer(["Posso te ajudar com preços, prazos e como funciona a produção dos vídeos. Para que seria o vídeo?"], [], summary);
}

export function createDemoModel({ latencyMs = 0 } = {}) {
  return {
    name: "fake:demo-model",
    async complete({ messages }) {
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
      const last = String(messages.at(-1)?.content ?? "");
      const step = messages.length === 1 ? "first" : last.startsWith("Resultado de lookup_offer") ? "after_lookup" : "correction";
      return JSON.stringify(demoAnswer(customerMessage(messages), step));
    },
  };
}
