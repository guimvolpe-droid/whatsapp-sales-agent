// WhatsApp Cloud API adapter behind WHATSAPP_ENABLED: format, signature, allowlist, echo takeover, owner commands, sender.
// No network: the sender runs in dry-run and records its requests in `outbox`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize } from "../src/channel/whatsapp/normalize.mjs";
import { verifyMeta, hmacHex, safeEqual } from "../src/channel/whatsapp/signature.mjs";
import { createSender, splitText, interactive, LIMITS } from "../src/channel/whatsapp/sender.mjs";
import { createWhatsAppWebhook } from "../src/channel/whatsapp/webhook.mjs";
import { memoryKV } from "../src/channel/kv.mjs";
import { createSessionStore } from "../src/channel/session-store.mjs";
import { createNotifier } from "../src/channel/notifier.mjs";
import { validateReplyInput } from "../src/contracts.mjs";

const CUSTOMER = "5511900000001"; // fictional numbers
const OWNER = "5511900000002";
const SECRET = "app-secret";

const metaText = (text, id = "wamid.A1", from = CUSTOMER) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511900000009", phone_number_id: "PNID" },
    contacts: [{ profile: { name: "Ana" }, wa_id: from }],
    messages: [{ from, id, timestamp: "1796680000", type: "text", text: { body: text } }],
  } }] }],
});
const metaButton = (id, title) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { contacts: [{ wa_id: CUSTOMER, profile: { name: "Ana" } }],
    messages: [{ from: CUSTOMER, id: "wamid.B1", timestamp: "1796680001", type: "interactive", interactive: { type: "button_reply", button_reply: { id, title } } }] } }] }],
});
const metaEcho = (text, to = CUSTOMER, id = "wamid.E1") => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "smb_message_echoes", value: { message_echoes: [{ from: "5511900000009", to, id, timestamp: "1796680100", type: "text", text: { body: text } }] } }] }],
});

test("Meta format: text, button reply, audio, reaction, status and echo", () => {
  const [t] = normalize(metaText("oi, quanto custa?"));
  assert.deepEqual([t.type, t.from, t.name, t.kind, t.text, t.messageId], ["inbound", CUSTOMER, "Ana", "text", "oi, quanto custa?", "wamid.A1"]);
  const [b] = normalize(metaButton("qr.precos", "Ver preços"));
  assert.deepEqual([b.kind, b.text, b.buttonId], ["button", "Ver preços", "qr.precos"]);
  const audio = normalize({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{ from: CUSTOMER, id: "a", type: "audio", audio: { id: "media1" } }] } }] }] });
  assert.deepEqual([audio[0].kind, audio[0].media, audio[0].text], ["unsupported", "audio", ""]);
  const reaction = normalize({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{ from: CUSTOMER, id: "r", type: "reaction", reaction: { emoji: "x" } }] } }] }] });
  assert.equal(reaction[0].type, "ignored");
  const status = normalize({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "s", status: "read", recipient_id: CUSTOMER }] } }] }] });
  assert.equal(status[0].type, "status");
  const [e] = normalize(metaEcho("Oi, aqui é da equipe."));
  assert.deepEqual([e.type, e.to, e.text], ["owner_echo", CUSTOMER, "Oi, aqui é da equipe."]);
});

test("signature: HMAC-SHA256 of the raw body, constant-time compare", async () => {
  const raw = JSON.stringify(metaText("oi"));
  const good = "sha256=" + (await hmacHex(SECRET, raw));
  assert.equal(await verifyMeta(raw, good, SECRET), true);
  assert.equal(await verifyMeta(raw + " ", good, SECRET), false);
  assert.equal(await verifyMeta(raw, null, SECRET), false);
  assert.equal(await verifyMeta(raw, good, ""), false);
  assert.equal(await verifyMeta(raw, "sha256=" + (await hmacHex("other", raw)), SECRET), false, "other secret");
  assert.equal(await verifyMeta(raw, good.replace("sha256=", "sha1="), SECRET), false, "wrong scheme");
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(normalize({ foo: 1 })[0].type, "ignored", "unknown body shape is ignored");
});

test("sender: up to 3 quick replies become buttons, 4 to 10 become a list, titles cut, long text split", () => {
  const b = interactive(CUSTOMER, "Quer ver?", [{ id: "a", title: "Ver preços" }, { id: "b", title: "Um título bem comprido demais" }]);
  assert.equal(b.interactive.type, "button");
  assert.ok(b.interactive.action.buttons.every((x) => x.reply.title.length <= LIMITS.buttonTitle));
  const l = interactive(CUSTOMER, "Escolha", Array.from({ length: 5 }, (_, i) => ({ id: "q" + i, title: "Opção " + i })));
  assert.equal(l.interactive.type, "list");
  assert.equal(l.interactive.action.sections[0].rows.length, 5);
  const parts = splitText("palavra ".repeat(1200), 4096);
  assert.ok(parts.length === 3 && parts.every((p) => p.length <= 4096));
  assert.ok(parts.every((p) => !p.startsWith("alavra")), "never cuts inside a word");
});

test("sender builds Cloud API requests in dry-run without network, and never records the token", async () => {
  const meta = createSender({ env: { WA_PHONE_NUMBER_ID: "PNID", WA_ACCESS_TOKEN: "test-access-token" }, fetchImpl: () => { throw new Error("no network in dry-run"); } });
  await meta.sendReplies(CUSTOMER, ["Oi.", "Quer ver os preços?"], [{ id: "qr.precos", title: "Ver preços" }]);
  assert.equal(meta.outbox.length, 2);
  assert.match(meta.outbox[0].url, /graph\.facebook\.com\/v\d+\.\d+\/PNID\/messages$/);
  assert.equal(meta.outbox[0].payload.messaging_product, "whatsapp");
  assert.equal(meta.outbox[0].payload.type, "text");
  assert.equal(meta.outbox[1].payload.type, "interactive");
  assert.doesNotMatch(JSON.stringify(meta.outbox), /test-access-token/);
});

function makeWebhook(extraVars = {}, reply) {
  const calls = [];
  const notices = [];
  const vars = Object.assign({ WHATSAPP_ENABLED: "1", WA_APP_SECRET: SECRET, WA_VERIFY_TOKEN: "vt", WA_ALLOWLIST: CUSTOMER, OWNER_PHONE: OWNER }, extraVars);
  const sender = createSender({ env: { WA_PHONE_NUMBER_ID: "PNID", WA_ACCESS_TOKEN: "test-access-token" } });
  let last;
  const deps = {
    env: vars, sender, log: () => {},
    // Fixed clock next to the fixture timestamps (1796680000 = 07/12/2026 21:46 UTC), so the 24 h owner hold
    // does not expire with the wall clock and turn this file into a time bomb.
    clock: () => new Date("2026-12-07T22:00:00Z"),
    store: createSessionStore(memoryKV()),
    notifier: createNotifier([async (e) => notices.push(e)]),
    brain: { async reply(input) { calls.push(input); return reply ? reply(input) : { replies: ["Oi, eu sou o assistente virtual do Estúdio Lume."], actions: [], quick_replies: [{ id: "qr.precos", title: "Ver preços" }], summary: null, state: {} }; } },
    onProcessed: (p) => (last = p),
  };
  const handle = createWhatsAppWebhook(deps);
  const send = async (body, { sign = true } = {}) => {
    const raw = JSON.stringify(body);
    const headers = { "content-type": "application/json" };
    if (sign) headers["x-hub-signature-256"] = "sha256=" + (await hmacHex(SECRET, raw));
    const res = await handle(new Request("https://x.test/webhook/whatsapp", { method: "POST", headers, body: raw }));
    const results = res.status === 200 && last ? await last : null;
    last = null;
    return { res, results };
  };
  return { handle, send, calls, notices, sender, deps };
}

const customerSends = (sender) => sender.outbox.filter((o) => o.payload.to === CUSTOMER && o.payload.type);

test("webhook: flag off 404, Meta verify GET, bad signature 401", async () => {
  const off = createWhatsAppWebhook({ env: {} });
  assert.equal((await off(new Request("https://x.test/webhook/whatsapp", { method: "POST", body: "{}" }))).status, 404);
  const { handle, send } = makeWebhook();
  const ok = await handle(new Request("https://x.test/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=123"));
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "123");
  assert.equal((await handle(new Request("https://x.test/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=1"))).status, 403);
  assert.equal((await send(metaText("oi"), { sign: false })).res.status, 401);
});

test("webhook: allowed customer gets the brain reply with buttons, retry of the same wamid is ignored", async () => {
  const { send, calls, sender } = makeWebhook();
  const first = await send(metaText("oi", "wamid.X"));
  assert.equal(first.res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, "wa:" + CUSTOMER);
  assert.equal(calls[0].channel, "whatsapp");
  assert.deepEqual(validateReplyInput(calls[0]), []);
  const sent = customerSends(sender);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.type, "interactive", "single bubble with buttons goes as one interactive message");
  assert.equal(sender.outbox[0].payload.status, "read", "typing indicator first");
  await send(metaText("oi", "wamid.X"));
  assert.equal(calls.length, 1, "retry not processed twice");
});

test("webhook: number outside the allowlist is not answered (nothing goes live by accident)", async () => {
  const { send, calls, sender } = makeWebhook();
  const r = await send(metaText("oi", "wamid.Z", "5511900000003"));
  assert.equal(r.results[0].skipped, "not_allowed");
  assert.equal(calls.length, 0);
  assert.equal(sender.outbox.length, 0);
});

test("webhook: owner echo from the Business app pauses the bot in that conversation", async () => {
  const { send, calls, sender, deps } = makeWebhook();
  await send(metaText("oi", "wamid.1"));
  await send(metaEcho("Oi Ana, aqui é da equipe do estúdio."));
  const out = await send(metaText("e o prazo?", "wamid.2"));
  assert.equal(out.results[0].status, "owner_active");
  assert.equal(calls.length, 1);
  const s = await deps.store.get("wa:" + CUSTOMER);
  assert.equal(s.mode, "owner");
  assert.deepEqual(s.history.map((m) => m.role), ["customer", "bot", "owner", "customer"]);
  assert.equal(customerSends(sender).length, 1, "no bot message after the owner wrote");
});

test("webhook: owner commands #pendentes and #bot from OWNER_PHONE, retry of a command runs once", async () => {
  const handoff = () => ({ replies: ["Vou passar sua conversa para uma pessoa da equipe."], actions: [{ type: "handoff_to_human", reason: "ready_to_close", summary: "quer 2 vídeos", in_hours: true, next_slot: null }], quick_replies: [], summary: null, state: {} });
  const { send, sender, deps, notices } = makeWebhook({}, handoff);
  await send(metaText("quero fechar", "wamid.c1"));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /quer fechar o pedido/);
  await send(metaText("#pendentes", "wamid.o1", OWNER));
  assert.match(sender.outbox.at(-1).payload.text.body, new RegExp(CUSTOMER));
  await send(metaEcho("Oi, vou te mandar o pagamento."));
  await send(metaText("#bot " + CUSTOMER, "wamid.o2", OWNER));
  assert.match(sender.outbox.at(-1).payload.text.body, /devolvida ao bot/);
  assert.equal((await deps.store.get("wa:" + CUSTOMER)).mode, "bot");
  const again = await send(metaText("#bot " + CUSTOMER, "wamid.o2", OWNER));
  assert.equal(again.results[0].status, "duplicate");
});
