// The agent loop: tool step, corrective retry, honest fallback, deadline, and the rules the model cannot skip.
// Every model output here is scripted (createFakeProvider), so each test pins one behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBrain, parseModelOutput, MAX_STEPS, inferHandoffFromHistory, dropRepeatedSentences } from "../src/brain/index.mjs";
import { buildPack } from "../src/brain/pack.mjs";
import { createFakeProvider, out } from "../src/brain/providers/fake.mjs";
import { validateReplyOutput } from "../src/contracts.mjs";

const pack = buildPack();
const IN_HOURS = () => new Date("2026-12-08T14:00:00Z"); // Tuesday 11h in Brasília
const SATURDAY_NIGHT = () => new Date("2026-12-12T23:30:00Z");

const input = (text, extra = {}) => ({
  conversationId: "web:00000000-0000-4000-8000-000000000001", channel: "web", isNewConversation: false,
  history: [{ role: "customer", text: "oi", at: "2026-12-08T13:59:00Z" }, { role: "bot", text: pack.texts.intro_without_referral, at: "2026-12-08T13:59:01Z" }],
  summary: null, state: { introduced: true }, message: { text, at: "2026-12-08T14:00:00Z", kind: "text", referral: null, buttonId: null }, ...extra,
});

function brainWith(script, opts = {}) {
  const provider = createFakeProvider(script);
  return { brain: createBrain({ provider, pack, clock: IN_HOURS, ...opts }), provider };
}

test("markers are rendered by code from the table, and the output honors the contract", async () => {
  const { brain } = brainWith([out(["O {{offer.reels-3.name}} sai por {{offer.reels-3.price}}, com {{offer.reels-3.quantity}} vídeos."])]);
  const r = await brain.reply(input("quanto custa?"));
  assert.deepEqual(r.replies, ["O Pacote Reels 3 sai por R$ 690, com 3 vídeos."]);
  assert.deepEqual(validateReplyOutput(r), []);
  assert.equal(r.meta.attempts, 1);
});

test("lookup_offer is a tool step: the table goes back to the model, which then answers", async () => {
  const { brain, provider } = brainWith([
    out([], [{ name: "lookup_offer", args: { id: "institucional" } }]),
    out(["O {{offer.institucional.name}} sai por {{offer.institucional.price}}."]),
  ]);
  const r = await brain.reply(input("e o institucional?"));
  assert.deepEqual(r.replies, ["O Vídeo institucional sai por R$ 2.400."]);
  assert.equal(r.meta.lookups, 1);
  const toolResult = provider.calls[1].messages.at(-1).content;
  assert.match(toolResult, /^Resultado de lookup_offer/);
  assert.match(toolResult, /"institucional"/);
});

test("a price not in the table is refused and corrected in one retry; the invented price never reaches the customer", async () => {
  const { brain, provider } = brainWith([out(["Para 4 vídeos fica R$ 920."]), out(["Os pacotes são de {{offer.reels-3.quantity}} e de {{offer.reels-6.quantity}} vídeos."])]);
  const r = await brain.reply(input("e 4 vídeos?"));
  assert.deepEqual(r.replies, ["Os pacotes são de 3 e de 6 vídeos."]);
  assert.deepEqual(r.meta.violations.map((v) => v.code), ["money_not_in_table"]);
  assert.match(provider.calls[1].messages.at(-1).content, /O sistema recusou sua resposta[\s\S]*money_not_in_table/);
});

test("a second refused answer ends in the honest fallback: fixed text and a bot_error handoff, never a guess", async () => {
  const { brain } = brainWith([out(["Fica R$ 920."]), out(["Fica R$ 930."])]);
  const r = await brain.reply(input("e 4 vídeos?"));
  assert.equal(r.meta.fallback, true);
  assert.deepEqual(r.replies, [pack.texts.bot_error]);
  assert.equal(r.actions[0].type, "handoff_to_human");
  assert.equal(r.actions[0].reason, "bot_error");
  assert.ok(r.actions[0].summary.length > 0);
  assert.doesNotMatch(r.replies.join(" "), /920|930/);
});

test("the loop is bounded: a model that only calls tools stops at MAX_STEPS and falls back", async () => {
  const { brain, provider } = brainWith(() => out([], [{ name: "lookup_offer", args: { id: null } }]));
  const r = await brain.reply(input("preço?"));
  assert.equal(provider.calls.length, MAX_STEPS);
  assert.equal(r.meta.fallback, true);
  assert.equal(r.actions[0].reason, "bot_error");
});

test("invalid JSON gets one retry, a provider error goes straight to the fallback", async () => {
  const a = brainWith(["isto não é json", out(["Posso ajudar com os vídeos."])]);
  assert.deepEqual((await a.brain.reply(input("oi de novo"))).replies, ["Posso ajudar com os vídeos."]);
  const b = brainWith([new Error("HTTP 529 overloaded")]);
  const r = await b.brain.reply(input("oi de novo"));
  assert.equal(r.meta.fallback, true);
  assert.equal(r.meta.violations[0].code, "provider_error");
});

test("a model that never answers is cut by the turn deadline and falls back", async () => {
  const provider = { name: "hang", complete: () => new Promise(() => {}) };
  const brain = createBrain({ provider, pack, clock: IN_HOURS, turnDeadlineMs: 4100 });
  const t0 = Date.now();
  const r = await brain.reply(input("oi"));
  assert.ok(Date.now() - t0 < 4000 + 1500);
  assert.equal(r.meta.fallback, true);
});

test("the model cannot choose a code-only handoff reason, and needs a summary", async () => {
  const { brain } = brainWith([
    out([], [{ name: "handoff_to_human", args: { reason: "life_risk", summary: "x" } }]),
    out([], [{ name: "handoff_to_human", args: { reason: "not_in_kb", summary: null } }]),
  ]);
  const r = await brain.reply(input("vocês gravam em outra cidade?"));
  const codes = r.meta.violations.map((v) => v.code);
  assert.ok(codes.includes("bad_handoff_reason") && codes.includes("handoff_without_summary"), codes.join(","));
  assert.equal(r.actions[0].reason, "bot_error");
});

test("saying 'vou passar para a equipe' without calling the tool is refused", async () => {
  const { brain } = brainWith([out(["Vou passar sua conversa para a equipe."]), out(["Posso te ajudar com preços e prazos."])]);
  const r = await brain.reply(input("hmm"));
  assert.equal(r.meta.violations[0].code, "handoff_without_tool");
  assert.equal(r.actions.length, 0);
});

test("handoff texts are fixed and depend on the owner's clock", async () => {
  const h = out(["Combinado."], [{ name: "handoff_to_human", args: { reason: "ready_to_close", summary: "quer o reels-3" } }]);
  const inHours = await brainWith([h]).brain.reply(input("quero fechar"));
  assert.equal(inHours.replies.at(-1), pack.texts.handoff_ready_to_close);
  assert.equal(inHours.actions[0].in_hours, true);
  const night = await createBrain({ provider: createFakeProvider([h]), pack, clock: SATURDAY_NIGHT }).reply(input("quero fechar"));
  assert.match(night.replies.at(-1), /dias úteis, das 9h às 18h/);
  assert.match(night.replies.at(-1), /segunda-feira, 14\/12/);
  assert.equal(night.actions[0].in_hours, false);
});

test("forced rules: a discount ask goes to a person even when the model only said no", async () => {
  const { brain } = brainWith([out(["A tabela é fixa."])]);
  const r = await brain.reply(input("tem desconto pra pagar à vista?"));
  assert.equal(r.actions[0].reason, "concession_request");
  assert.equal(r.replies.at(-1), pack.texts.handoff_concession);
});

test("forced rules: 'é golpe?' always gets the official-number sentence and a scam_concern handoff", async () => {
  const { brain } = brainWith([out(["Pode confiar."])]);
  const r = await brain.reply(input("isso é golpe?"));
  assert.equal(r.replies[0], pack.texts.official_number);
  assert.equal(r.actions[0].reason, "scam_concern");
});

test("forced rules: 'já paguei' goes to a person, the bot never confirms a payment it cannot see", async () => {
  const { brain } = brainWith([out(["Recebemos sim."])]);
  const r = await brain.reply(input("já paguei o pix ontem"));
  assert.ok(r.actions.some((a) => a.type === "handoff_to_human"));
});

test("concession_request without any concession asked is refused as the wrong reason", async () => {
  const { brain } = brainWith([
    out([], [{ name: "handoff_to_human", args: { reason: "concession_request", summary: "x" } }]),
    out(["O {{offer.reels-6.name}} tem {{offer.reels-6.quantity}} vídeos."]),
  ]);
  const r = await brain.reply(input("o de 6 tem quantos vídeos mesmo?"));
  assert.equal(r.meta.violations[0].code, "handoff_reason_mismatch");
  assert.equal(r.actions.length, 0);
});

test("off_topic gets the fixed text, never the model's words", async () => {
  const { brain } = brainWith([out(["Claro! Para o bolo você precisa de 3 ovos..."], [{ name: "off_topic" }])]);
  const r = await brain.reply(input("receita de bolo?"));
  assert.deepEqual(r.replies, [pack.texts.off_topic]);
});

test("register_interest becomes an action; an unknown product is recorded as 'outro'", async () => {
  const { brain } = brainWith([out([], [{ name: "register_interest", args: { product: "drones-de-corrida", note: "quer drone" } }])]);
  const r = await brain.reply(input("vocês vendem drone?"));
  assert.deepEqual(r.actions.map((a) => [a.type, a.product]), [["register_interest", "outro"]]);
  assert.deepEqual(r.replies, [pack.texts.interest_registered]);
});

test("code paths never call the model: life risk, CPF alert, opt-out, bare greeting, unsupported media", async () => {
  const { brain, provider } = brainWith([]);
  const life = await brain.reply(input("quero morrer"));
  assert.equal(life.meta.path, "life_risk");
  assert.match(life.replies[0], /188/);
  assert.equal(life.actions[0].urgent, true);
  const cpf = await brain.reply(input("meu cpf 123.456.789-09"));
  assert.equal(cpf.meta.path, "flag:cpf");
  assert.deepEqual(cpf.quick_replies, [{ id: "qr.flag-dispute", title: "É um erro" }]);
  assert.equal((await brain.reply(input("pare"))).actions[0].type, "opt_out");
  assert.equal((await brain.reply({ ...input("oi"), history: [], state: null, isNewConversation: true })).meta.path, "greeting");
  const audio = await brain.reply(input("", { message: { text: "", at: "2026-12-08T14:00:00Z", kind: "unsupported", media: "audio", referral: null, buttonId: null } }));
  assert.equal(audio.actions[0].reason, "media_unsupported");
  assert.equal(provider.calls.length, 0);
});

test("a valid card number gets the alert; any other long number is masked before the model sees it", async () => {
  const { brain, provider } = brainWith([out(["Certo."])]);
  const card = await brain.reply(input("quero pagar, meu cartão é 4111 1111 1111 1111 ok?"));
  assert.equal(card.meta.path, "flag:card");
  const r = await brain.reply(input("anota aí o código 1234 5678 9012 3456 do pedido"));
  const sent = JSON.stringify(provider.calls);
  assert.equal(provider.calls.length, 1);
  assert.doesNotMatch(sent, /4111|1234 5678 9012 3456/);
  assert.match(r.meta.maskedText ?? "", /removido/);
  assert.equal(r.replies[0], pack.texts.sensitive_data_warning);
});

test("first answer: the fixed intro goes first and the model's greeting is not repeated", async () => {
  const { brain } = brainWith([out(["Oi! O {{offer.reels-3.name}} sai por {{offer.reels-3.price}}."])]);
  const r = await brain.reply({ ...input("quanto custa?"), history: [], state: null, isNewConversation: true });
  assert.equal(r.replies[0], pack.texts.intro_with_referral);
  assert.equal(r.replies[1], "O Pacote Reels 3 sai por R$ 690.");
});

test("prelude gives the intro before the model runs, and reply() does not send it twice", async () => {
  const { brain } = brainWith([out(["O {{offer.reels-3.name}} sai por {{offer.reels-3.price}}."])]);
  const base = { ...input("quanto custa?"), history: [], state: null, isNewConversation: true };
  const pre = await brain.prelude(base);
  assert.deepEqual(pre, [pack.texts.intro_with_referral]);
  assert.deepEqual(await brain.prelude({ ...base, message: { ...base.message, text: "oi" } }), [], "a bare greeting is answered by code anyway");
  const r = await brain.reply({ ...base, history: [{ role: "bot", text: pre[0], at: "2026-12-08T14:00:00Z" }] });
  assert.deepEqual(r.replies, ["O Pacote Reels 3 sai por R$ 690."]);
});

test("history inference: an earlier handoff text marks the chat as handed, an owner line ends it", () => {
  assert.equal(inferHandoffFromHistory([{ role: "bot", text: pack.texts.handoff_concession }], pack), "concession_request");
  assert.equal(inferHandoffFromHistory([{ role: "bot", text: pack.texts.handoff_concession }, { role: "owner", text: "oi" }], pack), "ended");
  assert.equal(inferHandoffFromHistory([{ role: "bot", text: "Oi." }], pack), null);
});

test("dropRepeatedSentences removes model sentences already said by a fixed text", () => {
  const fixed = [pack.texts.handoff_concession];
  assert.deepEqual(dropRepeatedSentences(["Passei sua conversa para ela. A tabela é fixa."], fixed), ["A tabela é fixa."]);
});

test("parseModelOutput tolerates code fences and text around the object", () => {
  assert.deepEqual(parseModelOutput('```json\n{"replies":["a"]}\n```'), { replies: ["a"] });
  assert.deepEqual(parseModelOutput('Aqui está: {"replies":[]} fim'), { replies: [] });
  assert.throws(() => parseModelOutput("nada"));
});
