// Outbound WhatsApp messages through the Cloud API.
// Every request is recorded in `outbox`. dryRun (the default) stops there, with no network call.
//
// POST https://graph.facebook.com/<version>/<phone_number_id>/messages, Authorization: Bearer <token>
// Limits (Cloud API docs): text body 4096, interactive body 1024, reply buttons max 3 with title 20,
// list max 10 rows with title 24, list button label 20.

const DEFAULT_GRAPH_VERSION = "v21.0";
export const LIMITS = { text: 4096, interactiveBody: 1024, buttons: 3, buttonTitle: 20, rows: 10, rowTitle: 24, listButton: 20 };
export const SENDER_TEXTS = { pickOne: "Se preferir, toque numa opção abaixo.", listButton: "Ver opções", listSection: "Opções" };

export function createSender({ env = {}, fetchImpl = globalThis.fetch, dryRun = true, log }) {
  const outbox = [];
  const graphVersion = env.WA_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;

  async function post(payload) {
    const url = `https://graph.facebook.com/${graphVersion}/${env.WA_PHONE_NUMBER_ID}/messages`;
    const headers = { authorization: "Bearer " + env.WA_ACCESS_TOKEN, "content-type": "application/json" };
    payload = { messaging_product: "whatsapp", recipient_type: "individual", ...payload };
    outbox.push({ url, payload }); // never the headers: the token stays out of logs and test output
    if (dryRun) return { dryRun: true };
    const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload) });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`whatsapp send ${res.status} ${detail.slice(0, 300)}`);
    }
    return res.json().catch(() => ({}));
  }

  return {
    outbox,
    // Sends every reply bubble in order. Buttons go with the last bubble.
    async sendReplies(to, replies, quickReplies = []) {
      const results = [];
      const chunks = replies.flatMap((r) => splitText(r, LIMITS.text));
      for (let i = 0; i < chunks.length; i++) {
        const last = i === chunks.length - 1;
        if (last && quickReplies.length) {
          if (chunks[i].length <= LIMITS.interactiveBody) results.push(await post(interactive(to, chunks[i], quickReplies)));
          else {
            results.push(await post(text(to, chunks[i])));
            results.push(await post(interactive(to, SENDER_TEXTS.pickOne, quickReplies)));
          }
        } else results.push(await post(text(to, chunks[i])));
      }
      if (!chunks.length && quickReplies.length) results.push(await post(interactive(to, SENDER_TEXTS.pickOne, quickReplies)));
      return results;
    },
    async sendText(to, body) {
      return Promise.all(splitText(body, LIMITS.text).map((c) => post(text(to, c))));
    },
    // Marks the customer message as read and shows the typing indicator for up to 25 s.
    async typing(messageId) {
      if (!messageId) return null;
      try { return await post({ status: "read", message_id: messageId, typing_indicator: { type: "text" } }); }
      catch (err) { log?.("typing_error", { error: String(err?.message || err) }); return null; }
    },
  };
}

function text(to, body) {
  return { to, type: "text", text: { body, preview_url: /https?:\/\//.test(body) } };
}

export function interactive(to, body, quickReplies) {
  if (quickReplies.length <= LIMITS.buttons) {
    return {
      to,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: body },
        action: { buttons: quickReplies.map((q) => ({ type: "reply", reply: { id: q.id, title: cut(q.title, LIMITS.buttonTitle) } })) },
      },
    };
  }
  return {
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: body },
      action: {
        button: SENDER_TEXTS.listButton,
        sections: [{ title: SENDER_TEXTS.listSection, rows: quickReplies.slice(0, LIMITS.rows).map((q) => ({ id: q.id, title: cut(q.title, LIMITS.rowTitle) })) }],
      },
    },
  };
}

function cut(text, max) {
  text = String(text).trim();
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…";
}

// Splits on paragraph, then line, then word boundaries. Never cuts a word unless it alone exceeds max.
export function splitText(s, max) {
  s = String(s ?? "").trim();
  if (!s) return [];
  if (s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let i = rest.lastIndexOf("\n\n", max);
    if (i < max / 2) i = rest.lastIndexOf("\n", max);
    if (i < max / 2) i = rest.lastIndexOf(" ", max);
    if (i <= 0) i = max;
    out.push(rest.slice(0, i).trim());
    rest = rest.slice(i).trim();
  }
  if (rest) out.push(rest);
  return out;
}
