// Deterministic guardrails, the business pack and the contract. No model involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPack, formatBrl } from "../src/brain/pack.mjs";
import {
  checkReplies, renderMarkers, maskSensitive, isLifeRisk, isOptOut, isScamQuestion, isDiscountAsk, isPersonAsk, isPaidClaim,
  styleFix, quantityPriceMismatches, dropSoftSentences,
} from "../src/brain/guardrails.mjs";
import { flagCheck, isOffensive } from "../src/brain/flags.mjs";
import { isOwnerHours, nextSlot } from "../src/brain/hours.mjs";
import { validateReplyInput, validateReplyOutput, shouldBotAnswer } from "../src/contracts.mjs";
import { systemPrompt } from "../src/brain/prompt.mjs";

const pack = buildPack();
const codes = (replies) => checkReplies(replies, pack).map((v) => v.code);

test("pack: prices, allowed amounts and markers come from the business file", () => {
  assert.equal(formatBrl(69000), "R$ 690");
  assert.equal(formatBrl(129000), "R$ 1.290");
  assert.equal(formatBrl(8050), "R$ 80,50");
  assert.deepEqual(pack.allowedMoneyCents, [8000, 35000, 69000, 129000, 219000, 240000]);
  assert.deepEqual(pack.allowedBusinessDays, [5, 12]);
  assert.equal(pack.markers["offer.reels-6.price"], "R$ 1.290");
  assert.equal(pack.business.name, "Estúdio Lume");
});

test("pack: the system prompt carries the marker table and the KB, and tells the model never to write a price", () => {
  const s = systemPrompt(pack);
  assert.match(s, /\{\{offer\.reels-3\.price\}\} = R\$ 690/);
  assert.match(s, /lookup_offer/);
  assert.doesNotMatch(s, /\{\{business\.city\}\}/, "build-time markers are already rendered");
});

test("renderMarkers resolves known markers and leaves unknown ones for the check to catch", () => {
  assert.equal(renderMarkers("Sai por {{offer.reels-3.price}}.", pack.markers).text, "Sai por R$ 690.");
  const r = renderMarkers("Sai por {{offer.reels-9.price}}.", pack.markers);
  assert.deepEqual(codes([r.text]), ["unknown_marker"]);
});

test("checkReplies: money, lead times, percentages and quantity/price pairs must match the table", () => {
  assert.deepEqual(codes(["O pacote sai por R$ 690."]), []);
  assert.deepEqual(codes(["Fica R$ 920."]), ["money_not_in_table"]);
  assert.deepEqual(codes(["Fica 920 reais."]), ["money_not_in_table"]);
  assert.ok(codes(["Dou 10% de desconto."]).includes("percentage"));
  assert.deepEqual(codes(["Fica pronto em 5 dias úteis."]), []);
  assert.deepEqual(codes(["Fica pronto em 3 dias."]), ["lead_time_not_in_table"]);
  assert.deepEqual(quantityPriceMismatches("São 6 vídeos por R$ 690.", pack).length, 1);
  assert.deepEqual(quantityPriceMismatches("São 3 vídeos por R$ 690.", pack), []);
});

test("checkReplies: voice and format rules", () => {
  assert.ok(codes(["Seu negócio vai vender mais com certeza."]).includes("result_promise"));
  assert.ok(codes(["Aqui é a atendente Carla."]).includes("pretends_human"));
  assert.ok(codes(["Veja em https://estudiolume.example.com"]).includes("link_written"));
  assert.ok(codes(["1) Preços\n2) Prazos"]).includes("menu_reply"));
  assert.ok(codes(["Clique no botão abaixo."]).includes("button_dependent"));
  assert.ok(codes(["a".repeat(351)]).includes("reply_too_long"));
  assert.ok(codes(["a", "b", "c", "d"]).includes("too_many_replies"));
});

test("styleFix removes emoji, semicolons and dashes, and allows one exclamation per conversation", () => {
  const a = styleFix("Ótimo! Vamos nessa; tudo certo — combinado 😀", { allowExclamation: true });
  assert.doesNotMatch(a.text, /[;—😀]/u);
  assert.equal(a.usedExclamation, true);
  assert.doesNotMatch(styleFix("Ótimo! Combinado!", { allowExclamation: false }).text, /!/);
});

test("dropSoftSentences removes only the offending sentence after the retry", () => {
  const out = dropSoftSentences(["Os reels ficam prontos em 5 dias úteis. A equipe te responde em breve."]);
  assert.deepEqual(out, ["Os reels ficam prontos em 5 dias úteis."]);
});

test("detectors run on normalized pt-BR text (accents, case)", () => {
  assert.ok(isLifeRisk("Não aguento mais viver"));
  assert.ok(!isLifeRisk("esse preço me mata de rir"));
  assert.ok(isOptOut("PARE"));
  assert.ok(!isOptOut("pare de brincadeira, quanto custa?"));
  assert.ok(isScamQuestion("isso é golpe?"));
  assert.ok(isDiscountAsk("tem desconto?"));
  assert.ok(isPersonAsk("quero falar com um atendente"));
  assert.ok(isPaidClaim("já paguei"));
});

test("sensitive data: CPF and card are masked, a valid card or CPF raises the alert, a cellphone does not", () => {
  const m = maskSensitive("meu cpf 123.456.789-09 e cartão 4111 1111 1111 1111");
  assert.equal(m.found, true);
  assert.doesNotMatch(m.text, /123\.456|4111/);
  assert.deepEqual(flagCheck("cpf 123.456.789-09"), { kind: "sensitive", what: "cpf" });
  assert.deepEqual(flagCheck("4111 1111 1111 1111"), { kind: "sensitive", what: "card" });
  assert.equal(flagCheck("meu whats é 5511900000004"), null);
  assert.equal(flagCheck("minha senha é abc123")?.what, "password");
});

test("offensive: aimed at the bot or a person counts, a joke or a negation does not", () => {
  assert.ok(isOffensive("esse bot é um lixo"));
  assert.ok(isOffensive("vai tomar no cu"));
  assert.ok(!isOffensive("kkk que bot burro"));
  assert.ok(!isOffensive("não acho você idiota"));
  assert.ok(!isOffensive("um vídeo com macaco no zoológico"));
});

test("owner hours in America/Sao_Paulo, whatever the server clock", () => {
  assert.equal(isOwnerHours(new Date("2026-12-08T14:00:00Z")), true); // Tue 11h
  assert.equal(isOwnerHours(new Date("2026-12-08T22:00:00Z")), false); // Tue 19h
  assert.equal(isOwnerHours(new Date("2026-12-12T14:00:00Z")), false); // Saturday
  assert.equal(nextSlot(new Date("2026-12-12T14:00:00Z")).text, "na segunda-feira, 14/12, a partir das 9h");
});

test("contract: valid input and output pass; broken ones are listed field by field", () => {
  const input = { conversationId: "web:abc", channel: "web", isNewConversation: true, history: [], summary: null, state: null, message: { text: "oi", at: "2026-12-08T14:00:00Z", kind: "text", referral: null, buttonId: null } };
  assert.deepEqual(validateReplyInput(input), []);
  assert.ok(validateReplyInput({ ...input, channel: "sms" }).length);
  const output = { replies: ["oi"], actions: [{ type: "handoff_to_human", reason: "asked_for_person", summary: "quer pessoa", in_hours: true, next_slot: null }], quick_replies: [], summary: null, state: {} };
  assert.deepEqual(validateReplyOutput(output), []);
  assert.ok(validateReplyOutput({ ...output, actions: [{ type: "handoff_to_human", reason: "because", summary: "x", in_hours: true, next_slot: null }] }).length);
  assert.ok(validateReplyOutput({ ...output, replies: ["a", "b", "c", "d"] }).length);
});

test("shouldBotAnswer: an owner line silences the bot until a release, and only later owner lines count", () => {
  assert.equal(shouldBotAnswer({ history: [{ role: "customer", text: "oi" }] }), true);
  assert.equal(shouldBotAnswer({ history: [{ role: "owner", text: "oi", at: "2026-12-08T10:00:00Z" }] }), false);
  assert.equal(shouldBotAnswer({ history: [{ role: "owner", text: "oi", at: "2026-12-08T10:00:00Z" }], releasedAt: "2026-12-08T11:00:00Z" }), true);
  assert.equal(shouldBotAnswer({ ownerWrote: true }), false);
});
