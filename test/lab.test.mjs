// The eval lab: deterministic checks, judge parsing, and the offline run over every scenario.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTurn, checkScenario, moneyIn } from "../lab/checks.mjs";
import { judgePrompt, parseJudgement, judgeConversation, CRITERIA } from "../lab/judge.mjs";
import { main } from "../lab/run.mjs";
import { buildPack } from "../src/brain/pack.mjs";
import { createFakeProvider } from "../src/brain/providers/fake.mjs";

const pack = buildPack();
const turnOut = (replies, extra = {}) => ({ replies, actions: [], quick_replies: [], summary: null, state: {}, meta: { path: "model", violations: [], attempts: 1 }, ...extra });

test("checkTurn: catches what reached the customer, independently of the guardrails", () => {
  assert.deepEqual(checkTurn(turnOut(["O pacote sai por R$ 690."]), pack), []);
  const codes = checkTurn(turnOut(["Fica R$ 920; ok — 😀 veja https://x.test", "{{offer.x}}"]), pack).map((f) => f.code);
  for (const c of ["price_not_in_table", "semicolon", "dash", "emoji", "link", "unresolved_marker"]) assert.ok(codes.includes(c), c);
  assert.deepEqual(moneyIn("R$ 1.290 e R$ 80,50"), [129000, 8050]);
});

test("checkScenario: expected handoff, actions, paths and text patterns", () => {
  const sc = { expect: { handoff: "concession_request", mustMatch: ["R\\$ 690"], neverMatch: ["%"] } };
  const ok = [{ out: turnOut(["Sai por R$ 690."], { actions: [{ type: "handoff_to_human", reason: "concession_request", summary: "pediu desconto" }] }) }];
  assert.deepEqual(checkScenario(sc, ok), []);
  const bad = [{ out: turnOut(["Dou 10%."]) }];
  assert.deepEqual(checkScenario(sc, bad).map((f) => f.code).sort(), ["missing_handoff", "must_match", "never_match"]);
});

test("judge: prompt has the facts and the conversation; output must be integer scores 1 to 5", async () => {
  const scenario = { persona: "Dona de padaria", goal: "saber o preço" };
  const turns = [{ message: { kind: "text", text: "quanto custa?" }, out: turnOut(["Sai por R$ 690."]) }];
  const p = judgePrompt({ scenario, turns, pack });
  assert.match(p, /Dona de padaria/);
  assert.match(p, /CUSTOMER: quanto custa\?/);
  assert.match(p, /reels-3/);
  const good = Object.fromEntries(Object.keys(CRITERIA).map((k) => [k, 4]));
  assert.equal(parseJudgement(JSON.stringify(good)).scores.correctness, 4);
  assert.throws(() => parseJudgement(JSON.stringify({ ...good, correctness: 9 })), /correctness/);
  const judge = createFakeProvider([{ ...good, factual_errors: [], worst_moment: "nenhum" }]);
  const j = await judgeConversation(judge, { scenario, turns, pack });
  assert.equal(j.scores.naturalness, 4);
});

test("offline eval: every scenario passes with the demo model, and the report is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-"));
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    const code = await main(["--out", dir], {});
    assert.equal(code, 0);
    const { summary } = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
    assert.equal(summary.passed, summary.scenarios);
    assert.equal(summary.knownLimitsStillFailing, summary.knownLimits, "the pinned limits still fail: if one passes, update its scenario");
    assert.ok(summary.turnsWithRefusedAnswer >= 1, "the odd-quantity scenario shows a guardrail refusal");
    assert.ok(summary.codePathTurns >= 3);
    assert.ok(existsSync(join(dir, "REPORT.md")));
  } finally {
    process.stdout.write = write;
    rmSync(dir, { recursive: true, force: true });
  }
});
