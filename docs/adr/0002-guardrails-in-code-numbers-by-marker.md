# ADR 0002: Guardrails in code, and the model never writes a number

## Status

Accepted.

## Context

A sales bot that invents a price, a deadline or a discount creates a commitment the
business did not make. Prompt instructions reduce this but do not remove it, and a
prompt cannot be unit-tested. Some cases must not depend on the model at all: a
message that signals risk to life, a CPF or card number, an opt-out.

## Decision

Three layers, all deterministic:

1. **Before the model.** Code paths answer with fixed texts and never call the model:
   risk to life (CVV 188 and an urgent handoff), sensitive data or offensive content
   (an alert with a single "É um erro" button), opt-out, unsupported media, button
   codes, a bare greeting. Card and CPF numbers are masked before any model call.
2. **The model writes markers, code writes values.** The model says
   `{{offer.reels-3.price}}`; the code renders `R$ 690` from the business file. Any
   amount, lead time, percentage or quantity/price pair in the rendered text that is
   not in the table is a violation.
3. **After the model.** Every answer is checked (amounts, lead times, promises of
   results, pretending to be human, menus, links, length, tool use). A violation goes
   back to the model once, with the list of what was wrong. If the retry still fails,
   the customer gets an honest fixed text and the owner gets the chat with reason
   `bot_error`. Some rules are applied by code whatever the model did: a discount ask
   is always a handoff, "is this a scam?" always gets the official-number sentence, a
   payment claim always goes to a person.

Handoff texts are fixed and chosen by code from the reason and the owner's hours, in
the business time zone, so the bot never promises when a person will answer.

## Consequences

- The worst case of a misbehaving model is a fallback to a person, not a wrong price.
  The eval scenario `odd-quantity` shows the invented price being refused and
  corrected.
- The loop is bounded: at most 4 model calls per turn (lookups plus one corrective
  retry) and a 40 s turn deadline.
- Regex detectors are pt-BR specific and miss paraphrases. Two of the misses are
  pinned as known-limit scenarios in the eval instead of being hidden.
- Code-only handoff reasons (`life_risk`, `bot_error`, ...) cannot be chosen by the
  model. That keeps the urgent path deterministic, and it is also why an indirect
  risk phrasing the regex misses cannot be escalated by the model as `life_risk`.
