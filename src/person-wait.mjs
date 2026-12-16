// What happens when the customer asks for a person. Pure, shared by the brain and the channel.
// No clock, no store, no network: the caller passes `now`.
//
//   1. Every conversation starts with the bot (contracts.mjs shouldBotAnswer).
//   2. The owner can take the conversation at any time: an owner message (WhatsApp Business app echo, owner panel, #assumir command) silences the bot.
//   3. The customer asks for a person: the owner gets a push and the bot waits PERSON_WAIT_MS (5 min by default). The customer
//      hears that the bot is checking who is available.
//   4. Nobody took it in 5 min: the bot says it could not reach anyone now and keeps serving the customer.
//   5. The customer still wants only a person: the bot says a person may get in touch in the next hours, and the
//      conversation goes to the owner (an ordinary handoff, notified once).
//
// pw (person wait), kept in the brain state and mirrored by the channel in the session:
//   null                                  nothing asked yet (or the owner gave the chat back)
//   { status: "waiting", at, deadline }   push sent, waiting for the owner
//   { status: "taken", at }               the owner wrote inside the wait (the channel sets it)
//   { status: "unavailable", at }         the wait ran out, the bot said so and kept going
//   { status: "handed", at }              the customer insisted on a person: ordinary handoff to the owner

export const PERSON_WAIT_MS = 5 * 60 * 1000;
export const PERSON_WAIT_STATUSES = ["waiting", "taken", "unavailable", "handed"];

const iso = (d) => (d instanceof Date ? d : new Date(d)).toISOString();
const valid = (pw) => pw && typeof pw === "object" && PERSON_WAIT_STATUSES.includes(pw.status);

/**
 * The customer asked for a person (button, typed ask, or the model's asked_for_person).
 * @returns {{ step: "start_wait"|"still_waiting"|"only_person", pw: object }}
 *   start_wait     push to the owner + "vou ver se tem alguém" text, handoff with wait_ms
 *   still_waiting  asked again inside the wait: no new push, "ainda estou vendo" text
 *   only_person    the wait already ran out (or was handed): the "só com uma pessoa" text and an ordinary handoff
 */
export function personAsk(pw, { now, waitMs = PERSON_WAIT_MS }) {
  const at = iso(now);
  const cur = valid(pw) ? pw : null;
  if (cur?.status === "waiting" && Date.parse(cur.deadline) > Date.parse(at)) return { step: "still_waiting", pw: cur };
  if (cur && ["waiting", "unavailable", "handed"].includes(cur.status)) return { step: "only_person", pw: { status: "handed", at } };
  return { step: "start_wait", pw: { status: "waiting", at, deadline: iso(Date.parse(at) + waitMs) } };
}

/**
 * Channel side, for a session with a wait running.
 * @returns "none" | "pending" | "taken" | "expired"
 *   taken    the owner acted after the push (mode owner, or a new owner epoch): the bot stays quiet, no text
 *   expired  deadline passed and the owner did not act: the bot says it could not reach anyone and goes on
 */
export function personWaitDue(session, now) {
  const pw = session?.personWait;
  if (!valid(pw) || pw.status !== "waiting") return "none";
  if (session.mode === "owner" || (session.ownerEpoch || 0) !== (pw.epoch || 0)) return "taken";
  return Date.parse(iso(now)) >= Date.parse(pw.deadline) ? "expired" : "pending";
}

/** Brain side, when the channel reports the wait ran out. Null when there was no wait running. */
export function personWaitExpired(pw, { now }) {
  if (!valid(pw) || pw.status !== "waiting") return null;
  return { status: "unavailable", at: iso(now) };
}

/**
 * The owner gave the conversation back to the bot (input.handoff === null after a handoff: panel button or #bot).
 * A wait or a hand-over that was running ends: the next ask starts a new wait. "unavailable" stays, because that is
 * the channel clearing the handoff after the timeout, not the owner.
 */
export function personWaitAfterRelease(pw) {
  if (!valid(pw)) return null;
  return pw.status === "unavailable" ? pw : null;
}
