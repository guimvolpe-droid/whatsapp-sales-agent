// Web chat API and owner panel API. Request -> Response (WHATWG fetch types), no framework. server.mjs adapts Node's
// http server to it. Nothing in this module's import graph comes from node:* (test/channel-web.test.mjs checks it):
// it uses the fetch types and Web Crypto, and the store, brain and notifier come in as deps. It has only been run
// on Node so far.
import { safeEqual } from "../whatsapp/signature.mjs";
import { handleCustomerMessage, handleOwnerMessage, releaseToBot, takeOver } from "../conversation.mjs";
import { REASON_LABELS } from "../reason-labels.mjs";

const MAX_TEXT = 2000;
const MAX_CLIENT_ID_CHARS = 80;
const MAX_BUTTON_ID_CHARS = 60;
const WEB_ID = /^web:[0-9a-f-]{36}$/;
const OWNER_CONVERSATION_ID = /^(web:[0-9a-f-]{36}|wa:\d{6,15})$/;

export function createWebApi(deps) {
  const ownerOk = (req) => !deps.ownerToken || safeEqual(req.headers.get("x-owner-token") ?? "", deps.ownerToken);

  return async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/api/health") return json({ ok: true, provider: deps.providerName || null, business: deps.businessName || null });

      if (path === "/api/chat" && req.method === "POST") {
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return json({ error: "empty_text" }, 400);
        if (text.length > MAX_TEXT) return json({ error: "text_too_long", max: MAX_TEXT }, 413);
        const conversationId = body.conversationId || "web:" + crypto.randomUUID();
        if (!WEB_ID.test(conversationId)) return json({ error: "bad_conversation_id" }, 400);
        const out = await handleCustomerMessage(deps, {
            conversationId,
            channel: "web",
            messageId: typeof body.clientMessageId === "string" ? body.clientMessageId.slice(0, MAX_CLIENT_ID_CHARS) : null,
            text,
            kind: typeof body.buttonId === "string" && body.buttonId ? "button" : "text",
            buttonId: typeof body.buttonId === "string" && body.buttonId ? body.buttonId.slice(0, MAX_BUTTON_ID_CHARS) : null,
          });
        const s = out.session;
        return json({
          conversationId,
          status: out.status,
          messages: s ? customerView(s).filter((m) => m.role !== "customer" && m.seq > lastCustomerSeq(s)) : [],
          quickReplies: out.quickReplies || [],
          mode: s?.mode || null,
          seq: s?.seq || 0,
        });
      }

      if (path === "/api/chat" && req.method === "GET") {
        const id = url.searchParams.get("conversationId") || "";
        if (!WEB_ID.test(id)) return json({ error: "bad_conversation_id" }, 400);
        const afterParam = Number(url.searchParams.get("after") || 0);
        const after = Number.isFinite(afterParam) ? afterParam : 0;
        const s = await deps.store.get(id);
        if (!s) return json({ conversationId: id, messages: [], mode: null, seq: 0, quickReplies: [] });
        return json({ conversationId: id, messages: customerView(s).filter((m) => m.seq > after), mode: s.mode, seq: s.seq, quickReplies: s.quickReplies || [] });
      }

      if (path.startsWith("/api/owner/")) {
        if (!ownerOk(req)) return json({ error: "unauthorized" }, 401);
        if (path === "/api/owner/conversations" && req.method === "GET") {
          const list = await deps.store.list();
          return json({
            conversations: list.map((s) => ({
              id: s.id, label: label(s), channel: s.channel, mode: s.mode, updatedAt: s.updatedAt, customer: s.customer,
              handoff: withLabel(s.handoff), interests: s.interests, summary: s.summary,
              last: s.history.at(-1)?.text?.slice(0, 120) || "", count: s.history.length,
            })),
          });
        }
        if (path === "/api/owner/conversation" && req.method === "GET") {
          const s = await deps.store.get(url.searchParams.get("id") || "");
          return s ? json({ ...s, label: label(s), handoff: withLabel(s.handoff) }) : json({ error: "not_found" }, 404);
        }
        if (req.method === "POST") {
          const body = await readJson(req);
          const id = body.conversationId;
          if (typeof id !== "string" || !id) return json({ error: "missing_conversation_id" }, 400);
          if (!OWNER_CONVERSATION_ID.test(id)) return json({ error: "bad_conversation_id" }, 400);
          if (path === "/api/owner/reply") {
            const text = typeof body.text === "string" ? body.text.trim() : "";
            if (!text) return json({ error: "empty_text" }, 400);
            if (text.length > MAX_TEXT) return json({ error: "text_too_long", max: MAX_TEXT }, 413);
            const out = await handleOwnerMessage(deps, { conversationId: id, channel: "web", text, messageId: typeof body.messageId === "string" ? body.messageId.slice(0, MAX_CLIENT_ID_CHARS) : null });
            // On WhatsApp the owner's Business app delivers the message itself. From the panel,
            // deliverOwnerMessage (if given) sends it on the real channel.
            if (out.status !== "duplicate" && deps.deliverOwnerMessage && out.session?.channel === "whatsapp") await deps.deliverOwnerMessage(out.session, text);
            return json({ status: out.status, mode: out.session?.mode });
          }
          if (path === "/api/owner/takeover") return json(statusAndMode(await takeOver(deps, id)));
          if (path === "/api/owner/release") return json(statusAndMode(await releaseToBot(deps, id)));
        }
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      deps.log?.("web_api_error", { path, error: String(err?.stack || err) });
      return json({ error: "internal" }, 500);
    }
  };
}

// What the customer sees: no summary, no state, no handoff reason. The page labels owner messages as the team.
// Customer messages carry their client id, so the page can tell its own bubble from a poll (no double bubble).
export function customerView(s) {
  return s.history.map(({ seq, role, text, at, id, prelude }) =>
    role === "customer" && id ? { seq, role, text, at, id } : prelude ? { seq, role, text, at, prelude: true } : { seq, role, text, at });
}

function lastCustomerSeq(s) {
  for (let i = s.history.length - 1; i >= 0; i--) if (s.history[i].role === "customer") return s.history[i].seq;
  return 0;
}

// Owner-facing name of a conversation: customer name, WhatsApp number or a short web id.
export function label(s) {
  if (s.customer?.name) return s.customer.name + (s.channel === "whatsapp" ? " (+" + s.id.slice(3) + ")" : "");
  if (s.channel === "whatsapp") return "+" + s.id.slice(3);
  return "Visitante web " + s.id.slice(4, 8).toUpperCase();
}

const withLabel = (h) => (h ? { ...h, reasonLabel: REASON_LABELS[h.reason] || h.reason } : h);

const statusAndMode = (r) => ({ status: r.status, mode: r.session?.mode ?? null });

async function readJson(req) {
  try { return (await req.json()) || {}; } catch { return {}; }
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
