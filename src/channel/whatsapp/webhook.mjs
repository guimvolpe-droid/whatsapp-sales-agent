// WhatsApp Cloud API webhook, behind the flag WHATSAPP_ENABLED=1. Nothing here runs unless the flag is on.
//
// Safety, in this order:
//   1. Flag off -> 404, the route does not exist.
//   2. Signature checked on the raw body with the app secret. Bad or missing -> 401.
//   3. Who the bot answers: only numbers in WA_ALLOWLIST, unless WA_ALLOW_ALL=1. Default is nobody,
//      so turning the flag on does not put the bot in front of a real customer by accident.
//   4. dryRun sender unless WA_SEND=1. Replies are built and logged but not sent.
//
// The webhook answers 200 right away and processes in the background (the Cloud API retries slow answers).
// Retries are safe: every inbound id goes through the idempotency store.
import { normalize } from "./normalize.mjs";
import { verifyMeta, safeEqual } from "./signature.mjs";
import { handleCustomerMessage, handleOwnerMessage, releaseToBot, takeOver } from "../conversation.mjs";

export const OWNER_COMMAND_TEXTS = {
  released: (p) => `Conversa com +${p} devolvida ao bot.`,
  taken: (p) => `Você assumiu a conversa com +${p}. O bot fica quieto nela.`,
  notFound: (p) => `Não achei conversa com +${p}.`,
  help: "Comandos: #bot <número> devolve a conversa ao bot. #assumir <número> para o bot nessa conversa. #pendentes lista quem espera você.",
  none: "Ninguém esperando você agora.",
};

export function createWhatsAppWebhook(deps) {
  const env = deps.env || {};
  const defer = deps.defer || ((p) => p.catch((err) => deps.log?.("wa_bg_error", { error: String(err?.stack || err) })));
  const allow = allowList(env);
  const owner = String(env.OWNER_PHONE || "").replace(/\D+/g, "");

  async function processEvent(ev) {
    if (ev.type === "owner_echo") {
      if (!ev.to) return { ev: ev.type, skipped: "no_to" };
      await handleOwnerMessage(deps, { conversationId: "wa:" + ev.to, channel: "whatsapp", text: ev.text, messageId: ev.messageId, at: ev.at });
      return { ev: ev.type, to: ev.to };
    }
    if (ev.type !== "inbound") return { ev: ev.type };

    if (owner && ev.from === owner && /^#/.test((ev.text || "").trim())) return ownerCommand(ev);
    if (!allow(ev.from)) {
      deps.log?.("wa_not_allowed", { from: mask(ev.from) });
      return { ev: "inbound", skipped: "not_allowed" };
    }

    const conversationId = "wa:" + ev.from;
    {
      deps.sender.typing(ev.messageId);
      const out = await handleCustomerMessage(deps, {
        conversationId,
        channel: "whatsapp",
        messageId: ev.messageId,
        text: ev.text,
        kind: ev.kind,
        media: ev.media || null,
        buttonId: ev.buttonId || null,
        referral: ev.referral,
        at: ev.at,
        customer: { name: ev.name || undefined, phone: ev.from },
      });
      if (out.status === "ok" && (out.replies.length || out.quickReplies?.length)) {
        try { await deps.sender.sendReplies(ev.from, out.replies, out.quickReplies || []); }
        catch (err) { deps.log?.("wa_send_error", { conversationId: mask(conversationId), error: String(err?.message || err) }); }
      }
      return { ev: "inbound", status: out.status, replies: out.replies.length };
    }
  }

  async function ownerCommand(ev) {
    if (await deps.store.seenBefore("whatsapp:cmd", ev.messageId)) return { ev: "owner_command", status: "duplicate" };
    const [cmd, arg] = ev.text.trim().split(/\s+/, 2);
    const phone = String(arg || "").replace(/\D+/g, "");
    let reply;
    if (/^#bot$/i.test(cmd) && phone) {
      const r = await releaseToBot(deps, "wa:" + phone);
      reply = r.status === "not_found" ? OWNER_COMMAND_TEXTS.notFound(phone) : OWNER_COMMAND_TEXTS.released(phone);
    } else if (/^#assumir$/i.test(cmd) && phone) {
      await takeOver(deps, "wa:" + phone);
      reply = OWNER_COMMAND_TEXTS.taken(phone);
    } else if (/^#pendentes$/i.test(cmd)) {
      const list = (await deps.store.list()).filter((s) => s.channel === "whatsapp" && s.mode === "handoff_pending");
      reply = list.length ? list.map((s) => `+${s.id.slice(3)} ${s.customer?.name || ""} (${s.handoff?.reason})`.trim()).join("\n") : OWNER_COMMAND_TEXTS.none;
    } else reply = OWNER_COMMAND_TEXTS.help;
    try { await deps.sender.sendText(owner, reply); } catch (err) { deps.log?.("wa_send_error", { error: String(err?.message || err) }); }
    return { ev: "owner_command", cmd: cmd.toLowerCase() };
  }

  return async function handle(req) {
    if (env.WHATSAPP_ENABLED !== "1") return new Response("not found", { status: 404 });
    const url = new URL(req.url);

    if (req.method === "GET") {
      // Meta subscription check.
      const ok = url.searchParams.get("hub.mode") === "subscribe" && env.WA_VERIFY_TOKEN && safeEqual(url.searchParams.get("hub.verify_token") ?? "", env.WA_VERIFY_TOKEN);
      return ok ? new Response(url.searchParams.get("hub.challenge") || "", { status: 200 }) : new Response("forbidden", { status: 403 });
    }
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

    const raw = await req.text();
    const signed = await verifyMeta(raw, req.headers.get("x-hub-signature-256"), env.WA_APP_SECRET);
    if (!signed) return new Response("bad signature", { status: 401 });

    let body;
    try { body = JSON.parse(raw); } catch { return new Response("ok", { status: 200 }); } // never ask for a retry of junk
    const events = normalize(body);
    const work = (async () => {
      const results = [];
      for (const ev of events) results.push(await processEvent(ev));
      return results;
    })();
    deps.onProcessed?.(work);
    defer(work);
    return new Response("ok", { status: 200 });
  };
}

function allowList(env) {
  if (env.WA_ALLOW_ALL === "1") return () => true;
  const set = new Set(String(env.WA_ALLOWLIST || "").split(",").map((p) => p.replace(/\D+/g, "")).filter(Boolean));
  return (from) => set.has(from);
}

const mask = (p) => String(p).replace(/\d(?=\d{4})/g, "*");
