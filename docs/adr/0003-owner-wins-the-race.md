# ADR 0003: The owner wins the race, and an ask for a person waits before the bot gives up

## Status

Accepted.

## Context

The business owner answers from the WhatsApp Business app on the same number the bot
uses. A model turn takes seconds. If the owner writes while the bot is thinking, the
customer can get the owner's message followed by a bot answer that ignores it, which
is the fastest way to lose trust in the bot.

A second problem: a customer who asks for a person outside of a staffed moment gets a
"someone will answer" and then nothing.

## Decision

**Owner wins.** The channel uses two in-process queues per conversation. The turn
queue serializes customer turns, and the brain call runs inside it but outside any
write lock. The write queue covers every read-modify-write of the session and is never
held across a brain call. The owner only takes the write queue, so an owner message
lands at once. When the brain returns, the channel re-reads the session: if the owner
wrote, took over or released the chat meanwhile (an epoch counter changed), the bot
answer and its actions are dropped. Once the owner wrote, the bot stays silent in that
conversation until the owner gives it back (`#bot <number>` or the panel).

**Person wait.** An ask for a person notifies the owner (with a push) and starts a
wait, 5 minutes by default. If the owner writes in time the bot stays silent. If not, a
timer makes the bot say it could not reach anyone and keep serving. A second ask hands
the chat over for good. The state machine is a pure module (`src/person-wait.mjs`)
shared by brain and channel.

## Consequences

- Tested directly: a brain call that resolves after the owner wrote has its answer
  dropped, and 30 parallel messages lose no write.
- The locks are in-process. A multi-instance deployment needs the same guarantee from
  shared storage (a row lock, a Durable Object, a queue per conversation). The store
  interface is a KV with TTL, so the swap is local to `session-store.mjs`.
- The person-wait timer polls every 15 s in the dev server. In production it would be
  one delayed job per wait.
