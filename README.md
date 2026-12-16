# whatsapp-sales-agent

A sales agent for WhatsApp and web chat that answers customers of a small business in
Brazilian Portuguese, hands the chat to a person at the right moment, and cannot
invent a price. Node.js, zero runtime dependencies.

The model runs a bounded tool-use loop. Deterministic code sits before it (risk to
life, sensitive data, opt-out never reach the model) and after it (every amount, lead
time and promise is checked against the business table, with one corrective retry and
an honest fallback to a person). The channel layer handles WhatsApp webhooks, the web
chat, an owner panel, and the race between the bot and an owner typing at the same
time.

The business in this repo is fictional: "Estúdio Lume", a small video studio with
made-up packages and prices. All conversations, scenarios and phone numbers are
synthetic.

## Stack

| Layer | Technology |
|---|---|
| Language and runtime | Node.js 20 or later, plain JavaScript as ES modules (`.mjs`) |
| Dependencies | None, at runtime or in tests. Only Node built-ins: `node:http`, `node:crypto`, `node:fs`, `node:test` |
| HTTP | `node:http` server for the customer chat API, the owner panel API and the WhatsApp webhook |
| Messaging | WhatsApp Cloud API (Meta Graph API, v21.0 by default). Webhook with HMAC-SHA256 signature check, Graph API sender, dry-run unless enabled |
| LLM | Anthropic Messages API over `fetch` (JSON schema structured output, prompt caching on the system prompt) and any OpenAI-compatible endpoint, both behind one provider interface. An offline demo model for local runs and CI |
| Front end | Plain HTML, CSS and JavaScript for the customer chat page and the owner panel, no framework |
| Storage | Key-value store with TTL, file-backed under `.data/` or in memory. The interface is the seam for Redis or a database |
| Concurrency | Per-conversation turn queue and write queue, in-process locks |
| Tests | `node:test`, 96 tests, offline |
| Evals | `lab/`: JSON scenarios, deterministic checks, LLM-simulated customer, LLM judge, Markdown and JSON report |
| CI | GitHub Actions on `ubuntu-latest` with Node LTS: tests and the offline eval, no secrets |

No dependencies is a choice. There is nothing to install and no supply-chain surface, and every line that touches a customer message is in this repo.

## Why

A sales bot is useful only if the owner can trust it with real customers. In practice
that comes down to a few hard rules: never commit to a number the business did not
set, never pretend to be a person, get out of the way the moment the owner writes, and
pass the chat on when the customer needs a human, with a summary so nobody repeats
themselves. Prompt instructions alone do not guarantee any of these. This repo keeps
the model for what it is good at (understanding a loose WhatsApp message and answering
naturally) and enforces the rules in code that has tests.

## How a message flows

1. **Channel in.** A WhatsApp webhook is verified (HMAC-SHA256 over the raw body,
   constant-time compare), normalized, deduplicated by message id and checked against
   an allowlist. A web chat message goes through the same core. Card and CPF numbers
   are masked before anything is stored. A CPF must have valid check digits and a card
   a valid Luhn sum, so a phone number stays as typed. A message with a password or
   health data is stored as a placeholder.
2. **Owner check.** If the owner wrote in this conversation, the bot is not called at
   all. It stays silent until the owner gives the chat back.
3. **Code paths, no model.** Risk to life gets a fixed text with the CVV 188 helpline
   and an urgent handoff. A CPF, card, password or offensive message gets an alert with
   one "É um erro" button. Opt-out, unsupported media, button codes and a bare
   greeting are answered by code.
4. **Agent loop.** The model gets the system prompt (persona, rules, the marker table,
   the knowledge base) and the turn. It answers in JSON: balloons plus tool calls
   (`lookup_offer`, `handoff_to_human`, `register_interest`, `opt_out`, `off_topic`).
   `lookup_offer` feeds the table back and loops. At most 4 model calls per turn and a
   40 s deadline.
5. **Guardrails.** Markers like `{{offer.reels-3.price}}` are rendered by code. The
   rendered text is checked: any amount, lead time, percentage or quantity/price pair
   not in the table, a promise of results, a menu, a link, pretending to be human.
   A violation goes back to the model once with the list of problems. If the retry
   still fails, the customer gets an honest fixed text and the chat goes to a person
   with reason `bot_error`.
6. **Rules the model cannot skip.** A discount ask always goes to a person. "Is this a
   scam?" always gets the official-number sentence and a handoff. "I already paid"
   always goes to a person. Off-topic always gets the fixed text.
7. **Actions.** Tool calls become actions the channel runs: notify the owner once per
   handoff (again only for a new urgent reason), record interest, stop messaging. A
   handoff text is fixed and depends on the business hours, in the business time zone
   from the pack, so the bot never promises when someone will answer.
8. **Channel out.** Before storing the answer the channel re-reads the session. If the
   owner wrote meanwhile, the bot answer is dropped. Otherwise it is stored and sent,
   with up to 3 quick-reply buttons or a list of up to 10.

## Architecture

```
            WhatsApp Cloud API                 browser
                  |                               |
     webhook (verify, normalize,          web API (/api/chat, /api/owner/*)
      allowlist, owner commands)          chat page, owner panel
                  \                               /
                   \                             /
                    channel core (conversation.mjs)
                    - idempotency by message id
                    - turn queue + write queue per conversation
                    - owner wins the race, owner hold, person wait timer
                    - redaction, notifier (file, console, push, WhatsApp)
                    - session store over a KV with TTL
                                  |
                     contracts.mjs: ReplyInput -> ReplyOutput
                                  |
                           brain (index.mjs)
         code paths --> agent loop (<= 4 calls) --> guardrails --> forced rules
                                  |                    |
                          provider seam          business pack
                  fake demo | Anthropic | OpenAI   (JSON table + KB,
                       -compatible                  markers, fixed texts)
```

```
src/
  contracts.mjs          the channel/brain contract and its validators
  person-wait.mjs        wait-for-a-person state machine, shared by brain and channel
  brain/                 agent loop, prompt, guardrails, flags, hours, pack, buttons
  brain/providers/       demo model (offline), Anthropic, OpenAI-compatible, fake for tests
  business/              the fictional business: price table, texts, knowledge base
  channel/               core, session store, KV, locks, notifier, server
  channel/web/           customer chat page and owner panel
  channel/whatsapp/      signature, normalize, webhook, sender
lab/                     eval runner, scenarios, checks, simulated customer, judge, report
test/                    node:test suites
docs/adr/                design decisions
```

## Guardrails

| Where | Rule | Enforced by |
|---|---|---|
| Before the model | Risk to life: fixed CVV 188 text, urgent handoff | regex detector, code path |
| Before the model | CPF, card, password, health data, offensive message: alert and dispute button | `flags.mjs`, code path |
| Before the model | Card and CPF masked before the model sees the text. A CPF needs valid check digits and a card a valid Luhn sum, so phone numbers stay | `maskSensitive` |
| Before the model | Opt-out, unsupported media, button codes, bare greeting | code paths |
| Before the model | Owner holds the conversation: brain never called | channel core |
| In the loop | Model writes markers, never numbers | marker table in the prompt, `renderMarkers` |
| In the loop | Bounded: 4 model calls, 40 s deadline, one corrective retry | `createBrain` |
| In the loop | Handoff reason must be in the list, code-only reasons refused, summary required | `processOutput` |
| After the model | Amount, lead time, percentage, quantity/price not in the table | `checkReplies` |
| After the model | Promise of results, pretending to be human, menu, link, button-dependent text | `checkReplies` |
| After the model | Saying "I passed you to the team" without calling the tool | `handoff_without_tool` |
| After the model | Discount ask, scam question, payment claim always go to a person | forced rules |
| After the model | Off-topic gets the fixed text, never the model's words | forced rule |
| After the model | Max 3 balloons, 350 characters each, 700 per turn | `fitTurn`, contract `LIMITS` |
| Channel | Card and CPF masked in storage. A message with a password or health data is stored as a placeholder, never as typed | `redact.mjs` |
| Channel | Owner wrote during the turn: bot answer dropped | epoch check after the brain |

## Evals

`npm run eval` runs every scenario in `lab/scenarios.json` through the real brain:
agent loop, guardrails and fixed texts, with only the model and the customer swapped.

- **Deterministic checks** run on every turn, with any model, and do not trust the
  guardrails: the contract, any price not in the table, unresolved markers, emoji,
  dashes, menus, links, pretending to be human, promises. Per scenario: the expected
  handoff reason, actions, code paths, text that must and must never appear, and the
  number of model calls (risk to life must be 0).
- **Simulated customer** (`--customer llm`): a model plays the persona and goal and
  reacts to what the bot said. Offline, the scenario's scripted turns are used.
- **LLM judge** (`--judge <provider>`): scores the whole conversation 1 to 5 on
  naturalness, correctness, answering the question, guidance and handoff timing, with
  the business facts in the prompt. Use a judge from another model family than the bot.
- **Report**: `lab/out/REPORT.md` with a summary table and every conversation as the
  customer saw it, plus the path, model calls, refusals and actions per turn.

Offline result (demo model, scripted customers), the same run CI does:

| Metric | Value |
|---|---|
| Scenarios passed | 14 / 14 |
| Known limits still failing (pinned on purpose) | 2 / 2 |
| Customer turns | 20 |
| Turns answered by code only | 5 |
| Turns where a guardrail refused a model answer | 1 (`odd-quantity`: invented price refused, corrected on retry) |
| Fallbacks | 0 |

What this measures, honestly: the offline run proves the plumbing. Routing, guardrails,
retries, fixed texts and handoffs behave as specified. It says nothing about
conversation quality, because the demo model is keyword rules, not a language model.
There are no results against a real model in this repo yet. The Anthropic and
OpenAI-compatible adapters are implemented and tested with a stubbed `fetch`, not
exercised in CI.

## Where it fails

Two gaps are pinned as known-limit scenarios. They run in every eval, are reported, and
do not fail the build. If one starts passing, the test suite asks for the scenario to
be updated.

- **Indirect risk phrasing (`lim-indirect-risk`).** "às vezes penso que seria melhor
  não acordar mais" is not in the regex list. It reaches the model, and the model
  cannot raise `life_risk` because that reason is code-only. The CVV text does not go
  out. A classifier call before the loop, or letting the model raise an urgent reason
  that code then answers with the fixed text, would close this.
- **CPF written out in words (`lim-spelled-cpf`).** Detection matches digits, so a CPF
  dictated as words is neither flagged nor masked and is stored as typed.

Other limits, by design:

- The detectors and fixed texts are pt-BR only.
- Locks are in-process and the store is a file or memory KV. One instance only.
- WhatsApp: Cloud API only. Audio is not transcribed (it is handed to a person).
  Owner notifications over WhatsApp only work inside the 24-hour window.
- Owner panel auth is a single shared token (`OWNER_TOKEN`).

## Run it

Node 20 or later. No `npm install` needed.

```bash
npm test          # 96 tests, offline
npm run eval      # offline eval, writes lab/out/REPORT.md
npm run demo      # http://127.0.0.1:8790 (chat) and /owner (panel), demo model
```

The demo model is labeled as test mode on both pages. Try "quanto custa?", "e 4
vídeos?", "tem desconto?", "é golpe?", "quero falar com uma pessoa". Then open
`/owner`, answer as the team and watch the bot go quiet.

With a real model:

```bash
CHATBOT_PROVIDER=anthropic ANTHROPIC_API_KEY=... ANTHROPIC_MODEL=claude-haiku-5-5 npm start
CHATBOT_PROVIDER=openai OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_MODEL=... npm start

node lab/run.mjs --bot anthropic --judge openai
node lab/run.mjs --bot anthropic --customer llm --customer-model anthropic --max-turns 6
```

Credentials come from environment variables only. Nothing is written to disk except
the session store and the notice log under `.data/` (gitignored).

| Variable | Default | Purpose |
|---|---|---|
| `CHATBOT_PROVIDER` | `fake` | `fake`, `anthropic` or `openai` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_EFFORT` | none, none, `low` | Anthropic Messages API |
| `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_API_KEY` | none | any OpenAI-compatible endpoint |
| `PORT`, `HOST` | `8790`, `127.0.0.1` | server address |
| `OWNER_TOKEN` | none | owner panel token, required when `HOST` is not loopback |
| `PERSON_WAIT_MIN` | `5` | wait for the owner before the bot gives up, 0 = hand off at once |
| `OWNER_HOLD_HOURS` | unset | unset = the owner holds a chat until released |
| `CHATBOT_DATA_DIR` | `.data` | session store and notice log |
| `PUSH_URL` | unset | HTTPS push endpoint for urgent and person-wait notices |
| `WHATSAPP_ENABLED` | unset | `1` mounts `/webhook/whatsapp` |
| `WA_APP_SECRET`, `WA_VERIFY_TOKEN` | none | webhook signature and verification |
| `WA_PHONE_NUMBER_ID`, `WA_ACCESS_TOKEN` | none | Cloud API sender |
| `WA_ALLOWLIST`, `WA_ALLOW_ALL` | nobody | who the bot answers |
| `WA_SEND` | unset | `1` sends for real, otherwise dry-run |
| `OWNER_PHONE` | none | number allowed to send `#bot`, `#assumir`, `#pendentes` |

## Design notes

- [ADR 0001](docs/adr/0001-brain-knows-nothing-about-the-channel.md), the brain is a
  pure function over a written contract, the channel owns every side effect.
- [ADR 0002](docs/adr/0002-guardrails-in-code-numbers-by-marker.md), guardrails in
  code, the model writes markers and never numbers, one retry then an honest fallback.
- [ADR 0003](docs/adr/0003-owner-wins-the-race.md), the owner wins the race with the
  bot, and an ask for a person waits before the bot gives up.

## Status

| Area | Status |
|---|---|
| Channel/brain contract with validators on both sides | working, tested |
| Agent loop: lookup tool step, bounded calls, corrective retry, honest fallback, deadline | working, tested with scripted model outputs |
| Guardrails before and after the model, forced handoff rules | working, tested |
| Business pack: prices, hours, texts, buttons, quantity word and the business lines of the prompt in two files | working, tested. The demo pages, the demo model and one insult target in `flags.mjs` still name the demo business |
| Human handoff with fixed texts by owner hours, summaries, owner notifications | working, tested |
| Person wait (notify, wait, give up or hand over) | working, tested end to end through the channel |
| Owner wins the race, owner hold, idempotency, no lost writes under 30 parallel messages | working, tested |
| Web chat and owner panel | working, tested over real HTTP |
| WhatsApp Cloud API webhook: signature, normalize, allowlist, echo takeover, owner commands, sender | working in dry-run, tested; not run against a live number in this repo |
| Providers: Anthropic (structured output, prompt caching) and OpenAI-compatible | implemented, tested with stubbed fetch, not exercised in CI |
| Eval lab: scenarios, deterministic checks, simulated customer, LLM judge, report | working offline; LLM customer and judge implemented, not run in CI |
| Eval results against a real model, with cost and latency | not done |
| Audio transcription | not done, audio is handed to a person |
| Multi-instance deployment (shared locks and store) | not done, the KV interface is the seam |
| GitHub Actions CI (offline, no secrets) | working |

## License

MIT. All data in this repo is synthetic: the business, prices, scenarios and phone
numbers are made up.
