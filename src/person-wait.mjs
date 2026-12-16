// What happens when the customer asks for a person. Pure, shared by the brain and the channel.
// No clock, no store, no network: the caller passes `now`.
//
//   1. Every conversation starts with the bot (contracts.mjs shouldBotAnswer).
//   2. The owner can take the conversation at any time: an owner message (WhatsApp Business app echo, owner panel, #assumir command) silences the bot.
//   3. The customer asks for a person: the owner gets a push and the bot waits PERSON_WAIT_MS (5 min by default). The customer
//      hears that the bot is checking who is available.
//   4. Nobody took it in time: the bot says it could not reach anyone now and keeps serving the customer.
//   5. The customer still wants only a person: the bot says a person may get in touch in the next hours, and the
//      conversation goes to the owner (an ordinary handoff, notified once).
//
// The wait state, kept in the brain state (personWait) and mirrored by the channel in the session:
//   null                                  nothing asked yet (or the owner gave the chat back)
//   { status: "waiting", at, deadline }   push sent, waiting for the owner
//   { status: "taken", ..., takenAt }     the owner wrote inside the wait (the channel sets it)
//   { status: "unavailable", at }         the wait ran out, the bot said so and kept going
//   { status: "handed", at }              the customer insisted on a person: ordinary handoff to the owner

export const PERSON_WAIT_MS = 5 * 60 * 1000;
export const PERSON_WAIT_STATUSES = ["waiting", "taken", "unavailable", "handed"];

const iso = (d) => (d instanceof Date ? d : new Date(d)).toISOString();
const isValidWait = (wait) => wait && typeof wait === "object" && PERSON_WAIT_STATUSES.includes(wait.status);

/**
 * The customer asked for a person (button, typed ask, or the model's asked_for_person).
 * @returns {{ step: "start_wait"|"still_waiting"|"only_person", wait: object }}
 *   start_wait     push to the owner, the person_checking text, a handoff with wait_ms
 *   still_waiting  asked again inside the wait: no new push, the person_still_checking text
 *   only_person    the wait already ran out (or was handed): the person_only text and an ordinary handoff
 */
export function personAsk(wait, { now, waitMs = PERSON_WAIT_MS }) {
  const at = iso(now);
  const current = isValidWait(wait) ? wait : null;
  if (current?.status === "waiting" && Date.parse(current.deadline) > Date.parse(at)) return { step: "still_waiting", wait: current };
  if (current && ["waiting", "unavailable", "handed"].includes(current.status)) return { step: "only_person", wait: { status: "handed", at } };
  return { step: "start_wait", wait: { status: "waiting", at, deadline: iso(Date.parse(at) + waitMs) } };
}

/**
 * Channel side, for a session with a wait running.
 * @returns "none" | "pending" | "taken" | "expired"
 *   taken    the owner acted after the push (mode owner, or a new owner epoch): the bot stays quiet, no text
 *   expired  deadline passed and the owner did not act: the bot says it could not reach anyone and goes on
 */
export function personWaitDue(session, now) {
  const wait = session?.personWait;
  if (!isValidWait(wait) || wait.status !== "waiting") return "none";
  if (session.mode === "owner" || (session.ownerEpoch || 0) !== (wait.epoch || 0)) return "taken";
  return Date.parse(iso(now)) >= Date.parse(wait.deadline) ? "expired" : "pending";
}

/** Brain side, when the channel reports the wait ran out. Null when there was no wait running. */
export function personWaitExpired(wait, { now }) {
  if (!isValidWait(wait) || wait.status !== "waiting") return null;
  return { status: "unavailable", at: iso(now) };
}

/**
 * The owner gave the conversation back to the bot (input.handoff === null after a handoff: panel button or #bot).
 * A wait or a hand-over that was running ends: the next ask starts a new wait. "unavailable" stays, because that is
 * the channel clearing the handoff after the timeout, not the owner.
 */
export function personWaitAfterRelease(wait) {
  if (!isValidWait(wait)) return null;
  return wait.status === "unavailable" ? wait : null;
}
