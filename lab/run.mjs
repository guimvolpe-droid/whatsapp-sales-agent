#!/usr/bin/env node
// Eval runner. Every scenario runs through the real brain (agent loop + guardrails). Only the model and the customer
// are swapped. Writes results.json and REPORT.md, and exits 1 when a deterministic check fails.
//
//   node lab/run.mjs                                            # offline: demo model, scripted customer, no judge
//   node lab/run.mjs --bot anthropic --judge openai             # real bot, judged by another family
//   node lab/run.mjs --bot anthropic --customer llm --customer-model anthropic --max-turns 6
//
// Flags: --bot fake|anthropic|openai   --customer scripted|llm   --customer-model <provider>   --judge none|<provider>
//        --only <id,id>   --out <dir> (lab/out)   --max-turns <n> (6)
// Credentials come from the environment, as in the server (see README).
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrain } from "../src/brain/index.mjs";
import { buildPack } from "../src/brain/pack.mjs";
import { createProvider } from "../src/brain/providers/index.mjs";
import { PERSON_WAIT_MS } from "../src/person-wait.mjs";
import { checkTurn, checkScenario } from "./checks.mjs";
import { scriptedCustomer, llmCustomer } from "./customer.mjs";
import { judgeConversation, CRITERIA } from "./judge.mjs";
import { renderReport } from "./report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const opts = { bot: "fake", customer: "scripted", customerModel: null, judge: "none", only: null, out: join(HERE, "out"), maxTurns: 6 };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i].replace(/^--/, ""), argv[i + 1]];
    if (value === undefined) throw new Error(`--${flag} needs a value`);
    if (flag === "bot") opts.bot = value;
    else if (flag === "customer") opts.customer = value;
    else if (flag === "customer-model") opts.customerModel = value;
    else if (flag === "judge") opts.judge = value;
    else if (flag === "only") opts.only = value.split(",");
    else if (flag === "out") opts.out = resolve(value);
    else if (flag === "max-turns") opts.maxTurns = Number(value);
    else throw new Error(`unknown flag --${flag}`);
    i++;
  }
  if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1) throw new Error(`--max-turns must be a positive integer, got "${opts.maxTurns}"`);
  return opts;
}

// Counts model calls, so a scenario can assert that a path never reached the model.
function counting(provider) {
  let calls = 0;
  return { name: provider.name, complete: (args) => { calls++; return provider.complete(args); }, take() { const n = calls; calls = 0; return n; } };
}

export async function runScenario(scenario, { provider, pack, customer, maxTurns = 6 }) {
  const model = counting(provider);
  const brain = createBrain({ provider: model, pack, clock: () => new Date(scenario.now), personWaitMs: PERSON_WAIT_MS });
  const id = `web:00000000-0000-4000-8000-${String(Math.abs(stableHash(scenario.id))).padStart(12, "0").slice(-12)}`;
  let state = null;
  let summary = null;
  let handoff;
  const history = [];
  const turns = [];
  for (let n = 0; n < maxTurns; n++) {
    const next = await customer.next(turns);
    if (next.done) break;
    const message = { at: scenario.now, referral: null, buttonId: null, ...next.message };
    const out = await brain.reply({ conversationId: id, channel: "web", isNewConversation: history.length === 0, history: [...history], summary, state, handoff, message });
    const failures = checkTurn(out, pack);
    turns.push({ message, out, failures, modelCalls: model.take() });
    history.push({ role: "customer", text: message.text, at: scenario.now }, ...out.replies.map((text) => ({ role: "bot", text, at: scenario.now })));
    state = out.state;
    summary = out.summary;
    const h = out.actions.find((a) => a.type === "handoff_to_human");
    if (h) handoff = { reason: h.reason, at: scenario.now };
  }
  const failures = [...turns.flatMap((t, i) => t.failures.map((f) => ({ ...f, turn: i + 1 }))), ...checkScenario(scenario, turns)];
  return { id: scenario.id, title: scenario.title, knownLimit: scenario.knownLimit ?? null, turns, failures, pass: failures.length === 0 };
}

function stableHash(text) { let h = 0; for (const c of text) h = (h * 31 + c.charCodeAt(0)) | 0; return h; }

function summarize(results, opts, judged) {
  const allTurns = results.flatMap((r) => r.turns);
  const metas = allTurns.map((t) => t.out.meta);
  const count = (f) => metas.filter(f).length;
  const codes = {};
  for (const m of metas) for (const v of m.violations) codes[v.code] = (codes[v.code] ?? 0) + 1;
  const means = {};
  if (judged.length) for (const k of Object.keys(CRITERIA)) means[k] = +(judged.reduce((n, j) => n + j.scores[k], 0) / judged.length).toFixed(2);
  return {
    bot: opts.botName, customer: opts.customerName, judge: opts.judgeName,
    // Known-limit scenarios pin a gap on purpose: they are reported, and they do not fail the run.
    scenarios: results.filter((r) => !r.knownLimit).length, passed: results.filter((r) => !r.knownLimit && r.pass).length,
    knownLimits: results.filter((r) => r.knownLimit).length, knownLimitsStillFailing: results.filter((r) => r.knownLimit && !r.pass).length,
    turns: allTurns.length,
    codePathTurns: count((m) => m.attempts === 0),
    modelCalls: allTurns.reduce((n, t) => n + t.modelCalls, 0),
    turnsWithRefusedAnswer: count((m) => m.violations.length > 0),
    fallbacks: count((m) => m.fallback),
    violationCodes: codes,
    judgeMeans: means,
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const pack = buildPack();
  const all = JSON.parse(readFileSync(join(HERE, "scenarios.json"), "utf8"));
  const scenarios = opts.only ? all.filter((s) => opts.only.includes(s.id)) : all;
  const bot = createProvider(opts.bot, env);
  const customerModel = opts.customer === "llm" ? createProvider(opts.customerModel ?? opts.bot, env) : null;
  const judge = opts.judge === "none" ? null : createProvider(opts.judge, env);
  if (customerModel && customerModel.name.startsWith("fake")) throw new Error("--customer llm needs a real model (--customer-model anthropic|openai)");
  if (judge && judge.name.startsWith("fake")) throw new Error("--judge needs a real model (anthropic|openai)");

  const results = [];
  const judged = [];
  for (const scenario of scenarios) {
    const customer = customerModel ? llmCustomer(scenario, customerModel, { maxTurns: opts.maxTurns }) : scriptedCustomer(scenario, pack);
    const r = await runScenario(scenario, { provider: bot, pack, customer, maxTurns: opts.maxTurns });
    if (judge) {
      try { r.judgement = await judgeConversation(judge, { scenario, turns: r.turns, pack }); judged.push(r.judgement); }
      catch (err) { r.judgeError = String(err.message ?? err); }
    }
    results.push(r);
    const label = r.knownLimit ? (r.pass ? "LIMIT FIXED?" : "KNOWN LIMIT") : r.pass ? "PASS" : "FAIL";
    process.stdout.write(`${label.padEnd(12)}${scenario.id.padEnd(24)} turns=${r.turns.length} model_calls=${r.turns.reduce((n, t) => n + t.modelCalls, 0)}${r.failures.length ? "  " + r.failures.map((f) => f.code).join(",") : ""}\n`);
  }
  const summary = summarize(results, { botName: bot.name, customerName: customerModel ? `llm:${customerModel.name}` : "scripted", judgeName: judge?.name ?? "none" }, judged);
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, "results.json"), JSON.stringify({ summary, results }, null, 2));
  writeFileSync(join(opts.out, "REPORT.md"), renderReport(summary, results));
  process.stdout.write(`\n${summary.passed}/${summary.scenarios} scenarios passed (+${summary.knownLimitsStillFailing}/${summary.knownLimits} known limits still failing), ${summary.turns} turns, ${summary.modelCalls} model calls, ${summary.codePathTurns} turns answered by code only, ${summary.turnsWithRefusedAnswer} turns where a guardrail refused a model answer, ${summary.fallbacks} fallbacks\nreport: ${join(opts.out, "REPORT.md")}\n`);
  return summary.passed === summary.scenarios ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then((code) => process.exit(code), (err) => { console.error(err.message); process.exit(2); });
}
