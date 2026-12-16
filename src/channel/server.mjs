#!/usr/bin/env node
// Local server: customer chat at /, owner panel at /owner, JSON API at /api/*.
// WhatsApp webhook at /webhook/whatsapp, only with WHATSAPP_ENABLED=1 (dry-run sender unless WA_SEND=1).
//
//   npm run demo                                   # fake rule-based model, no key needed
//   CHATBOT_PROVIDER=anthropic npm start           # ANTHROPIC_API_KEY and ANTHROPIC_MODEL from the environment
//
// Env: PORT (8790), HOST (127.0.0.1), CHATBOT_PROVIDER (fake | anthropic | openai), OWNER_TOKEN (required when
// HOST is not loopback), CHATBOT_DATA_DIR (.data), OWNER_HOLD_HOURS (unset = the owner holds until release),
// BRAIN_TIMEOUT_MS (45000), PERSON_WAIT_MIN (5; 0 = an ask for a person is a handoff at once), PUSH_URL (optional).
// WhatsApp: WA_APP_SECRET, WA_VERIFY_TOKEN, WA_PHONE_NUMBER_ID, WA_ACCESS_TOKEN, WA_ALLOWLIST, WA_SEND, OWNER_PHONE.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { fileKV } from "./kv.mjs";
import { createSessionStore } from "./session-store.mjs";
import { createNotifier, fileSink, consoleSink, pushSink, whatsappOwnerSink } from "./notifier.mjs";
import { startPersonWaitTimer } from "./conversation.mjs";
import { createWebApi } from "./web/api.mjs";
import { createWhatsAppWebhook } from "./whatsapp/webhook.mjs";
import { createSender } from "./whatsapp/sender.mjs";
import { createBrain } from "../brain/index.mjs";
import { buildPack } from "../brain/pack.mjs";
import { createProvider } from "../brain/providers/index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function personWaitMsFromEnv(env = process.env) {
  const raw = env.PERSON_WAIT_MIN;
  const min = raw === undefined || raw === "" ? 5 : Number(raw);
  if (!Number.isFinite(min) || min < 0 || min > 60) throw new Error(`PERSON_WAIT_MIN must be 0 to 60, got "${raw}"`);
  return Math.round(min * 60_000);
}

export async function startServer(env = process.env, { brain: injectedBrain, quiet = false } = {}) {
  const port = Number(env.PORT ?? 8790);
  const host = env.HOST || "127.0.0.1";
  if (!LOOPBACK.has(host) && !env.OWNER_TOKEN) throw new Error("OWNER_TOKEN is required when HOST is not loopback: the owner panel would be open");
  const dataDir = resolve(env.CHATBOT_DATA_DIR || join(repo, ".data"));
  const log = quiet ? () => {} : (event, data) => console.error(`[channel] ${new Date().toISOString()} ${event} ${JSON.stringify(data ?? {})}`);

  const pack = buildPack();
  let brain = injectedBrain;
  let providerName = "injected";
  if (!brain) {
    const provider = createProvider(env.CHATBOT_PROVIDER || "fake", env);
    providerName = provider.name;
    brain = createBrain({ provider, pack, personWaitMs: personWaitMsFromEnv(env) });
  }

  const store = createSessionStore(fileKV(join(dataDir, "kv")));
  const sender = createSender({ env, dryRun: env.WA_SEND !== "1", log });
  const sinks = [fileSink(join(dataDir, "notices.jsonl")), ...(quiet ? [] : [consoleSink((t) => console.error(t))])];
  if (env.PUSH_URL) sinks.push(pushSink({ url: env.PUSH_URL }));
  const ownerPhone = String(env.OWNER_PHONE || "").replace(/\D+/g, "");
  if (env.WHATSAPP_ENABLED === "1" && ownerPhone) sinks.push(whatsappOwnerSink((text) => sender.sendText(ownerPhone, text)));
  const deps = {
    store, brain, notifier: createNotifier(sinks), log, providerName, businessName: pack.business.name,
    ownerToken: env.OWNER_TOKEN || null,
    ownerHoldHours: env.OWNER_HOLD_HOURS ? Number(env.OWNER_HOLD_HOURS) : undefined,
    brainTimeoutMs: Number(env.BRAIN_TIMEOUT_MS || 45_000),
  };
  const web = createWebApi(deps);

  if (env.WHATSAPP_ENABLED === "1") {
    // A panel reply to a WhatsApp customer goes through the API (in coexistence the Business app does it on its own).
    deps.deliverOwnerMessage = (session, text) => sender.sendText(session.id.replace(/^wa:/, ""), text);
  }
  // The "não consegui falar com ninguém agora" text after a wait for a person. The web page shows it by polling.
  deps.deliverBotMessage = (session, replies, quickReplies) =>
    session.channel === "whatsapp" ? sender.sendReplies(session.id.replace(/^wa:/, ""), replies, quickReplies || []) : undefined;
  const stopPersonWait = startPersonWaitTimer(deps);
  const wa = createWhatsAppWebhook({ ...deps, env, sender });

  const pages = { "/": "chat.html", "/owner": "owner.html" };
  const server = createServer(async (nreq, nres) => {
    try {
      const url = new URL(nreq.url, `http://${nreq.headers.host || host}`);
      if (nreq.method === "GET" && pages[url.pathname]) {
        const html = readFileSync(join(here, "web", pages[url.pathname]));
        nres.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": html.length });
        return nres.end(html);
      }
      const isApi = url.pathname.startsWith("/api/");
      const isWa = url.pathname === "/webhook/whatsapp";
      if (!isApi && !isWa) { nres.writeHead(404, { "content-type": "text/plain" }); return nres.end("not found"); }
      const body = ["GET", "HEAD"].includes(nreq.method) ? undefined : await readBody(nreq, 256 * 1024);
      const req = new Request(url, { method: nreq.method, headers: nreq.headers, body });
      const res = await (isWa ? wa(req) : web(req));
      // Whole body with Content-Length, no chunked encoding: a proxy or tunnel never waits for a last chunk.
      const buf = Buffer.from(await res.arrayBuffer());
      nres.writeHead(res.status, { ...Object.fromEntries(res.headers), "content-length": buf.length });
      nres.end(buf);
    } catch (err) {
      log("server_error", { error: String(err?.message || err) });
      if (!nres.headersSent) nres.writeHead(err.status || 500, { "content-type": "text/plain" });
      nres.end(err.status === 413 ? "too large" : "error");
    }
  });
  // Behind a reverse proxy, idle connections live longer than Node's 5 s default. Keep idle sockets 65 s.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on("close", stopPersonWait);
  await new Promise((r) => server.listen(port, host, r));
  const addr = server.address();
  if (!quiet) {
    console.error(`[channel] chat:   http://${host}:${addr.port}/`);
    console.error(`[channel] owner:  http://${host}:${addr.port}/owner${deps.ownerToken ? " (OWNER_TOKEN set)" : ""}`);
    console.error(`[channel] brain:  ${providerName}   data: ${dataDir}`);
    console.error(`[channel] WhatsApp webhook: ${env.WHATSAPP_ENABLED === "1" ? (env.WA_SEND === "1" ? "ON, sending for real" : "ON, dry-run") : "off"}`);
  }
  return { server, port: addr.port, deps, sender };
}

function readBody(nreq, max) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    nreq.on("data", (c) => {
      size += c.length;
      if (size > max) { const e = new Error("too large"); e.status = 413; reject(e); nreq.destroy(); return; }
      chunks.push(c);
    });
    nreq.on("end", () => resolveBody(Buffer.concat(chunks)));
    nreq.on("error", reject);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  startServer().catch((err) => { console.error(err.message); process.exit(1); });
}
