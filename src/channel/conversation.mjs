// Channel core. Every channel (web chat, WhatsApp) goes through these functions.
// The brain only sees text and history (contracts.mjs). It never sees WhatsApp, HTTP or the store.
//
// The rules that matter here:
// - Idempotency: each inbound message id runs once (WhatsApp redelivers).
// - One turn at a time per conversation, and no message is lost when two arrive together.
// - The owner wins the race: the brain runs outside every write lock, and the session is re-read before the answer
//   is stored. If the owner wrote, took over or released the chat meanwhile, the bot answer and its actions are dropped.
// - Card and CPF never stay in the stored history.
import { newSession, appendMessage } from "./session-store.mjs";
import { validateReplyOutput, URGENT_REASONS, LIMITS, shouldBotAnswer } from "../contracts.mjs";
import { redact } from "./redact.mjs";
import { createLocks } from "./lock.mjs";
import { isOwnerHours, nextSlot, ownerHoursSentence } from "../brain/hours.mjs";
import { personWaitDue } from "../person-wait.mjs";

// Bot texts owned by the channel. pt-BR, no semicolon, no em dash.
export const CHANNEL_TEXTS = {
  brain_error:
    "Tive um problema para responder agora. Passei sua conversa para uma pessoa da equipe, que já vai ver tudo o que você escreveu aqui.",
  brain_error_again:
    "Ainda estou com problema para responder. A pessoa da equipe já recebeu sua conversa.",
};

// Error text plus the brain's sentence on when a person answers. It uses DEFAULT_HOURS, not the business pack's
// hours. Inside the owner's hours the sentence is empty and the text stays as it is.
export function errorText(again, now) {
  const base = again ? CHANNEL_TEXTS.brain_error_again : CHANNEL_TEXTS.brain_error;
  const when = ownerHoursSentence(now);
  return when ? base + " " + when : base;
}

// Once the owner wrote, the bot stays quiet in that conversation until the owner gives it back. No expiry by
// default. OWNER_HOLD_HOURS, when set, makes the hold expire after that many hours of owner silence.
const DEFAULT_OWNER_HOLD_H = Infinity;

// Log lines never carry the customer's number (wa:5511900000001 -> wa:*********0000). Other ids keep their shape.
export const logId = (id) => String(id ?? "").replace(/\d(?=\d{4})/g, "*");
const DEFAULT_BRAIN_TIMEOUT_MS = 90_000;
const PRELUDE_TIMEOUT_MS = 1000;
const PERSON_WAIT_TICK_MS = 15_000;

const describeError = (err) => String(err?.message || err);

// Two in-process queues per conversation, shared by everyone who uses the same store:
//   turn:  one customer turn at a time (the brain call is inside). Customer messages queue here.
//   write: every read-modify-write of the session. Short, never held across the brain call.
// The owner only takes the write queue, so the owner never waits 10 to 40 s for a brain turn, and a
// turn that finishes after the owner wrote re-reads the session and drops the bot answer.
const LOCKS = new WeakMap();
function locksFor(store) {
  let locks = LOCKS.get(store);
  if (!locks) LOCKS.set(store, (locks = { turn: createLocks(), write: createLocks() }));
  return locks;
}

/**
 * deps = { store, brain, notifier, clock?, ownerHoldHours?, brainTimeoutMs?, log? }
 * brain.reply(ReplyInput) -> ReplyOutput (src/contracts.mjs)
 */
export async function handleCustomerMessage(deps, msg) {
  const { turn } = locksFor(deps.store);
  return turn(msg.conversationId, () => customerTurn(deps, msg));
}

async function customerTurn(deps, msg) {
  const { store, clock = () => new Date() } = deps;
  const { write } = locksFor(store);
  const id = msg.conversationId;
  const at = msg.at || clock().toISOString();
  const channel = msg.channel;

  // Phase 1: store the customer message and take a snapshot for the brain.
  const phase1 = await write(id, async () => {
    if (await store.seenBefore(channel, msg.messageId)) return { status: "duplicate" };
    let session = await store.get(id);
    const isNew = !session;
    if (!session) session = newSession({ id, channel, at, customer: msg.customer || {} });
    else if (msg.customer) session.customer = { ...session.customer, ...msg.customer };

    const previous = session.history.slice();
    if (session.optedOutAt) session.optedOutAt = null; // the customer wrote again
    // A button the bot did not offer in this conversation is plain text with its title.
    const offered = msg.buttonId && (session.quickReplies || []).some((q) => q.id === msg.buttonId);
    const buttonId = offered ? msg.buttonId : null;
    const kind = buttonId ? "button" : msg.kind === "button" || !msg.kind ? "text" : msg.kind;
    // Stored text is masked from the start. The brain still gets the original in message.text.
    const seq = appendMessage(session, { role: "customer", text: redact(msg.text), at, id: msg.messageId, kind });

    if (session.mode === "owner" && !ownerHolds(session, clock(), deps.ownerHoldHours)) {
      session.mode = session.handoff ? "handoff_pending" : "bot"; // a timed hold expired: same as a release
      session.releasedAt = clock().toISOString();
    }
    if (!shouldBotAnswer({ history: previous, ownerWrote: session.mode === "owner", releasedAt: session.releasedAt })) {
      session.mode = "owner"; // an owner line (imported history included) keeps the conversation with the owner
      await store.put(session);
      return { status: "owner_active", session };
    }
    await store.put(session);
    return {
      status: "go",
      seq,
      ownerEpoch: session.ownerEpoch || 0,
      input: {
        conversationId: id,
        channel,
        isNewConversation: isNew,
        history: previous.map(({ role, text, at, kind }) => ({ role, text, at, kind })),
        summary: session.summary,
        state: session.brainState ?? null,
        handoff: session.handoff ? { at: session.handoff.at, reason: session.handoff.reason } : null,
        message: { text: msg.text ?? "", at, kind, referral: msg.referral || null, buttonId, media: msg.media || null },
      },
      snapshot: { summary: session.summary, brainState: session.brainState ?? null, handoffReason: session.handoff?.reason || null, lastLines: lastCustomerLines(session) },
    };
  });
  if (phase1.status === "duplicate") return { status: "duplicate", replies: [], quickReplies: [], actions: [] };
  if (phase1.status === "owner_active") return { status: "owner_active", replies: [], quickReplies: [], actions: [], session: phase1.session };

  // The intro can go out at once, before the model (brain.prelude). It lands as a bot message
  // with its own seq, so the web poll shows it while the model works, and the brain sees it in the history and
  // does not repeat it. A prelude failure never blocks the turn.
  const preludeReplies = await preludeOf(deps, phase1.input);
  if (preludeReplies.length) {
    const shown = await write(id, async () => {
      const session = await store.get(id);
      if (!session || (session.ownerEpoch || 0) !== phase1.ownerEpoch || session.mode === "owner") return false;
      for (const text of preludeReplies) appendMessage(session, { role: "bot", text, at: clock().toISOString(), prelude: true });
      await store.put(session);
      return true;
    });
    if (shown) phase1.input.history = [...phase1.input.history, ...preludeReplies.map((text) => ({ role: "bot", text, at: clock().toISOString(), kind: "text" }))];
    else preludeReplies.length = 0;
  }

  // The brain, outside every write lock.
  let result;
  try {
    result = await withTimeout(deps.brain.reply(phase1.input), deps.brainTimeoutMs ?? DEFAULT_BRAIN_TIMEOUT_MS);
    const violations = validateReplyOutput(result);
    if (violations.length) deps.log?.("brain_contract_violation", { conversationId: logId(id), violations });
    result = sanitizeBrainResult(result);
  } catch (err) {
    deps.log?.("brain_error", { conversationId: logId(id), error: describeError(err) });
    const alreadyFailed = phase1.snapshot.handoffReason === "bot_error";
    const now = clock();
    result = {
      replies: [errorText(alreadyFailed, now)],
      actions: [{ type: "handoff_to_human", reason: "bot_error", summary: phase1.snapshot.summary || phase1.snapshot.lastLines, in_hours: isOwnerHours(now), next_slot: nextSlot(now)?.text ?? null }],
      summary: phase1.snapshot.summary,
      state: phase1.snapshot.brainState,
      quickReplies: [],
      meta: { fallback: true, channelFallback: true },
    };
  }
  if (result.meta) {
    const { maskedText, ...meta } = result.meta; // no customer text in the log
    deps.log?.("brain_meta", { conversationId: logId(id), ...meta });
  }

  // Phase 2: re-read the session and apply the result on the fresh copy.
  return write(id, async () => {
    const session = await store.get(id);
    const stored = session.history.find((m) => m.seq === phase1.seq);
    if (stored && typeof result.meta?.maskedText === "string") stored.text = result.meta.maskedText;
    if ((session.ownerEpoch || 0) !== phase1.ownerEpoch || session.mode === "owner") {
      // The owner wrote, took over or released while the brain was thinking. The owner's move wins.
      await store.put(session);
      deps.log?.("bot_reply_dropped", { conversationId: logId(id), reason: "owner_acted_during_turn" });
      return { status: "owner_active", replies: [], quickReplies: [], actions: [], session };
    }
    const executed = await runActions(deps, session, result.actions, phase1.input.message.at);
    for (const text of result.replies) appendMessage(session, { role: "bot", text, at: clock().toISOString() });
    if (result.summary) session.summary = result.summary;
    if (result.state !== undefined) session.brainState = result.state;
    session.quickReplies = result.quickReplies;
    await store.put(session);
    // replies keeps the prelude first: a channel that sends only at the end (WhatsApp) still sends it.
    return { status: "ok", replies: [...preludeReplies, ...result.replies], quickReplies: result.quickReplies, actions: executed, session };
  });
}

async function preludeOf(deps, input) {
  if (typeof deps.brain?.prelude !== "function") return [];
  try {
    const out = await withTimeout(Promise.resolve(deps.brain.prelude(input)), PRELUDE_TIMEOUT_MS);
    return Array.isArray(out) ? out.filter((t) => typeof t === "string" && t.trim()).slice(0, 1) : [];
  } catch (err) {
    deps.log?.("brain_prelude_error", { conversationId: logId(input.conversationId), error: describeError(err) });
    return [];
  }
}

// The owner wrote in the conversation (WhatsApp echo, owner command, web owner panel).
// From now on the bot stays quiet in this conversation until released or the hold expires.
// Takes only the write queue: it lands at once, even in the middle of a customer turn.
export async function handleOwnerMessage(deps, { conversationId, channel, text, messageId, at }) {
  const { store, clock = () => new Date() } = deps;
  return locksFor(store).write(conversationId, async () => {
    at = at || clock().toISOString();
    if (await store.seenBefore(channel + ":owner", messageId)) return { status: "duplicate" };
    let session = await store.get(conversationId);
    if (!session) session = newSession({ id: conversationId, channel, at });
    if (text != null) appendMessage(session, { role: "owner", text, at, id: messageId });
    session.mode = "owner";
    session.ownerLastAt = at;
    session.ownerEpoch = (session.ownerEpoch || 0) + 1;
    session.quickReplies = [];
    session.updatedAt = at;
    if (session.personWait?.status === "waiting") session.personWait = { ...session.personWait, status: "taken", takenAt: at };
    await store.put(session);
    return { status: "owner_active", session };
  });
}

// Coexistence (WhatsApp Business app + Cloud API on the same number): past messages can be imported.
// They land in the history, marked imported. If the owner wrote in any of them, the conversation counts
// as "owner wrote": the bot does not barge into conversations the owner already holds.
// messages = [{ role: "customer" | "owner", text, at, id? }], oldest first. Runs once per conversation.
export async function importHistory(deps, { conversationId, channel, messages = [] }) {
  const { store, clock = () => new Date() } = deps;
  return locksFor(store).write(conversationId, async () => {
    let session = await store.get(conversationId);
    if (session?.historyImportedAt) return { status: "already_imported", session };
    if (!session) session = newSession({ id: conversationId, channel, at: messages[0]?.at || clock().toISOString() });
    const past = messages.filter((m) => m && ["customer", "owner"].includes(m.role) && typeof m.text === "string");
    // Appended, never renumbered: seq stays monotonic for the web poll.
    for (const m of past) appendMessage(session, { role: m.role, text: m.role === "customer" ? redact(m.text) : m.text, at: m.at, id: m.id, imported: true });
    const ownerLines = past.filter((m) => m.role === "owner");
    if (ownerLines.length) {
      session.mode = "owner";
      session.ownerLastAt = ownerLines.at(-1).at || clock().toISOString();
      session.ownerEpoch = (session.ownerEpoch || 0) + 1;
      session.quickReplies = [];
    }
    session.historyImportedAt = clock().toISOString();
    await store.put(session);
    return { status: ownerLines.length ? "owner_active" : "imported", imported: past.length, session };
  });
}

// The waits for a person whose deadline passed (person-wait.mjs). Run by startPersonWaitTimer, every 15 s.
// For each expired wait with no owner move, the brain gives its "could not reach anyone" text, the bot says it,
// the handoff is cleared (mode bot) and the bot keeps serving. A wait the owner took (owner message, #assumir,
// panel) ends with no text. Takes the turn queue, so it never lands in the middle of a customer turn.
// deps.deliverBotMessage(session, replies, quickReplies) sends the text on WhatsApp.
export async function expirePersonWaits(deps) {
  const { store, clock = () => new Date() } = deps;
  const now = clock();
  const due = (await store.list()).filter((s) => ["expired", "taken"].includes(personWaitDue(s, now)));
  const { turn, write } = locksFor(store);
  const results = await Promise.all(due.map((dueSession) => turn(dueSession.id, () => write(dueSession.id, async () => {
    const session = await store.get(dueSession.id);
    const checkedAt = clock();
    const dueNow = personWaitDue(session, checkedAt);
    if (dueNow === "taken") {
      session.personWait = { ...session.personWait, status: "taken", takenAt: session.personWait.takenAt || session.ownerLastAt || checkedAt.toISOString() };
      await store.put(session);
      return { conversationId: dueSession.id, status: "taken" };
    }
    if (dueNow !== "expired") return { conversationId: dueSession.id, status: dueNow };
    const out = typeof deps.brain?.personTimeout === "function" ? await deps.brain.personTimeout(session.brainState ?? null) : null;
    session.personWait = { ...session.personWait, status: "unavailable", expiredAt: checkedAt.toISOString() };
    if (out?.status !== "sent") {
      await store.put(session);
      deps.log?.("person_wait_expired", { conversationId: logId(dueSession.id), status: out?.status || "not_supported" });
      return { conversationId: dueSession.id, status: out?.status || "not_supported" };
    }
    appendMessage(session, { role: "bot", text: out.text, at: checkedAt.toISOString() });
    session.brainState = out.state;
    session.handoff = null;
    session.mode = "bot";
    session.quickReplies = normalizeQuickReplies(out.quick_replies);
    await store.put(session);
    deps.log?.("person_wait_expired", { conversationId: logId(dueSession.id), status: "sent" });
    return { conversationId: dueSession.id, status: "sent", text: out.text, quickReplies: session.quickReplies, session };
  }))));
  for (const r of results) {
    if (r.status !== "sent" || typeof deps.deliverBotMessage !== "function") continue;
    try { await deps.deliverBotMessage(r.session, [r.text], r.quickReplies); }
    catch (err) { deps.log?.("person_wait_send_error", { conversationId: logId(r.conversationId), error: describeError(err) }); }
  }
  return results.map(({ session, ...r }) => r);
}

// Starts the timer of expirePersonWaits. Returns stop(). unref'd: it never keeps a process alive on its own.
export function startPersonWaitTimer(deps, { everyMs = PERSON_WAIT_TICK_MS } = {}) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await expirePersonWaits(deps); } catch (err) { deps.log?.("person_wait_timer_error", { error: describeError(err) }); }
    finally { running = false; }
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function takeOver(deps, conversationId) {
  return handleOwnerMessage(deps, { conversationId, channel: "control", text: null, messageId: null });
}

export async function releaseToBot(deps, conversationId) {
  const { store, clock = () => new Date() } = deps;
  return locksFor(store).write(conversationId, async () => {
    const session = await store.get(conversationId);
    if (!session) return { status: "not_found" };
    session.mode = "bot";
    session.handoff = null;
    session.personWait = null; // a new ask for a person starts a new wait
    session.ownerLastAt = null;
    session.releasedAt = clock().toISOString();
    session.ownerEpoch = (session.ownerEpoch || 0) + 1;
    session.updatedAt = clock().toISOString();
    await store.put(session);
    return { status: "released", session };
  });
}

export function ownerHolds(session, now, holdHours = DEFAULT_OWNER_HOLD_H) {
  if (session.mode !== "owner") return false;
  if (!session.ownerLastAt || !Number.isFinite(holdHours)) return true;
  return now.getTime() - Date.parse(session.ownerLastAt) < holdHours * 3600 * 1000;
}

async function runActions(deps, session, actions, at) {
  const done = [];
  for (const a of actions) {
    if (a.type === "handoff_to_human") {
      const first = session.mode === "bot" || !session.handoff;
      const prev = session.handoff;
      const reason = a.reason || "unspecified";
      const urgent = Boolean(a.urgent) || URGENT_REASONS.includes(reason);
      // A new urgent reason (legal threat, life risk) always reaches the owner, even inside a pending handoff.
      const escalate = !first && reason !== prev.reason && URGENT_REASONS.includes(reason);
      session.handoff = {
        at: first ? at : prev.at,
        reason,
        reasons: [...new Set([...(prev?.reasons || (prev ? [prev.reason] : [])), reason])],
        summary: a.summary || session.summary,
        urgent: urgent || Boolean(prev?.urgent && !first),
        notified: first || escalate ? false : Boolean(prev.notified),
      };
      session.mode = "handoff_pending";
      // An ask for a person waits for the owner (a.wait_ms). The channel keeps the deadline and the current owner
      // epoch. An owner move after this (message, #assumir, panel) ends the wait with the owner. If none comes,
      // expirePersonWaits asks the brain for its "could not reach anyone" text when the deadline passes.
      const waitMs = Number(a.wait_ms) > 0 ? Number(a.wait_ms) : 0;
      if (waitMs) session.personWait = { status: "waiting", at, deadline: new Date(Date.parse(at) + waitMs).toISOString(), epoch: session.ownerEpoch || 0 };
      // Notify once per handoff. A repeated handoff in the same pending period does not spam the owner.
      if (!session.handoff.notified) {
        try {
          await deps.notifier?.handoff({ session, reason, summary: session.handoff.summary, urgent, waitMin: waitMs ? Math.round(waitMs / 60000) : 0 });
          session.handoff.notified = true;
        } catch (err) {
          deps.log?.("notify_error", { conversationId: logId(session.id), error: describeError(err) });
        }
      }
      done.push({ type: a.type, reason, notified: session.handoff.notified, repeated: !first, escalated: escalate });
    } else if (a.type === "register_interest") {
      const item = { product: a.product || "unknown", contact: a.contact || null, at };
      if (!session.interests.some((i) => i.product === item.product)) {
        session.interests.push(item);
        try { await deps.notifier?.interest({ session, ...item }); } catch (err) {
          deps.log?.("notify_error", { conversationId: logId(session.id), error: describeError(err) });
        }
      }
      done.push({ type: a.type, product: item.product });
    } else if (a.type === "opt_out") {
      session.optedOutAt = at; // no proactive message to this person. A new inbound clears it.
      done.push({ type: a.type });
    } else {
      done.push({ type: a.type, ignored: true });
    }
  }
  return done;
}

function sanitizeBrainResult(r) {
  if (!r || typeof r !== "object") throw new Error("brain returned no object");
  const replies = (Array.isArray(r.replies) ? r.replies : [r.reply ?? r.text])
    .filter((t) => typeof t === "string" && t.trim())
    .map((t) => t.trim());
  const actions = Array.isArray(r.actions) ? r.actions.filter((a) => a && typeof a.type === "string") : [];
  // 0 replies is allowed by the contract (e.g. the brain decides to stay quiet), but 0 replies and 0 actions is a failure.
  if (!replies.length && !actions.length) throw new Error("brain returned no reply and no action");
  const quickReplies = normalizeQuickReplies(r.quick_replies ?? r.quickReplies);
  return { replies, actions, summary: typeof r.summary === "string" ? r.summary : null, state: r.state, quickReplies, meta: r.meta || null };
}

// Each button is { id, title }. Max 10 (WhatsApp list limit). The WhatsApp sender cuts long titles (20 chars on
// reply buttons, 24 on list rows). The web shows them whole.
export function normalizeQuickReplies(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const q of list) {
    const title = typeof q === "string" ? q : q?.title;
    if (typeof title !== "string" || !title.trim()) continue;
    const id = (typeof q === "object" && typeof q.id === "string" && q.id) || "qr." + slug(title);
    if (out.some((o) => o.id === id)) continue;
    out.push({ id, title: title.trim() });
    if (out.length === LIMITS.maxQuickReplies) break;
  }
  return out;
}

function slug(t) {
  return t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

function lastCustomerLines(session, n = 5) {
  return session.history.filter((m) => m.role === "customer").slice(-n).map((m) => "- " + m.text).join("\n");
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("brain timeout " + ms + "ms")), ms); })]).finally(() => clearTimeout(timer));
}
