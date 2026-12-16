// Person wait: an ask for a person notifies the owner and waits. If the owner writes in time, the bot goes silent.
// If not, the bot says it could not reach anyone and keeps serving. A second ask hands the chat over for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { personAsk, personWaitDue, personWaitExpired, personWaitAfterRelease, PERSON_WAIT_MS } from "../src/person-wait.mjs";
import { createBrain } from "../src/brain/index.mjs";
import { buildPack } from "../src/brain/pack.mjs";
import { createFakeProvider, out } from "../src/brain/providers/fake.mjs";
import { memoryKV } from "../src/channel/kv.mjs";
import { createSessionStore } from "../src/channel/session-store.mjs";
import { createNotifier } from "../src/channel/notifier.mjs";
import { handleCustomerMessage, handleOwnerMessage, expirePersonWaits } from "../src/channel/conversation.mjs";

const pack = buildPack();
const T0 = new Date("2026-12-08T14:00:00Z");
const plus = (ms) => new Date(T0.getTime() + ms);

test("personAsk: start, still waiting, then only a person", () => {
  const a = personAsk(null, { now: T0 });
  assert.equal(a.step, "start_wait");
  assert.equal(Date.parse(a.wait.deadline) - T0.getTime(), PERSON_WAIT_MS);
  assert.equal(personAsk(a.wait, { now: plus(60_000) }).step, "still_waiting");
  assert.equal(personAsk(a.wait, { now: plus(PERSON_WAIT_MS + 1) }).step, "only_person");
  assert.equal(personAsk({ status: "unavailable", at: T0.toISOString() }, { now: T0 }).step, "only_person");
});

test("personWaitDue: pending, expired, or taken by the owner", () => {
  const { wait } = personAsk(null, { now: T0 });
  assert.equal(personWaitDue({ mode: "handoff_pending", personWait: wait }, plus(1000)), "pending");
  assert.equal(personWaitDue({ mode: "handoff_pending", personWait: wait }, plus(PERSON_WAIT_MS)), "expired");
  assert.equal(personWaitDue({ mode: "owner", personWait: wait }, plus(1000)), "taken");
  assert.equal(personWaitDue({ mode: "bot", personWait: null }, T0), "none");
  assert.deepEqual(personWaitExpired(wait, { now: plus(PERSON_WAIT_MS) }).status, "unavailable");
  assert.equal(personWaitAfterRelease(wait), null);
});

function channel() {
  let now = T0;
  const notices = [];
  const provider = createFakeProvider(() => out([], [{ name: "handoff_to_human", args: { reason: "asked_for_person", summary: "quer falar com uma pessoa" } }]));
  const brain = createBrain({ provider, pack, clock: () => now, personWaitMs: PERSON_WAIT_MS });
  const deps = { store: createSessionStore(memoryKV()), brain, notifier: createNotifier([async (e) => notices.push(e)]), clock: () => now, log: () => {} };
  return { deps, notices, setNow: (d) => (now = d) };
}
const id = "web:00000000-0000-4000-8000-0000000000aa";
const msg = (text, messageId) => ({ conversationId: id, channel: "web", text, messageId });

test("channel: the owner does not act in time, the bot says so and goes back to serving", async () => {
  const { deps, notices, setNow } = channel();
  const first = await handleCustomerMessage(deps, msg("quero falar com uma pessoa", "msg-1"));
  assert.match(first.replies.at(-1), /5 minutos/);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].push, true, "the owner's phone rings");
  setNow(plus(PERSON_WAIT_MS + 1000));
  const [r] = await expirePersonWaits(deps);
  assert.equal(r.status, "sent");
  assert.equal(r.text, pack.texts.person_unavailable);
  const s = await deps.store.get(id);
  assert.equal(s.mode, "bot");
  assert.equal(s.history.at(-1).text, pack.texts.person_unavailable);
  // A second ask is a handoff for good, with no new wait.
  const again = await handleCustomerMessage(deps, msg("quero falar com uma pessoa", "msg-2"));
  assert.equal(again.replies.at(-1), pack.texts.person_only);
});

test("channel: the owner writes inside the wait, the bot stays silent and no timeout text goes out", async () => {
  const { deps, setNow } = channel();
  await handleCustomerMessage(deps, msg("quero falar com uma pessoa", "msg-1"));
  setNow(plus(60_000));
  await handleOwnerMessage(deps, { conversationId: id, channel: "web", text: "Oi, aqui é da equipe.", messageId: "o1" });
  setNow(plus(PERSON_WAIT_MS + 1000));
  assert.deepEqual(await expirePersonWaits(deps), [], "the owner's message already closed the wait");
  const s = await deps.store.get(id);
  assert.equal(s.mode, "owner");
  assert.equal(s.personWait.status, "taken");
  assert.ok(!s.history.some((h) => h.text === pack.texts.person_unavailable));
  const later = await handleCustomerMessage(deps, msg("oi?", "msg-2"));
  assert.equal(later.status, "owner_active");
});
