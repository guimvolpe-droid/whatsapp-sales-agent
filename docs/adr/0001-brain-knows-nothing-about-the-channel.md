# ADR 0001: The brain knows nothing about the channel

## Status

Accepted.

## Context

The same sales conversation runs on two channels today (a web chat and WhatsApp) and
the plan was always to add more. WhatsApp brings its own concerns: webhook retries,
signatures, 24-hour windows, interactive message limits, an owner who answers from
the Business app on the same number. A web chat brings others: polling, a page that
loses the POST answer on a phone network, a forged conversation id.

If the model code sees any of that, every channel change risks the sales behavior, and
the sales behavior cannot be tested without a channel.

## Decision

The brain is a pure async function over a written contract (`src/contracts.mjs`):
`brain.reply(ReplyInput) -> ReplyOutput`. It receives the text, the history, an
opaque state it gave back last turn, and the channel's view of the handoff. It returns
balloons, quick replies, a summary, the new state, and actions (`handoff_to_human`,
`register_interest`, `opt_out`) that the channel executes. Both sides validate against
the contract.

The channel owns everything with a side effect: storage, idempotency, locks,
notifications, sending. The brain owns everything about the conversation: prompts,
tools, guardrails, fixed texts, business hours.

## Consequences

- The brain runs in tests and in the eval lab with no server, no store and no network.
  The eval exercises the exact code that answers customers.
- A new channel is an adapter (normalize, verify, send) over the same core. The
  WhatsApp adapter is about 350 lines and has no business logic.
- The owner's silence guarantee lives in the channel, not in a prompt: when the owner
  holds a conversation the brain is never called (ADR 0003).
- The state is opaque to the channel. A schema change in the brain does not migrate
  the store, but it also means the channel cannot query what the brain knows. The
  rolling summary and the handoff summary are the explicit, readable part.
