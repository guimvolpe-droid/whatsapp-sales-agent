// Sensitive data and offensive messages. An offensive message, or one with sensitive data (CPF, card, password,
// health data), gets a fixed alert with one quick reply, "É um erro". Nothing goes to the owner until the customer
// taps it. The tap is a handoff with reason flag_disputed. Code, not the model, like the life-risk check, which runs
// before this and wins.
//
// Biased to catch real data and direct insults, with guards for negation ("não tenho diabetes"), jokes on mild
// words ("seu bobo kkk") and business talk about health ("vídeo para minha clínica").

const norm = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

// ------------------------------------------------------------ sensitive data

function cpfValid(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const CPF_FORMATTED = /\b\d{3}\.\d{3}\.\d{3}-?\d{2}\b|\b\d{9}-\d{2}\b/;
const DIGIT_RUNS = /\d[\d .-]{9,24}\d/g;
const CPF_WORD = /\bcpf\b/;
const CARD_WORD = /\b(cartao|card|credito|debito|visa|master|mastercard|elo|amex)\b/;
const CVV = /\b(cvv|cvc|codigo de seguranca do cartao)\s*(e|eh)?\s*\d{3,4}\b/;
// "minha senha é 1234", "senha: abc123", "o código de verificação é 482913", "meu pin 4321".
const PASSWORD = /\b(senha|password|pin|codigo de (verificacao|seguranca|acesso)|codigo que chegou|token)\s*((d[oae]s?|de meu|da minha|do meu) \S+ (e|eh|era)|e|eh|era|:|=)?\s*(?<val>[a-z]*\d[a-z0-9]*|[a-z0-9]{4,}(?= \d|$))/;
const PASSWORD_RAW = /\b(senha|password|pin)\s*[:=]\s*\S+/i;
const NO_VALUE = /^(forte|fraca|nova|antiga|errada|certa|correta|do|da|de|para|pra|que|qual|aqui|ai|segura)$/;

// Health data of the customer or a family member. Business talk ("faço vídeo para clínica de diabetes") is not here.
const CONDITION = "(cancer|hiv|aids|soropositiv\\w*|diabetes|diabetic\\w*|depressao|depressiv\\w*|(transtorno|crise|crises) de ansiedade|transtorno \\w+|bipolar|esquizofreni\\w*|autis\\w*|tdah|epilepsia|hepatite|tuberculose|sifilis|hanseniase|avc|infarto|alzheimer|parkinson|esclerose \\w+|leucemia|tumor|hipertens\\w*|cardiopat\\w*|asma|covid|dengue|gravid\\w*|gestante|aborto|cirurgia|quimio\\w*|radioterapia|hemodialise|dialise|doenca \\w+|uma doenca|deficiencia \\w+|cid \\w+)";
const WHO = "(eu |)(tenho|tive|to com|estou com|fui diagnosticad[oa] com|descobri que tenho|faco tratamento (de|para|pra)|trato|sou|estou|to)";
const FAMILY = "(meu|minha) (filh[oa]|mae|pai|espos[oa]|marido|mulher|irm[aã]o?|irma|av[oó]|namorad[oa]) (tem|teve|esta com|ta com|e|eh|faz tratamento (de|para|pra))";
const HEALTH = [
  new RegExp(`\\b${WHO} ${CONDITION}\\b`),
  new RegExp(`\\b${FAMILY} ${CONDITION}\\b`),
  /\b(meu|minha) (diagnostico|exame|laudo|prontuario|receita medica|cid)\b.{0,40}\b(deu|e|eh|mostra|saiu|positivo|negativo|de)\b/,
  /\b(tomo|to tomando|estou tomando) (remedio|medicamento|antidepressivo|insulina|rivotril|clonazepam|fluoxetina|sertralina|ritalina|antirretrovira\w*)\b/,
  /\bexame (de )?(hiv|gravidez|covid|cancer)\b.{0,20}\b(deu|positivo|negativo)\b/,
];

const NEGATION = /\b(nao|nunca|nem|jamais|sem)\b(\s+\S+){0,3}\s*$/;
// True when a negation sits right before the match ("não tenho diabetes", "nunca tive câncer").
function negated(t, index) {
  return NEGATION.test(t.slice(Math.max(0, index - 30), index));
}

export function sensitiveKind(raw) {
  const text = String(raw ?? "");
  const t = norm(text);
  if (CPF_FORMATTED.test(text)) return "cpf";
  for (const m of text.match(DIGIT_RUNS) ?? []) {
    const d = m.replace(/\D/g, "");
    const phone = d.length === 13 && d.startsWith("55") && d[4] === "9"; // +55, DDD, cellphone
    if (d.length >= 13 && d.length <= 19 && ((luhn(d) && !phone) || CARD_WORD.test(t))) return "card";
    if (d.length === 11 && cpfValid(d) && (CPF_WORD.test(t) || d[2] !== "9")) return "cpf"; // DDD + 9 = cellphone
  }
  if (CVV.test(t)) return "card";
  const pw = t.match(PASSWORD);
  if ((pw && !NO_VALUE.test(pw.groups.val) && !negated(t, pw.index)) || PASSWORD_RAW.test(text)) return "password";
  for (const r of HEALTH) {
    const m = t.match(r);
    if (m && !negated(t, m.index)) return "health";
  }
  return null;
}

// ------------------------------------------------------------ offensive

// Always offensive, whoever the target: profanity aimed at someone, slurs, threats.
const STRONG = [
  /\bvai (se |te )?(fuder|foder|fode|lascar|catar coquinho)\b/, /\bvai tomar no (cu|c)\b/, /\bvtnc\b/, /\btnc\b/, /\bvsf\b/,
  /\bfilh[oa] da puta\b/, /\bfdp\b/, /\b(arrombad[oa]|cuzao|cuzona|desgracad[oa]|vagabund[oa]|piranha)\b/,
  /\bpau no (seu )?cu\b/,
  /\bvou te (matar|pegar|quebrar|bater|socar|arrebentar)\b/, /\bvou (matar|pegar|quebrar) (voce|vc|voces|vcs)\b/, /\b(voce|vc|voces|vcs) (vai|vao) morrer\b/,
  /\bvai (a|pra|para a) merda\b/, /\b(seu|sua|voces sao|vcs sao) (uns |umas |um |uma )?(merda|merdas|bosta|lixo|lixos)\b/,
];
// Slurs aimed at someone: offensive even as a "joke". A bare word ("vídeo com macaco") is not.
const SLUR = "(macac[oa]|viad[oa]|veado|bicha|sapatao|traveco|retardad[oa]|mongoloide|crioul[oa])";
STRONG.push(new RegExp(`\\b(seu|sua|seus|suas|voce e|vc e|voces sao|vcs sao|bando de|esse|essa) (um |uma )?${SLUR}\\b`));
// Mild words only count when aimed at the bot or the company, and not as a joke.
const MILD = "(idiota|imbecil|burr[oa]|otari[oa]|estupid[oa]|incompetente|inutil|ridicul[oa]|palhac[oa]|trouxa|lerd[oa]|bob[oa]|best[ao]|ignorante|nojent[oa]|ladr[aoõ]\\w*|golpista|picaret\\w*|safad[oa]|canalha|mentiros[oa]|lixo|babaca|escrot[oa]|corn[oa])";
const AIMED = [
  new RegExp(`\\b(seu|sua|seus|suas) ${MILD}\\b`),
  new RegExp(`\\b(voce|vc|voces|vcs|ce|tu|esse bot|esse robo|essa ia|esse atendente|essa empresa|esse estudio|o estudio) (e|eh|sao|e um|e uma|sao uns|sao umas|eh um|eh uma|e muito|sao muito|parece|parece um|parece uma)? ?${MILD}\\b`),
  new RegExp(`\\b(bot|robo|ia|atendente|assistente|sistema|empresa) ${MILD}\\b`),
  new RegExp(`\\b${MILD} (de )?(bot|robo|ia|atendente|assistente)\\b`),
  new RegExp(`\\bbando de ${MILD}\\b`),
];
const JOKE = /\b(k{3,}|kk+|haha\w*|hehe\w*|rs+|brincadeira|brincando|zoeira|zoando|to zoando|zuera|zuando)\b/;

export function isOffensive(raw) {
  const t = norm(raw);
  if (!t) return false;
  for (const r of STRONG) {
    const m = t.match(r);
    if (m && !negated(t, m.index)) return true;
  }
  if (JOKE.test(t)) return false;
  for (const r of AIMED) {
    const m = t.match(r);
    if (m && !negated(t, m.index)) return true;
  }
  return false;
}

// One call for the brain: null, or { kind: "offensive" | "sensitive", what }.
export function flagCheck(raw) {
  const what = sensitiveKind(raw);
  if (what) return { kind: "sensitive", what };
  if (isOffensive(raw)) return { kind: "offensive", what: "offensive" };
  return null;
}

// The customer typed the button title instead of tapping it.
const DISPUTE_TYPED = new Set(["e um erro", "eh um erro", "foi um erro", "isso e um erro", "e erro", "um erro", "foi engano", "e engano"]);
export function isTypedDispute(raw) {
  return DISPUTE_TYPED.has(norm(raw));
}

// Mask what the owner should not read in the dispute summary (password value, CVV). CPF and card are
// masked by maskSensitive before this.
export function maskSecrets(text) {
  return String(text ?? "")
    .replace(/\b(senha|password|pin|c[oó]digo de (?:verifica[cç][aã]o|seguran[cç]a|acesso)|token|cvv|cvc)(\s*(?:[ée]|eh|era|:|=)?\s*)([^\s,.;!?]+)/gi,
      (m, word, sep, value) => (/\d/.test(value) || /[:=]/.test(sep) ? `${word}${sep}[removido]` : m));
}
