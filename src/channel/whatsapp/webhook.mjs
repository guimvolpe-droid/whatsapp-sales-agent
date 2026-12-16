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
import { normalize, digits } from "./normalize.mjs";
import { verifyMeta, safeEqual } from "./signature.mjs";
import { handleCustomerMessage, handleOwnerMessage, releaseToBot, takeOver, logId } from "../conversation.mjs";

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
  const ownerPhone = digits(env.OWNER_PHONE);

  async function processEvent(event) {
    if (event.type === "owner_echo") {
      if (!event.to) return { event: event.type, skipped: "no_to" };
      await handleOwnerMessage(deps, { conversationId: "wa:" + event.to, channel: "whatsapp", text: event.text, messageId: event.messageId, at: event.at });
      return { event: event.type, to: event.to };
    }
    if (event.type !== "inbound") return { event: event.type };

    if (ownerPhone && event.from === ownerPhone && /^#/.test((event.text || "").trim())) return ownerCommand(event);
    if (!allow(event.from)) {
      deps.log?.("wa_not_allowed", { from: logId(event.from) });
      return { event: "inbound", skipped: "not_allowed" };
    }

    const conversationId = "wa:" + event.from;
    void deps.sender.typing(event.messageId); // not awaited: the typing indicator must not delay the turn
    const out = await handleCustomerMessage(deps, {
      conversationId,
      channel: "whatsapp",
      messageId: event.messageId,
      text: event.text,
      kind: event.kind,
      media: event.media || null,
      buttonId: event.buttonId || null,
      referral: event.referral,
      at: event.at,
      customer: { name: event.name || undefined, phone: event.from },
    });
    if (out.status === "ok" && (out.replies.length || out.quickReplies?.length)) {
      try { await deps.sender.sendReplies(event.from, out.replies, out.quickReplies || []); }
      catch (err) { deps.log?.("wa_send_error", { conversationId: logId(conversationId), error: String(err?.message || err) }); }
    }
    return { event: "inbound", status: out.status, replies: out.replies.length };
  }

  async function ownerCommand(event) {
    if (await deps.store.seenBefore("whatsapp:cmd", event.messageId)) return { event: "owner_command", status: "duplicate" };
    const [command, arg] = event.text.trim().split(/\s+/, 2);
    const phone = digits(arg);
    let reply;
    if (/^#bot$/i.test(command) && phone) {
      const r = await releaseToBot(deps, "wa:" + phone);
      reply = r.status === "not_found" ? OWNER_COMMAND_TEXTS.notFound(phone) : OWNER_COMMAND_TEXTS.released(phone);
    } else if (/^#assumir$/i.test(command) && phone) {
      await takeOver(deps, "wa:" + phone);
      reply = OWNER_COMMAND_TEXTS.taken(phone);
    } else if (/^#pendentes$/i.test(command)) {
      const list = (await deps.store.list()).filter((s) => s.channel === "whatsapp" && s.mode === "handoff_pending");
      reply = list.length ? list.map((s) => `+${s.id.slice(3)} ${s.customer?.name || ""} (${s.handoff?.reason})`.trim()).join("\n") : OWNER_COMMAND_TEXTS.none;
    } else reply = OWNER_COMMAND_TEXTS.help;
    try { await deps.sender.sendText(ownerPhone, reply); } catch (err) { deps.log?.("wa_send_error", { error: String(err?.message || err) }); }
    return { event: "owner_command", command: command.toLowerCase() };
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
      for (const event of events) results.push(await processEvent(event));
      return results;
    })();
    deps.onProcessed?.(work);
    defer(work);
    return new Response("ok", { status: 200 });
  };
}

function allowList(env) {
  if (env.WA_ALLOW_ALL === "1") return () => true;
  const allowed = new Set(String(env.WA_ALLOWLIST || "").split(",").map(digits).filter(Boolean));
  return (from) => allowed.has(from);
}
