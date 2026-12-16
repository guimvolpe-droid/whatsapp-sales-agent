// Local server: chat page, /owner panel, /api/chat and owner endpoints. Real HTTP on 127.0.0.1, port 0.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/channel/server.mjs";

const dir = mkdtempSync(join(tmpdir(), "chatbot-channel-web-"));
const brain = {
  async reply({ message }) {
    if (/pessoa/.test(message.text)) {
      return { replies: ["Vou passar sua conversa para uma pessoa da equipe."], actions: [{ type: "handoff_to_human", reason: "asked_for_person", summary: "pediu pessoa", inHours: true, nextSlot: null }], quickReplies: [], summary: "pediu pessoa", state: {} };
    }
    return { replies: ["Oi, eu sou o assistente virtual do Estúdio Lume.", "Eco: " + message.text + (message.buttonId ? " [" + message.buttonId + "]" : "")], actions: [], quickReplies: [{ id: "qr.prices", title: "Ver preços" }], summary: null, state: {} };
  },
};
const { server, port } = await startServer({ PORT: "0", CHATBOT_DATA_DIR: dir, OWNER_TOKEN: "tk" }, { brain, quiet: true });
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
const base = `http://127.0.0.1:${port}`;
const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const owner = { "x-owner-token": "tk" };

test("serves the chat page and the owner panel", async () => {
  for (const p of ["/", "/owner"]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /Estúdio Lume|Painel do dono/);
  }
  const chat = readFileSync(new URL("../src/channel/web/chat.html", import.meta.url), "utf8");
  assert.match(chat, /Oi! Quero saber dos vídeos para o meu negócio\./, "the input starts with a sample opener");
  const panel = readFileSync(new URL("../src/channel/web/owner.html", import.meta.url), "utf8");
  assert.match(panel, /Ativar som/, "panel offers sound for new handoffs (browsers need a click first)");
  assert.match(panel, /conv\.new/, "panel highlights new handoffs");
  assert.equal((await fetch(base + "/nada")).status, 404);
});

test("chat round trip: new conversation, replies, quick replies, button click, polling", async () => {
  const r = await post("/api/chat", { text: "Oi! Quero saber dos vídeos para o meu negócio." });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.match(d.conversationId, /^web:[0-9a-f-]{36}$/);
  assert.deepEqual(d.messages.map((m) => m.role), ["bot", "bot"]);
  assert.equal(d.messages[0].text, "Oi, eu sou o assistente virtual do Estúdio Lume.");
  assert.deepEqual(d.quickReplies, [{ id: "qr.prices", title: "Ver preços" }]);
  assert.equal(d.mode, "bot");

  const b = await (await post("/api/chat", { conversationId: d.conversationId, text: "Ver preços", buttonId: "qr.prices" })).json();
  assert.equal(b.messages.at(-1).text, "Eco: Ver preços [qr.prices]");

  const g = await (await fetch(`${base}/api/chat?conversationId=${d.conversationId}&after=0`)).json();
  assert.deepEqual(g.messages.map((m) => m.role), ["customer", "bot", "bot", "customer", "bot", "bot"]);
  const g2 = await (await fetch(`${base}/api/chat?conversationId=${d.conversationId}&after=${g.seq}`)).json();
  assert.deepEqual(g2.messages, []);
});

test("retry with the same clientMessageId is processed once, and a page-made conversation id is accepted", async () => {
  const conversationId = "web:" + crypto.randomUUID();
  const body = { conversationId, text: "oi", clientMessageId: "cm-1" };
  const a = await (await post("/api/chat", body)).json();
  const b = await (await post("/api/chat", body)).json();
  assert.equal(a.status, "ok");
  assert.equal(b.status, "duplicate");
  const g = await (await fetch(`${base}/api/chat?conversationId=${conversationId}&after=0`)).json();
  assert.equal(g.messages.filter((m) => m.role === "customer").length, 1);
});

test("input checks: empty text 400, long text 413, forged conversation id 400", async () => {
  assert.equal((await post("/api/chat", { text: "  " })).status, 400);
  assert.equal((await post("/api/chat", { text: "a".repeat(2001) })).status, 413);
  assert.equal((await post("/api/chat", { conversationId: "wa:5511900000001", text: "oi" })).status, 400);
  assert.equal((await fetch(`${base}/api/chat?conversationId=../../etc`)).status, 400);
});

test("owner flow: handoff shows in /owner, owner replies, bot goes quiet, customer sees the team, release brings the bot back", async () => {
  const d = await (await post("/api/chat", { text: "quero falar com uma pessoa" })).json();
  const id = d.conversationId;
  assert.equal(d.mode, "handoff_pending");

  assert.equal((await fetch(base + "/api/owner/conversations")).status, 401, "owner API needs the token");
  const list = await (await fetch(base + "/api/owner/conversations", { headers: owner })).json();
  const c = list.conversations.find((x) => x.id === id);
  assert.equal(c.mode, "handoff_pending");
  assert.equal(c.handoff.reason, "asked_for_person");
  assert.equal(c.handoff.notified, true);

  const rep = await post("/api/owner/reply", { conversationId: id, text: "Oi, aqui é da equipe do estúdio." }, owner);
  assert.equal((await rep.json()).mode, "owner");

  const quiet = await (await post("/api/chat", { conversationId: id, text: "oi, tudo bem?" })).json();
  assert.equal(quiet.status, "owner_active");
  assert.deepEqual(quiet.messages, []);

  const view = await (await fetch(`${base}/api/chat?conversationId=${id}&after=0`)).json();
  assert.ok(view.messages.some((m) => m.role === "owner" && m.text === "Oi, aqui é da equipe do estúdio."));
  assert.ok(!("summary" in view) && !("handoff" in view), "customer view carries no summary nor handoff reason");

  await post("/api/owner/release", { conversationId: id }, owner);
  const back = await (await post("/api/chat", { conversationId: id, text: "e o preço?" })).json();
  assert.equal(back.status, "ok");
  assert.equal(back.mode, "bot");
});

test("fake provider is announced as test mode on both pages, so nobody demos it as the real model", async () => {
  const dir2 = mkdtempSync(join(tmpdir(), "chatbot-channel-web-fake-"));
  const fake = await startServer({ PORT: "0", CHATBOT_DATA_DIR: dir2, CHATBOT_PROVIDER: "fake", PERSON_WAIT_MIN: "0" }, { quiet: true });
  try {
    const h = await (await fetch(`http://127.0.0.1:${fake.port}/api/health`)).json();
    assert.match(h.provider, /fake/);
    for (const p of ["/", "/owner"]) {
      const html = await (await fetch(`http://127.0.0.1:${fake.port}${p}`)).text();
      assert.match(html, /MODO DE TESTE/);
      assert.match(html, /\/api\/health/);
    }
  } finally {
    fake.server.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("whatsapp webhook route does not exist with the flag off", async () => {
  const r = await fetch(base + "/webhook/whatsapp", { method: "POST", body: "{}" });
  assert.equal(r.status, 404);
});

test("owner endpoints refuse a wrong token, and a public HOST without OWNER_TOKEN refuses to start", async () => {
  assert.equal((await fetch(base + "/api/owner/conversations")).status, 401);
  assert.equal((await fetch(base + "/api/owner/conversations", { headers: { "x-owner-token": "wrong" } })).status, 401);
  assert.equal((await fetch(base + "/api/owner/conversations", { headers: owner })).status, 200);
  await assert.rejects(startServer({ PORT: "0", HOST: "0.0.0.0", CHATBOT_DATA_DIR: dir }, { brain, quiet: true }), /OWNER_TOKEN is required/);
});

test("end to end with the demo model: price question answered from the table through the whole stack", async () => {
  const dir3 = mkdtempSync(join(tmpdir(), "chatbot-channel-web-demo-"));
  const demo = await startServer({ PORT: "0", CHATBOT_DATA_DIR: dir3, CHATBOT_PROVIDER: "fake" }, { quiet: true });
  try {
    const r = await (await fetch(`http://127.0.0.1:${demo.port}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "quanto custa?" }) })).json();
    assert.equal(r.status, "ok");
    const text = r.messages.map((m) => m.text).join(" ");
    assert.match(text, /R\$ 690/);
    assert.doesNotMatch(text, /\{\{/);
  } finally {
    demo.server.close();
    rmSync(dir3, { recursive: true, force: true });
  }
});

test("the web API imports nothing from node:*, so it does not depend on Node built-ins", () => {
  const seen = new Set();
  const builtins = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"|^\s*import\s*\(?\s*"([^"]+)"/gm)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
      else builtins.push(`${file}: ${spec}`);
    }
  };
  walk(fileURLToPath(new URL("../src/channel/web/api.mjs", import.meta.url)));
  assert.ok(seen.size > 5, "the walk follows the relative imports");
  assert.deepEqual(builtins, []);
});
