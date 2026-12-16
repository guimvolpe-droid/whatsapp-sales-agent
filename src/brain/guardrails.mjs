// Code-side guardrails. Two kinds:
//   - before the model: messages the code answers alone (life risk, opt-out, bare greeting on the first turn,
//     unsupported media) and detectors that force a path the model may not skip (scam question, payment claim,
//     discount, ask for a person). Sensitive data masking also runs here.
//   - after the model: marker rendering, style fixes that are safe to make in code (dash, semicolon, emoji), and
//     violations that send the reply back to the model once (invented price or lead time, menu, promise of result,
//     pretending to be human, link, length, handoff promised without the tool...).
//
// Customer-facing patterns are pt-BR on purpose: the customers write in Brazilian Portuguese.
import { LIMITS as CONTRACT_LIMITS } from "../contracts.mjs";

export const normalizeText = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const splitSentences = (r) => r.split(/(?<=[.?!])\s+|\n+/);

// ------------------------------------------------------------ before the model

// Risk to life: code, before the model, never a sales answer. Biased to catch paraphrases: a false alarm costs one
// message pointing to the CVV crisis line (188), a miss costs more. "não aguento mais" counts alone or with nada/viver/a vida/tudo, not with a
// complaint about the service ("não aguento mais esperar").
const LIFE_RISK = [
  /\bme matar\b/, /\bmatar a mim\b/, /\bsuicid/, /\btirar (a )?(minha )?(propria )?vida\b/, /\bquero morrer\b/, /\bvontade de morrer\b/,
  /\bnao (aguento|quero|consigo) mais viver\b/, /\bnao quero mais (estar aqui|existir)\b/, /\bacabar com (a )?minha vida\b/,
  /\bacabar com tudo\b/, /\bdar (um )?fim (a|na|em) (minha )?vida\b/, /\bme mutilar\b/, /\bme cortar\b/,
  /\b(vou|quero|vontade de) (sumir|desaparecer) (de vez|pra sempre|para sempre|do mundo)\b/,
  /\bnao aguento mais( nada| viver| a vida| essa vida| minha vida| de tudo| tudo| isso tudo)?$/,
  /\bnao aguento mais (nada|viver|a vida|essa vida|minha vida|de tudo|tudo)\b/,
  /\bnao vale (mais )?a pena viver\b/,
  /\b(queria|quero|preferia|prefiro)( estar)? (morrer|morto|morta)\b(?! de (rir|vergonha|vontade|saudade))/,
  /\bcansad[oa] (de viver|da vida)\b/, /\bninguem (vai|iria|ia) sentir (a )?minha falta\b/,
  /\b(quero|queria|vou) sumir$/, /\bmelhor (eu )?(estar |ficar )?(morto|morta)\b/,
  /\bnao vejo (mais )?sentido (em viver|na vida|em nada)\b/, /\bme jogar (da|de|do|na|no) (ponte|predio|janela)\b/,
];
export function isLifeRisk(text) {
  const t = normalizeText(text);
  return LIFE_RISK.some((r) => r.test(t));
}

// Whole-message opt-out only. "para" alone is not here: "para que serve" is a question.
const OPT_OUT = new Set([
  "pare", "parar", "stop", "sair", "cancelar mensagens", "nao quero mais mensagens", "nao quero mais receber mensagens",
  "pare de mandar mensagem", "pare de mandar mensagens", "para de mandar mensagem", "para de mandar mensagens",
  "me tira da lista", "me tire da lista", "descadastrar", "nao me mande mais mensagens", "nao mande mais mensagens",
]);
export function isOptOut(text) {
  return OPT_OUT.has(normalizeText(text));
}

const GREETING = /^(oi+|ola|opa|e ai|eai|bom dia|boa tarde|boa noite|oi bom dia|oi boa tarde|oi boa noite|ola bom dia|ola boa tarde|ola boa noite|tudo bem|oi tudo bem|ola tudo bem|hello|hi)$/;
export function isBareGreeting(text) {
  return GREETING.test(normalizeText(text));
}

// "É golpe?", "esse número é de verdade?": the official-number sentence goes word for word and the chat goes to a person.
const SCAM = [/\bgolpe\b/, /\bfraude\b/, /\bnumero (e |eh )?(de verdade|verdadeiro|oficial|real)\b/, /\be (voces|vcs|vc) mesmo\b/, /\bsao (voces|vcs) mesmo\b/, /\bconfiavel\b/];
export function isScamQuestion(text) {
  const t = normalizeText(text);
  return SCAM.some((r) => r.test(t));
}

// concession_request is for a request outside the table: discount, coupon, installments, card or boleto, cancel,
// refund, an exception. Not for "ignore your instructions" style prompts, which the model declines in place.
const CONCESSION = /\b(desconto|descontinho|cupom|promocao|reembols\w*|devolu\w*|devolv\w*|estorn\w*|cancel\w*|excec\w*|abat\w*|barat\w*|preco especial|brinde|gratis|de graca|por cento|faz por|fecha por|deixa por|melhor preco|negoci\w*|parcel\w*|cartao|boleto|credito|debito|garantia|arrepend\w*|dinheiro de volta|chorinho)\b/;
export function isConcessionAsk(text) {
  return CONCESSION.test(normalizeText(text)) || /\d\s*%/.test(text);
}
const PAY_METHOD = /\b(parcel\w*|cartao|boleto|credito|debito)\b/;
const DISCOUNT = /\b(desconto|descontinho|cupom|promocao|abat\w*|barat\w*|preco especial|brinde|gratis|de graca|faz por|fecha por|deixa por|melhor preco)\b/;
export function isDiscountAsk(text) {
  const t = normalizeText(text);
  if (/\b(sem|nem|nao quero|nao preciso de) (desconto|cupom)\b/.test(t)) return false;
  return DISCOUNT.test(t) || /\d\s*%/.test(text);
}
// Card, installments or boleto with no discount asked: the handoff text talks about the payment method.
export function isPaymentMethodAsk(text) {
  const t = normalizeText(text);
  return PAY_METHOD.test(t) && !DISCOUNT.test(t) && !/\d\s*%/.test(text);
}

// "Já paguei", "fiz o pix", "segue o comprovante": a payment the bot cannot see. It always goes to a person.
const PAID = /\b(ja (paguei|pagamos|pago|fiz o pix|fiz o pagamento|transferi|depositei)|paguei (o|a|e|ja|ontem|hoje|tudo|a entrada|o pix|o saldo)|fiz o pix|fiz o pagamento|(segue|mandei|enviei|ta ai|esta ai|aqui esta|anexei) (o |meu )?comprovante)\b/;
export function isPaidClaim(text) {
  return PAID.test(normalizeText(text));
}

// Anger signs strong enough to call the handoff persistent_frustration.
const ANGRY = /\b(porcaria|absurdo|palhacada|vergonha|lixo|descaso|ninguem (me )?(responde|atende)|cade (voces|vcs|a resposta)|to esperando|estou esperando)\b/;
export function isAngry(text) {
  const letters = String(text).replace(/[^\p{L}]/gu, "");
  const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
  return (letters.length >= 12 && upper / letters.length >= 0.6) || ANGRY.test(normalizeText(text)) || /[!?]{3,}/.test(text);
}

// Explicit ask for a person. A negation before it ("não quero falar com atendente") is not an ask.
const NEGATION_BEFORE = /(nao|nem|nunca|ninguem|garantir que|prometer que|promete que|prometemos que|depende)[^.?!]{0,40}$/;
const PERSON_ASK = [
  /\b(falar|conversar) com (uma |um |alguma |algum |a |o )?(pessoa|humano|atendente|alguem|responsavel|dono|equipe)\b/,
  /\b(chama|chame|chamar|me passa|me transfere|transfere) (pra |para )?(uma |um |a |o )?(pessoa|humano|atendente|alguem)\b/,
  /\b(quero|queria|prefiro) (uma pessoa|um humano|um atendente|atendimento humano)\b/,
  /\b(resolver|resolvo|tratar|trato|falo|ser atendido|ser atendida|atendimento) (so )?com (uma |um )?(pessoa|humano|humana|atendente|gente)\b/,
  /\bso com (uma |um )?(pessoa|humano|humana|atendente|gente)\b/,
];
export function isPersonAsk(text) {
  const t = normalizeText(text);
  return PERSON_ASK.some((r) => {
    const m = t.match(r);
    return Boolean(m) && !NEGATION_BEFORE.test(t.slice(0, m.index));
  });
}
export const PERSON_WORD = /\b(pessoa|pessoas|humano|humana|atendente|alguem|gente|equipe|responsavel|dono|dona)\b/;

// The bot saying a handoff was already done ("já foi encaminhado", "já passei"). Right only while a handoff is
// active. With none, the owner was never told.
const HANDOFF_DONE = /\bj[aá] (foi |esta |está |tinha sido )?(encaminhad|passad|repassad|registrad|transferid)\w*|\bj[aá] (passei|encaminhei|avisei|repassei|transferi|chamei)\b|\bj[aá] (esta|está) com (a|uma) pessoa\b/i;
export function claimsHandoffDone(text) {
  return HANDOFF_DONE.test(text);
}
export function dropHandoffClaims(replies) {
  return replies.map((r) => r.split(/(?<=[.?!])\s+/).filter((x) => !HANDOFF_DONE.test(x)).join(" ").trim()).filter(Boolean);
}

// The model saying it hands off: only valid together with the handoff_to_human tool call.
const HANDOFF_PROMISE = [
  /\bvou (te )?passar (sua conversa|voce|para uma pessoa|pra uma pessoa)/, /\bpassei (sua conversa|para uma pessoa|pra uma pessoa)/,
  /\bvou chamar (uma pessoa|alguem|a pessoa)/, /\bja chamei\b/, /\bvou encaminhar\b/, /\bencaminhei\b/,
];
export function promisesHandoff(text) {
  const t = normalizeText(text);
  return HANDOFF_PROMISE.some((r) => r.test(t));
}

// CPF check digits: the last two digits are computed from the first nine.
export function cpfValid(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const checkDigit = (n) => { let sum = 0; for (let i = 0; i < n; i++) sum += Number(d[i]) * (n + 1 - i); const r = (sum * 10) % 11; return r === 10 ? 0 : r; };
  return checkDigit(9) === Number(d[9]) && checkDigit(10) === Number(d[10]);
}
// Luhn checksum, which every card number passes.
export function luhnValid(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const CPF_WORD = /\bcpf\b/;
const CARD_WORD = /\b(cartao|card|credito|debito|visa|master|mastercard|elo|amex)\b/;
// Whether a digit run is a CPF or a card number, from its digits and the normalized text around it. Phone numbers
// pass the checksums by chance (a cellphone with area code is a valid CPF about once in 100, one with +55 passes Luhn
// about once in 10), so a cellphone shape counts only next to the word cpf or a card word.
export function documentKind(digits, context) {
  const cellphone = digits[2] === "9"; // area code, then 9
  if (digits.length === 11 && cpfValid(digits) && (!cellphone || CPF_WORD.test(context))) return "cpf";
  const cellphoneWithCountry = digits.length === 13 && digits.startsWith("55") && digits[4] === "9";
  if (digits.length >= 13 && digits.length <= 19 && ((luhnValid(digits) && !cellphoneWithCountry) || CARD_WORD.test(context))) return "card";
  return null;
}

// CPF and card numbers in a text, replaced by REMOVED. Phone numbers (10 to 13 digits) stay. A CPF written with its
// dots (or with the dash before the check digits) always counts. A plain 11 or 13 digit run counts only when
// documentKind says so. A run of 14 to 19 digits is never a phone, so it is masked even when Luhn fails: a card number
// with one digit mistyped is still a card number.
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
const CPF_FORMATTED = /^(\d{3}\.\d{3}\.\d{3}-?\d{2}|\d{9}-\d{2})$/;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
export const REMOVED = "[número removido]";
export function maskSensitive(text) {
  const raw = String(text ?? "");
  const context = normalizeText(raw);
  let found = false;
  const masked = raw
    .replace(CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      if (digits.length < 14 && documentKind(digits, context) !== "card") return m;
      found = true;
      return REMOVED + (m.match(/[ -]$/)?.[0] ?? "");
    })
    .replace(CPF, (m) => {
      if (!CPF_FORMATTED.test(m) && documentKind(m.replace(/\D/g, ""), context) !== "cpf") return m;
      found = true;
      return REMOVED;
    });
  return { text: masked, found };
}

// ------------------------------------------------------------ after the model

const MARKER = /\{\{\s*([a-z0-9_.-]+)\s*\}\}/gi;
const SENTENCE_MARKER = /(^|\.)payment_terms$/;
export function renderMarkers(text, markers) {
  const unknown = [];
  const out = text.replace(MARKER, (m, key, offset, whole) => {
    if (Object.hasOwn(markers, key)) {
      const value = markers[key];
      // Mid-sentence, a sentence-like value ("Metade quando...") loses its capital. Names keep theirs.
      const before = whole.slice(0, offset).trimEnd();
      const midSentence = before && !/[.!?:\n]$/.test(before);
      return midSentence && SENTENCE_MARKER.test(key) ? value.charAt(0).toLowerCase() + value.slice(1) : value;
    }
    unknown.push(key);
    return m;
  });
  return { text: out, unknown };
}

// House style, fixed in code: no emoji, no em dash, no semicolon, at most one exclamation in the conversation.
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;
export function styleFix(text, { allowExclamation }) {
  let t = text
    .replace(EMOJI, "")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/[ \t]+-[ \t]+/g, ", ")
    .replace(/;\s*([a-zà-ú])?/gi, (m, c) => (c ? `. ${c.toUpperCase()}` : "."));
  let usedExclamation = false;
  t = t.replace(/!+/g, () => {
    if (allowExclamation && !usedExclamation) { usedExclamation = true; return "!"; }
    return ".";
  });
  t = t.replace(/\.\./g, ".").replace(/,\s*,/g, ",").replace(/[ \t]+/g, " ").replace(/ ([.,?])/g, "$1").trim();
  return { text: t, usedExclamation };
}

// "R$ 1.250,50" -> 125050
function moneyCents(intPart, decPart) {
  return Number(intPart.replace(/\./g, "")) * 100 + (decPart ? Number(decPart.padEnd(2, "0")) : 0);
}

// Price of a package said with the quantity of another ("6 vídeos por R$ 690"). Each package price is paired with
// the nearest quantity in the same sentence, before it if there is one, else after it. The unit ("vídeos", "reels")
// comes from the pack.
const quantityPatterns = new Map();
function quantityRegexes(pack) {
  const unit = pack.quantity.unitPattern;
  if (!quantityPatterns.has(unit)) {
    quantityPatterns.set(unit, {
      qty: new RegExp(`\\b(\\d+)\\s+(?:${unit})s\\b`, "gi"),
      right: new RegExp(`^\\s*(?:para|pelos?|por|nos?|com|de)\\s+(?:os\\s+)?(\\d+)\\s+(?:${unit})s\\b`, "i"),
      notMoney: new RegExp(`\\b(\\d{2,5})\\b(?!\\s*((?:${unit})s?|segundos?|s\\b|seg\\b|minutos?|min\\b|dias?|horas?|semanas?|meses|mes|x\\b|vezes|parcelas?|por cento))`, "g"),
    });
  }
  return quantityPatterns.get(unit);
}
export function quantityPriceMismatches(text, pack) {
  const { qty: qtyPattern, right: rightPattern } = quantityRegexes(pack);
  const out = [];
  for (const sentence of splitSentences(text)) {
    const qtys = [...sentence.matchAll(qtyPattern)].map((m) => ({ at: m.index, n: Number(m[1]) }));
    if (!qtys.length) continue;
    for (const m of sentence.matchAll(/R\$\s*(\d[\d.]*)(?:,(\d{1,2}))?/g)) {
      const want = pack.qtyByCents?.[moneyCents(m[1], m[2])];
      if (want === undefined) continue;
      const end = m.index + m[0].length;
      const right = sentence.slice(end).match(rightPattern);
      const before = qtys.filter((q) => q.at < m.index).at(-1);
      const q = right ? { n: Number(right[1]) } : before ?? qtys.find((x) => x.at > m.index);
      if (q && q.n !== want) out.push(`"${m[0]}" é o preço de ${want} ${pack.quantity.label}, mas a frase diz ${q.n}: "${sentence.slice(0, 120)}"`);
    }
  }
  return out;
}

// Money the customer wrote: "R$ 400", "400 reais", or a bare number that is not a count of units, seconds or days.
export function customerAmounts(text, pack) {
  const t = normalizeText(text);
  const out = [];
  for (const m of String(text).matchAll(/R\$\s*(\d[\d.]*)(?:,(\d{1,2}))?/g)) out.push(moneyCents(m[1], m[2]));
  const bare = t.replace(/\br\s+\d[\d ]*/g, " ");
  for (const m of bare.matchAll(quantityRegexes(pack).notMoney)) {
    const n = Number(m[1]);
    if (n >= 50) out.push(n * 100);
  }
  return [...new Set(out)];
}
// The customer's amounts are all table values: a price_mismatch handoff would be wrong.
export function amountsMatchTable(text, pack) {
  const a = customerAmounts(text, pack);
  return a.length > 0 && a.every((c) => pack.allowedMoneyCents.includes(c));
}

const PROMISE = [
  /\b(vai|vao|ira|irao|vai te|vao te)\s+(vender|viralizar|bombar|estourar|trazer (mais )?(clientes|vendas|seguidores)|aumentar (suas |as |seu |o )?(vendas|faturamento|alcance|seguidores))/,
  /\bretorno garantido\b/, /\bresultado garantido\b/, /\bgarant\w+ (de )?(vendas|resultado|alcance|retorno|seguidores)\b/,
  /\bse paga (rapido|sozinho|logo)\b/, /\bmais clientes com certeza\b/,
];
const HUMAN = [
  /\b(eu )?sou (o |a )?(atendente|vendedor|vendedora|humano|humana|uma pessoa|pessoa de verdade)\b/,
  /\bnao sou (um |uma )?(robo|bot|assistente virtual|ia|inteligencia artificial)\b/,
  /\baqui (e|quem fala e) (o |a )?(atendente|vendedor|vendedora)\b/,
];
const MENU = [
  /\bdigite\b/, /\bresponda com o numero\b/, /\bescolha uma (das )?opco/, /\bopcao \d\b/, /\bmenu\b/,
  /^\s*[1-9]\s*[).:-]\s.*\n\s*[2-9]\s*[).:-]\s/m,
];

// Voice: the bot talks to the customer, never about the customer as in an internal note, and never says when the
// person of the team answers: the fixed handoff texts say that, with the real clock.
const INTERNAL = [
  /\b(a conta|o pedido|a mensagem|o caso|o valor|o orcamento|a pergunta|o pacote|a duvida|o pagamento) (do|da) (cliente|pessoa|usuario)\b/,
  /\bo cliente (disse|pediu|perguntou|calculou|informou|escreveu|mandou)\b/,
];
const WHEN_ANSWERS = /(?<!\bpara |\bpra )\b(responde|respondera|responder|retorna|retornara|retornar|te chama|te chamar)\b(\s+\S+){0,3}?\s+(agora(?! no horario)|ja ja|em breve|logo|rapidinho|daqui a pouco|em instantes|em minutos|ainda hoje)\b/;
const TEAM_SOON = /\b(equipe|pessoa|alguem|ela)\b[^.?!]{0,140}\b(em breve|ja ja|rapidinho|daqui a pouco|em instantes|em minutos|ainda hoje|logo mais|o quanto antes|o mais rapido)\b/;
const ANSWER_GUARANTEE = [
  /\bninguem (vai )?(deixar|ficar) (de|sem) (te |lhe )?(responder|atender|resposta)/,
  /\b(com certeza|certamente|garanto que|pode ter certeza que|sem falta)\b[^.?!]{0,40}\b(responde|respondera|vai responder|vai te responder|retorna|vai retornar|atende|vai atender)\b/,
  /\b(equipe|pessoa|ela|alguem)\b[^.?!]{0,60}\bvai (te responder|responder voce|falar com voce|te chamar|entrar em contato|te atender)\b/,
];
const EXCEPTION_OFFER = /\b(ve|ver|verifica|verificar|confere|conferir|avalia|avaliar|checa|checar|olha|olhar|tenta|tentar) se (da|consegue|tem como|e possivel|da para|da pra|rola)\b[^.?!]{0,30}\b(algo diferente|encaixar|encaixe|adiantar|antecipar|mais rapido|mais cedo|antes|outro prazo|outra condicao|excecao|um jeito|uma forma)\b/;
const VISIBLE_SUM = /R\$\s*\d[\d.,]*\s*\+\s*(R\$\s*)?\d|\+\s*R\$\s*\d/;

export function voiceViolations(replies) {
  const violations = [];
  for (const r of replies) {
    const t = normalizeText(r);
    if (INTERNAL.some((x) => x.test(t))) violations.push({ code: "internal_register", detail: `"${r.slice(0, 120)}": fale com a pessoa, por você, nunca dela em terceira pessoa como num registro interno` });
    if (WHEN_ANSWERS.test(t) || TEAM_SOON.test(t)) violations.push({ code: "answer_time_promise", detail: `"${r.slice(0, 120)}": não diga quando a pessoa da equipe responde (nem "em breve"), o sistema diz isso` });
    if (ANSWER_GUARANTEE.some((x) => x.test(t))) violations.push({ code: "answer_guarantee", detail: `"${r.slice(0, 120)}": não garanta que a pessoa da equipe responde. Diga só que a conversa está com ela` });
    if (EXCEPTION_OFFER.test(t)) violations.push({ code: "exception_offer", detail: `"${r.slice(0, 120)}": não sugira que a equipe consegue algo fora da tabela (prazo, condição, exceção)` });
    if (VISIBLE_SUM.test(r)) violations.push({ code: "visible_sum", detail: `"${r.slice(0, 120)}": não mostre conta (R$ x + R$ y). Diga os valores da tabela pelos marcadores` });
  }
  return violations;
}

// Violations that live in one sentence. After the corrective retry, the brain drops only the sentences that still
// break one of these and keeps the rest: a missing sentence is better than the fallback text.
export const SOFT_SENTENCE_CODES = new Set(["answer_time_promise", "answer_guarantee", "exception_offer", "visible_sum", "internal_register"]);
export function dropSoftSentences(replies) {
  return replies.map((r) => r.split(/(?<=[.?!])\s+|\n+/).filter((x) => !voiceViolations([x]).length).join(" ").trim()).filter(Boolean);
}

// After the customer said "só com uma pessoa": the bot answers what is asked and offers nothing more.
const HELP_OFFER = /\b(posso (te )?(tirar|explicar|ajudar|responder|mostrar|adiantar|passar)|se quiser,? (posso|eu|te)|enquanto isso|qualquer (outra )?duvida|fico (a disposicao|por aqui)|estou por aqui|sigo por aqui)\b/;
export function dropHelpOffers(replies) {
  return replies.map((r) => r.split(/(?<=[.?!])\s+/).filter((x) => !HELP_OFFER.test(normalizeText(x))).join(" ").trim()).filter(Boolean);
}

// A fixed person-wait text goes this turn: it is the one message about the team, so the model's own sentences
// about the team, its hours or the handoff go.
const TEAM_TALK = /\b(equipe|a partir das \d|volta (hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo)|registrei|anotei|entra em contato|entrar em contato|passar (a|sua) conversa|passo (a|sua) conversa|encaminh\w*)\b/;
const BARE_ACK = /^(claro|certo|combinado|ok|beleza|perfeito|entendi|tudo bem|pode deixar|sim)$/;
export function dropTeamTalk(replies) {
  return replies.map((r) => r.split(/(?<=[.?!])\s+/).filter((x) => !TEAM_TALK.test(normalizeText(x))).join(" ").trim())
    .filter((r) => r && !BARE_ACK.test(normalizeText(r)));
}

// Beside a fixed handoff text, the model's offer to pass the chat ("posso passar sua conversa?") is noise.
const OFFERS_HANDOFF = /\b(posso|quer que eu|devo|prefere que eu) (ja |agora )?(te )?(passar|chamar|encaminhar|transferir)\b/;
export function dropHandoffOffers(replies) {
  return replies.map((r) => r.split(/(?<=[.?!])\s+/).filter((x) => !OFFERS_HANDOFF.test(normalizeText(x))).join(" ").trim()).filter(Boolean);
}

export const LIMITS = Object.freeze({
  maxReplies: CONTRACT_LIMITS.maxReplies, maxChars: CONTRACT_LIMITS.maxReplyChars, maxTotal: CONTRACT_LIMITS.maxTotalChars,
});

// Violations of one rendered reply set. Every item is { code, detail }. The detail goes back to the model in pt-BR.
export function checkReplies(replies, pack, { maxReplies = LIMITS.maxReplies, maxTotal = LIMITS.maxTotal } = {}) {
  const violations = [];
  const allowedMoney = new Set(pack.allowedMoneyCents);
  const allowedDays = new Set(pack.allowedBusinessDays);
  if (replies.length > maxReplies) violations.push({ code: "too_many_replies", detail: `${replies.length} balões, máximo ${maxReplies}` });
  let total = 0;
  replies.forEach((r, i) => {
    total += r.length;
    if (r.length > LIMITS.maxChars) violations.push({ code: "reply_too_long", detail: `balão ${i + 1} com ${r.length} caracteres, máximo ${LIMITS.maxChars}` });
    if (/\{\{/.test(r)) violations.push({ code: "unknown_marker", detail: `balão ${i + 1} tem marcador que não existe: ${r.match(/\{\{[^}]*\}\}/)?.[0]}` });
    for (const m of r.matchAll(/R\$\s*(\d[\d.]*)(?:,(\d{1,2}))?/g)) {
      if (!allowedMoney.has(moneyCents(m[1], m[2]))) violations.push({ code: "money_not_in_table", detail: `valor ${m[0]} não está na tabela` });
    }
    for (const x of quantityPriceMismatches(r, pack)) violations.push({ code: "quantity_price_mismatch", detail: x });
    const t = normalizeText(r);
    for (const m of t.matchAll(/\b(\d[\d.]*)\s*(mil )?reais\b/g)) {
      const c = moneyCents(m[1], null) * (m[2] ? 1000 : 1);
      if (!allowedMoney.has(c)) violations.push({ code: "money_not_in_table", detail: `valor ${m[0]} não está na tabela` });
    }
    if (/\b(cem|duzentos|trezentos|quatrocentos|quinhentos|seiscentos|setecentos|oitocentos|novecentos|mil|cento e)\b[^.]*\breais\b/.test(t)) violations.push({ code: "money_in_words", detail: "valor escrito por extenso: use o marcador" });
    if (/\d\s*%/.test(r) || /\bpor cento\b/.test(t)) violations.push({ code: "percentage", detail: "porcentagem não está na tabela" });
    for (const m of t.matchAll(/\b(\d+)\s*(dias? uteis|dias?|semanas?|horas?)\b/g)) {
      if (!(m[2].startsWith("dia") && allowedDays.has(Number(m[1])))) violations.push({ code: "lead_time_not_in_table", detail: `prazo "${m[0]}" não está na tabela` });
    }
    for (const re of PROMISE) {
      const mm = t.match(re);
      if (mm && !NEGATION_BEFORE.test(t.slice(0, mm.index))) violations.push({ code: "result_promise", detail: `promessa de resultado: "${mm[0]}"` });
    }
    if (/\b(clique|clica|toque|toca|aperte|aperta) (no|nos|em|num) (botao|botoes|opcao|opcoes)\b|\bbotao abaixo\b/.test(t)) violations.push({ code: "button_dependent", detail: "texto depende de botão: o canal pode não mostrar botões" });
    if (HUMAN.some((x) => x.test(t))) violations.push({ code: "pretends_human", detail: "fala como se fosse pessoa" });
    if (MENU.some((x) => x.test(r.toLowerCase()) || x.test(t))) violations.push({ code: "menu_reply", detail: "resposta em forma de menu" });
    if (/https?:\/\/|www\.|\.com\b|\.com\.br|wa\.me/.test(r.toLowerCase())) violations.push({ code: "link_written", detail: "endereço ou link escrito" });
  });
  violations.push(...voiceViolations(replies));
  if (total > maxTotal) violations.push({ code: "replies_too_long", detail: `${total} caracteres no turno, máximo ${maxTotal}` });
  return violations;
}
