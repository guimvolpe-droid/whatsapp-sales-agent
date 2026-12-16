// Session and idempotency store over a KV backend (kv.mjs or a Cloudflare KV binding).
//
// Keys:
//   sess:<conversationId>        the session JSON
//   seen:<channel>:<messageId>   dedupe marker for an inbound message id (TTL)
//
// The KV surface (get/put/delete/list with TTL) matches Cloudflare KV, so a Worker binding fits. Eventually
// consistent KV makes dedupe best effort across regions. A strongly consistent store removes that caveat.

export const MAX_HISTORY = 40;
const SEEN_TTL_S = 3 * 24 * 3600;

export function newSession({ id, channel, at, customer = {} }) {
  return {
    id,
    channel,
    createdAt: at,
    updatedAt: at,
    customer,
    history: [],
    summary: null,
    mode: "bot", // bot | handoff_pending | owner
    handoff: null, // { at, reason, reasons, summary, urgent, notified }
    ownerLastAt: null,
    interests: [],
    seq: 0, // monotonic message counter, lets the web page poll "after=<seq>"
  };
}

export function createSessionStore(kv) {
  return {
    async get(id) {
      const raw = await kv.get("sess:" + id);
      return raw ? JSON.parse(raw) : null;
    },
    async put(session) {
      if (session.history.length > MAX_HISTORY) session.history = session.history.slice(-MAX_HISTORY);
      await kv.put("sess:" + session.id, JSON.stringify(session));
    },
    async list() {
      const { keys } = await kv.list({ prefix: "sess:" });
      const out = [];
      for (const { name } of keys) {
        const raw = await kv.get(name);
        if (raw) out.push(JSON.parse(raw));
      }
      return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
    // true if this id was already processed. Marks it as seen otherwise.
    async seenBefore(channel, messageId) {
      if (!messageId) return false;
      const key = `seen:${channel}:${messageId}`;
      if (await kv.get(key)) return true;
      await kv.put(key, "1", { expirationTtl: SEEN_TTL_S });
      return false;
    },
  };
}

// prelude: a bot line shown before the model answers (brain.prelude). It does not end the customer's turn on screen.
// imported: a past message from the WhatsApp Business app history, never sent by the bot.
export function appendMessage(session, { role, text, at, id = null, kind = "text", prelude = false, imported = false }) {
  session.seq += 1;
  session.history.push({ seq: session.seq, role, text, at, id, kind, ...(prelude ? { prelude: true } : {}), ...(imported ? { imported: true } : {}) });
  session.updatedAt = at;
  return session.seq;
}
