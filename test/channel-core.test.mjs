// Channel core: session, idempotency, owner takeover, handoff notice, brain errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryKV } from "../src/channel/kv.mjs";
import { createSessionStore, MAX_HISTORY } from "../src/channel/session-store.mjs";
import { handleCustomerMessage, handleOwnerMessage, releaseToBot, takeOver, CHANNEL_TEXTS, normalizeQuickReplies, errorText } from "../src/channel/conversation.mjs";
import { createNotifier, handoffNoticeText } from "../src/channel/notifier.mjs";
import { validateReplyInput } from "../src/contracts.mjs";
import { REMOVED_MESSAGE } from "../src/channel/redact.mjs";
import { DEFAULT_HOURS } from "../src/brain/hours.mjs";

function setup({ reply, now = "2026-12-08T13:00:00.000Z" } = {}) {
  let clockNow = new Date(now);
  const calls = [];
  const events = [];
  const brain = {
    async reply(input) {
      calls.push(input);
      return reply ? reply(input, calls.length) : { replies: ["ok " + calls.length], actions: [], quickReplies: [], summary: "s" + calls.length, state: { n: calls.length } };
    },
  };
  const deps = {
    store: createSessionStore(memoryKV()),
    brain,
    notifier: createNotifier([async (e) => events.push(e)]),
    clock: () => clockNow,
    log: () => {},
  };
  return { deps, calls, events, advance: (ms) => (clockNow = new Date(clockNow.getTime() + ms)) };
}

const msg = (text, extra = {}) => ({ conversationId: "web:00000000-0000-4000-8000-000000000001", channel: "web", text, ...extra });

test("first message creates the session, calls the brain with a contract-valid input and stores state and summary", async () => {
  const { deps, calls } = setup();
  const out = await handleCustomerMessage(deps, msg("Oi! Quero saber dos vídeos para o meu negócio.", { messageId: "msg-1" }));
  assert.equal(out.status, "ok");
  assert.deepEqual(out.replies, ["ok 1"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(validateReplyInput(calls[0]), []);
  assert.equal(calls[0].isNewConversation, true);
  assert.deepEqual(calls[0].history, []);
  const s = await deps.store.get(msg("").conversationId);
  assert.equal(s.summary, "s1");
  assert.deepEqual(s.brainState, { n: 1 });
  assert.deepEqual(s.history.map((m) => m.role), ["customer", "bot"]);

  await handleCustomerMessage(deps, msg("quanto custa", { messageId: "msg-2" }));
  assert.equal(calls[1].isNewConversation, false);
  assert.deepEqual(calls[1].state, { n: 1 });
  assert.equal(calls[1].summary, "s1");
  assert.deepEqual(calls[1].history.map((h) => h.text), ["Oi! Quero saber dos vídeos para o meu negócio.", "ok 1"]);
  assert.deepEqual(validateReplyInput(calls[1]), []);
});

test("the same message id delivered twice reaches the brain once", async () => {
  const { deps, calls } = setup();
  await handleCustomerMessage(deps, msg("oi", { messageId: "dup" }));
  const again = await handleCustomerMessage(deps, msg("oi", { messageId: "dup" }));
  assert.equal(again.status, "duplicate");
  assert.equal(calls.length, 1);
});

test("button click goes to the brain as kind button only when the bot offered that button", async () => {
  const { deps, calls } = setup({ reply: () => ({ replies: ["oi"], actions: [], quickReplies: [{ id: "qr.prices", title: "Ver preços" }], summary: null, state: {} }) });
  await handleCustomerMessage(deps, msg("Ver exemplos", { buttonId: "qr.exemplos" }));
  assert.equal(calls[0].message.kind, "text", "button never offered: free text with the title");
  assert.equal(calls[0].message.buttonId, null);
  await handleCustomerMessage(deps, msg("Ver preços", { buttonId: "qr.prices", kind: "button" }));
  assert.equal(calls[1].message.kind, "button");
  assert.equal(calls[1].message.buttonId, "qr.prices");
  assert.deepEqual(validateReplyInput(calls[1]), []);
  await handleCustomerMessage(deps, msg("Forjado", { buttonId: "qr.desconto-50", kind: "button" }));
  assert.equal(calls[2].message.kind, "text");
  assert.deepEqual(validateReplyInput(calls[2]), []);
});

test("RACE: owner writes while the brain is thinking, the bot answer is dropped and the owner's message stays", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { deps } = setup({ reply: async () => { await gate; return { replies: ["resposta atrasada do bot"], actions: [{ type: "handoff_to_human", reason: "asked_for_person", summary: "x", inHours: true, nextSlot: null }], quickReplies: [{ id: "qr.a", title: "A" }], summary: "novo", state: { late: true } }; } });
  const id = msg("").conversationId;
  const turn = handleCustomerMessage(deps, msg("quanto custa?"));
  await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  await handleOwnerMessage(deps, { conversationId: id, channel: "web", text: "Oi, aqui é da equipe." });
  assert.ok(Date.now() - t0 < 200, "owner does not wait for the brain turn");
  release();
  const out = await turn;
  assert.equal(out.status, "owner_active");
  assert.deepEqual(out.replies, []);
  const s = await deps.store.get(id);
  assert.equal(s.mode, "owner");
  assert.deepEqual(s.history.map((m) => [m.role, m.text]), [["customer", "quanto custa?"], ["owner", "Oi, aqui é da equipe."]]);
  assert.equal(s.handoff, null, "no action of the dropped turn runs");
  assert.notDeepEqual(s.brainState, { late: true });
});

test("RACE: release to the bot during a turn also drops that turn's answer", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { deps } = setup({ reply: async () => { await gate; return { replies: ["x"], actions: [], quickReplies: [], summary: null, state: {} }; } });
  const id = msg("").conversationId;
  await takeOver(deps, id);
  await releaseToBot(deps, id);
  const turn = handleCustomerMessage(deps, msg("oi"));
  await new Promise((r) => setTimeout(r, 10));
  await releaseToBot(deps, id);
  release();
  assert.equal((await turn).status, "owner_active");
});

test("two customer messages in parallel: both kept, brain runs one at a time and sees the first", async () => {
  let active = 0, max = 0;
  const { deps, calls } = setup({ reply: async (input) => { active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 15)); active--; return { replies: ["r:" + input.message.text], actions: [], quickReplies: [], summary: null, state: {} }; } });
  const [a, b] = await Promise.all([handleCustomerMessage(deps, msg("um")), handleCustomerMessage(deps, msg("dois"))]);
  assert.equal(max, 1);
  assert.deepEqual([a.replies, b.replies], [["r:um"], ["r:dois"]]);
  assert.deepEqual(calls[1].history.map((h) => h.text), ["um", "r:um"]);
  const s = await deps.store.get(msg("").conversationId);
  assert.deepEqual(s.history.map((m) => m.text), ["um", "r:um", "dois", "r:dois"]);
});

test("card and CPF never stay in the stored history, the brain still gets the original once", async () => {
  const { deps, calls } = setup({ reply: () => { throw new Error("down"); } });
  await handleCustomerMessage(deps, msg("meu cartão 4111 1111 1111 1111 e cpf 123.456.789-09"));
  assert.match(calls[0].message.text, /4111 1111 1111 1111/);
  const s = await deps.store.get(msg("").conversationId);
  assert.equal(s.history[0].text, "meu cartão [número removido] e cpf [número removido]");
  const masked = setup({ reply: () => ({ replies: ["Não mande número de cartão aqui."], actions: [], quickReplies: [], summary: null, state: {}, meta: { maskedText: "MASCARADO PELO CEREBRO" } }) });
  await handleCustomerMessage(masked.deps, msg("cartao 4111111111111111"));
  assert.equal((await masked.deps.store.get(msg("").conversationId)).history[0].text, "MASCARADO PELO CEREBRO");
});

test("handoff notifies the owner once, keeps the bot answering, and does not spam on a repeated handoff", async () => {
  const handoff = { replies: ["Vou passar sua conversa para uma pessoa da equipe."], actions: [{ type: "handoff_to_human", reason: "asked_for_person", summary: "quer falar com alguém", inHours: true, nextSlot: null }], state: {} };
  const { deps, calls, events } = setup({ reply: () => handoff });
  const a = await handleCustomerMessage(deps, msg("quero falar com alguém"));
  assert.equal(a.actions[0].notified, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "handoff");
  assert.match(events[0].text, /pediu para falar com uma pessoa/);
  assert.match(events[0].text, /quero falar com alguém/);
  const s = await deps.store.get(msg("").conversationId);
  assert.equal(s.mode, "handoff_pending");
  const b = await handleCustomerMessage(deps, msg("cadê a pessoa?"));
  assert.equal(b.status, "ok", "bot keeps answering while the handoff is pending");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].handoff.reason, "asked_for_person");
  assert.equal(events.length, 1, "no second notice for the same pending handoff");
});

test("when the owner writes, the bot goes quiet in that conversation until released", async () => {
  const { deps, calls } = setup();
  const id = msg("").conversationId;
  await handleCustomerMessage(deps, msg("oi"));
  await handleOwnerMessage(deps, { conversationId: id, channel: "web", text: "Oi, aqui é da equipe." });
  const quiet = await handleCustomerMessage(deps, msg("legal, e o prazo?"));
  assert.equal(quiet.status, "owner_active");
  assert.deepEqual(quiet.replies, []);
  assert.equal(calls.length, 1, "brain not called while the owner is active");
  const s = await deps.store.get(id);
  assert.deepEqual(s.history.map((m) => m.role), ["customer", "bot", "owner", "customer"]);

  await releaseToBot(deps, id);
  const back = await handleCustomerMessage(deps, msg("e agora?"));
  assert.equal(back.status, "ok");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].history.map((h) => h.role), ["customer", "bot", "owner", "customer"], "brain sees what the owner said");
});

test("owner hold expires after ownerHoldHours of owner silence", async () => {
  const { deps, calls, advance } = setup();
  deps.ownerHoldHours = 2;
  const id = msg("").conversationId;
  await takeOver(deps, id);
  assert.equal((await handleCustomerMessage(deps, msg("oi"))).status, "owner_active");
  advance(2 * 3600 * 1000 + 1);
  assert.equal((await handleCustomerMessage(deps, msg("alguém?"))).status, "ok");
  assert.equal(calls.length, 1);
});

test("a new urgent reason inside a pending handoff notifies the owner again", async () => {
  let n = 0;
  const reasons = ["concession_request", "asked_for_person", "legal_threat", "legal_threat"];
  const { deps, events } = setup({ reply: () => ({ replies: ["Passei para a pessoa da equipe."], actions: [{ type: "handoff_to_human", reason: reasons[n++], summary: "r", inHours: true, nextSlot: null }], state: {} }) });
  for (const t of ["desconto?", "quero uma pessoa", "vou no procon", "procon!"]) await handleCustomerMessage(deps, msg(t));
  assert.deepEqual(events.map((e) => e.reason), ["concession_request", "legal_threat"]);
  const s = await deps.store.get(msg("").conversationId);
  assert.deepEqual(s.handoff.reasons, ["concession_request", "asked_for_person", "legal_threat"]);
});

test("brain error or timeout: honest fixed text and handoff with reason bot_error", async () => {
  const { deps, events } = setup({ reply: () => { throw new Error("model down"); } });
  const out = await handleCustomerMessage(deps, msg("oi"));
  assert.deepEqual(out.replies, [CHANNEL_TEXTS.brain_error]);
  assert.equal(out.actions[0].reason, "bot_error");
  assert.equal(events.length, 1);
  const again = await handleCustomerMessage(deps, msg("oi?"));
  assert.deepEqual(again.replies, [CHANNEL_TEXTS.brain_error_again]);
  assert.equal(events.length, 1);

  const slow = setup({ reply: () => new Promise(() => {}) });
  slow.deps.brainTimeoutMs = 20;
  const t = await handleCustomerMessage(slow.deps, msg("oi"));
  assert.deepEqual(t.replies, [CHANNEL_TEXTS.brain_error]);
});

test("brain error text says when the person answers out of hours (America/Sao_Paulo)", async () => {
  // 08/12/2026 20:00 in Brasília is a Tuesday evening: next slot is Wednesday 9h.
  const out = setup({ reply: () => { throw new Error("down"); }, now: "2026-12-08T23:00:00.000Z" });
  const r = await handleCustomerMessage(out.deps, msg("oi"));
  assert.equal(r.replies[0], CHANNEL_TEXTS.brain_error + " O atendimento de pessoas é em dias úteis, das 9h às 18h, no horário de Brasília, e ela responde no próximo dia útil, amanhã, quarta-feira, a partir das 9h.");
  const s = await out.deps.store.get(msg("").conversationId);
  assert.equal(s.history.at(-1).text, r.replies[0]);
  // Friday 19h in Brasília: Monday.
  assert.match(errorText(false, new Date("2026-12-11T22:00:00Z")), /na segunda-feira, 14\/12, a partir das 9h\.$/);
  // Inside the hours: no time sentence.
  assert.equal(errorText(true, new Date("2026-12-08T13:00:00Z")), CHANNEL_TEXTS.brain_error_again);
  for (const t of [errorText(false, new Date("2026-12-08T23:00:00Z")), errorText(true, new Date("2026-12-12T15:00:00Z"))]) assert.doesNotMatch(t, /[;—–]/);
});

test("channel texts follow the house style: no semicolon, no em dash", () => {
  for (const t of Object.values(CHANNEL_TEXTS)) {
    assert.doesNotMatch(t, /[;—–]/);
  }
});

test("register_interest is stored once per product and notified", async () => {
  const r = { replies: ["Anotei seu interesse."], actions: [{ type: "register_interest", product: "fotografia", note: "" }], state: {} };
  const { deps, events } = setup({ reply: () => r });
  await handleCustomerMessage(deps, msg("e foto, vocês fazem?"));
  await handleCustomerMessage(deps, msg("foto mesmo"));
  const s = await deps.store.get(msg("").conversationId);
  assert.deepEqual(s.interests.map((i) => i.product), ["fotografia"]);
  assert.equal(events.filter((e) => e.kind === "interest").length, 1);
});

test("opt_out marks the session and a new message clears it", async () => {
  let n = 0;
  const { deps } = setup({ reply: () => (++n === 1 ? { replies: ["Tudo bem, paro por aqui."], actions: [{ type: "opt_out" }], state: {} } : { replies: ["oi de novo"], actions: [], state: {} }) });
  const id = msg("").conversationId;
  await handleCustomerMessage(deps, msg("para de me mandar mensagem"));
  assert.ok((await deps.store.get(id)).optedOutAt);
  await handleCustomerMessage(deps, msg("voltei"));
  assert.equal((await deps.store.get(id)).optedOutAt, null);
});

test("quick replies are normalized: max 10, unique ids, generated id for bare strings", () => {
  const out = normalizeQuickReplies(["Ver preços", { id: "qr.x", title: "X" }, { id: "qr.x", title: "dup" }, "", ...Array.from({ length: 12 }, (_, i) => "B" + i)]);
  assert.equal(out.length, 10);
  assert.equal(out[0].id, "qr.ver-precos");
  assert.equal(out.filter((q) => q.id === "qr.x").length, 1);
});

test("history is capped and 30 parallel messages lose no write", async () => {
  const { deps } = setup();
  const id = msg("").conversationId;
  await Promise.all(Array.from({ length: 30 }, (_, i) => handleCustomerMessage(deps, msg("m" + i))));
  const s = await deps.store.get(id);
  assert.equal(s.history.length, MAX_HISTORY);
  assert.equal(s.seq, 60, "no lost write: 30 customer + 30 bot messages");
  assert.equal(s.history.at(-2).text, "m29");
});

test("handoff text for WhatsApp tells the owner how to give the chat back to the bot", () => {
  const session = { id: "wa:5511900000001", channel: "whatsapp", customer: { name: "Ana" }, history: [{ role: "customer", text: "quero fechar" }] };
  const t = handoffNoticeText({ session, reason: "ready_to_close", summary: "pacote de 3 vídeos" });
  assert.match(t, /Ana \(\+5511900000001\)/);
  assert.match(t, /#bot 5511900000001/);
  assert.doesNotMatch(t, /[;—]/);
});

test("a message with a password or health data is stored as a placeholder, the brain still gets it once", async () => {
  for (const text of ["minha senha é abc123", "tenho diabetes, isso muda algo?"]) {
    const { deps, calls } = setup({ reply: (input) => ({ replies: ["Certo."], actions: [], quickReplies: [], summary: null, state: {}, meta: { maskedText: input.message.text } }) });
    await handleCustomerMessage(deps, msg(text));
    assert.equal(calls[0].message.text, text);
    const s = await deps.store.get(msg("").conversationId);
    assert.equal(s.history[0].text, REMOVED_MESSAGE);
    assert.doesNotMatch(JSON.stringify(s), /abc123|diabetes/);
  }
  const { deps } = setup();
  await handleCustomerMessage(deps, msg("me chama no 11987654321"));
  assert.equal((await deps.store.get(msg("").conversationId)).history[0].text, "me chama no 11987654321", "a phone number is not a document");
});

test("brain error text uses the business hours from deps.hours", async () => {
  const lateHours = { ...DEFAULT_HOURS, start: "08:00", end: "22:00", label: "em dias úteis, das 8h às 22h" };
  // Tuesday 20h in Brasília: out of the default hours, inside these.
  const at = new Date("2026-12-08T23:00:00Z");
  assert.equal(errorText(false, at, lateHours), CHANNEL_TEXTS.brain_error);
  assert.match(errorText(false, new Date("2026-12-09T01:30:00Z"), lateHours), /das 8h às 22h, e ela responde no próximo dia útil, amanhã, quarta-feira, a partir das 8h\.$/);
  const { deps } = setup({ reply: () => { throw new Error("down"); }, now: at.toISOString() });
  deps.hours = lateHours;
  const r = await handleCustomerMessage(deps, msg("oi"));
  assert.equal(r.replies[0], CHANNEL_TEXTS.brain_error);
});
