// Turns a WhatsApp Cloud API webhook body into channel events:
//   { type: "inbound", provider, messageId, from, name, at, kind, text, buttonId, media, referral }
//   { type: "owner_echo", provider, messageId, to, at, text }   the owner wrote from the WhatsApp Business app
//   { type: "status" | "ignored", provider, ... }
// `from` and `to` are digits only (E.164 without "+").
//
// Formats: the Cloud API webhook reference (fields "messages" and "smb_message_echoes", the second one only in
// coexistence, when the Business app and the API share the number). The rest of the code never sees this shape.

export function normalize(body) {
  if (body && body.object === "whatsapp_business_account") return normalizeMeta(body);
  return [{ type: "ignored", provider: null, reason: "unknown_format" }];
}

export const digits = (p) => String(p ?? "").replace(/\D+/g, "");

export function normalizeMeta(body) {
  const out = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (change.field === "messages") {
        for (const m of v.messages || []) {
          const contact = (v.contacts || []).find((c) => digits(c.wa_id) === digits(m.from));
          const ev = {
            type: "inbound",
            provider: "meta",
            messageId: m.id,
            from: digits(m.from),
            name: contact?.profile?.name || null,
            at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null,
            referral: referral(m.referral),
            phoneNumberId: v.metadata?.phone_number_id || null,
            ...content(m),
          };
          out.push(ev.kind === "ignored" ? { type: "ignored", provider: "meta", reason: m.type, messageId: m.id } : ev);
        }
        for (const s of v.statuses || []) out.push({ type: "status", provider: "meta", messageId: s.id, status: s.status, to: digits(s.recipient_id) });
      } else if (change.field === "smb_message_echoes") {
        for (const e of v.message_echoes || []) {
          out.push({
            type: "owner_echo",
            provider: "meta",
            messageId: e.id,
            to: digits(e.to),
            at: e.timestamp ? new Date(Number(e.timestamp) * 1000).toISOString() : null,
            text: content(e).text ?? null,
          });
        }
      } else {
        out.push({ type: "ignored", provider: "meta", reason: "field:" + change.field });
      }
    }
  }
  return out;
}

// Click-to-WhatsApp ad referral -> the contract's { source, ref }, plus the ad headline.
function referral(r) {
  if (!r || typeof r !== "object") return null;
  return { source: r.source_type || "unknown", ref: r.source_id || r.source_url || r.ctwa_clid || null, headline: r.headline || null };
}

function content(m) {
  switch (m.type) {
    case "text":
      return { kind: "text", text: m.text?.body ?? "" };
    case "interactive": {
      const r = m.interactive?.button_reply || m.interactive?.list_reply;
      return r ? { kind: "button", text: r.title ?? "", buttonId: r.id ?? null } : { kind: "unsupported", text: "", media: "interactive" };
    }
    case "button": // quick reply of a template
      return { kind: "button", text: m.button?.text ?? "", buttonId: m.button?.payload ?? null };
    case "image":
    case "video":
    case "document": {
      const caption = m[m.type]?.caption;
      return caption ? { kind: "image_caption", text: caption, media: m.type } : { kind: "unsupported", text: "", media: m.type };
    }
    case "audio":
    case "voice":
      // Audio is not transcribed. The brain answers kind "unsupported" with a media_unsupported handoff.
      return { kind: "unsupported", text: "", media: "audio" };
    case "sticker":
    case "location":
    case "contacts":
      return { kind: "unsupported", text: "", media: m.type };
    case "reaction":
    case "unsupported":
    case "system":
    case "ephemeral":
    case "request_welcome":
      return { kind: "ignored" };
    default:
      return { kind: "unsupported", text: "", media: m.type || "unknown" };
  }
}
