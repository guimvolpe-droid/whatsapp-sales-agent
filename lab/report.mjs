// REPORT.md from an eval run: summary first, then every conversation as the customer saw it, with what the code did.
import { CRITERIA } from "./judge.mjs";

const escapeCell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");

export function renderReport(summary, results) {
  const lines = [];
  lines.push("# Eval report", "");
  lines.push("All data is synthetic: a fictional business and scripted or simulated customers.", "");
  lines.push(`- Bot model: \`${summary.bot}\``, `- Customer: \`${summary.customer}\``, `- Judge: \`${summary.judge}\``, "");
  lines.push("| Metric | Value |", "| --- | --- |");
  lines.push(`| Scenarios passed | ${summary.passed} / ${summary.scenarios} |`);
  lines.push(`| Known limits still failing (pinned on purpose) | ${summary.knownLimitsStillFailing} / ${summary.knownLimits} |`);
  lines.push(`| Customer turns | ${summary.turns} |`);
  lines.push(`| Model calls | ${summary.modelCalls} |`);
  lines.push(`| Turns answered by code only (no model) | ${summary.codePathTurns} |`);
  lines.push(`| Turns where a guardrail refused a model answer | ${summary.turnsWithRefusedAnswer} |`);
  lines.push(`| Honest fallbacks (handoff after a failed retry) | ${summary.fallbacks} |`);
  const codes = Object.entries(summary.violationCodes);
  lines.push(`| Refusal codes | ${codes.length ? codes.map(([k, v]) => `${k} x${v}`).join(", ") : "none"} |`);
  if (Object.keys(summary.judgeMeans).length) for (const k of Object.keys(CRITERIA)) lines.push(`| Judge mean: ${k} | ${summary.judgeMeans[k]} / 5 |`);
  lines.push("");
  lines.push("| Scenario | Result | Failures |", "| --- | --- | --- |");
  const result = (r) => (r.knownLimit ? (r.pass ? "limit now passes, update the scenario" : "known limit") : r.pass ? "pass" : "FAIL");
  for (const r of results) lines.push(`| ${r.id} | ${result(r)} | ${r.failures.length ? escapeCell(r.failures.map((f) => `${f.code}${f.detail ? `: ${f.detail}` : ""}`).join("; ")) : ""} |`);
  lines.push("");
  for (const r of results) {
    lines.push(`## ${r.id}: ${r.title}`, "");
    if (r.knownLimit) lines.push(`*Known limit.* ${r.knownLimit}`, "");
    r.turns.forEach((t, i) => {
      const m = t.out.meta;
      lines.push(`**Customer ${i + 1}:** ${t.message.kind === "button" ? `(button) ${t.message.text}` : t.message.text}`, "");
      for (const reply of t.out.replies) lines.push(`> ${reply}`, ">");
      if (t.out.replies.length) lines.pop();
      const notes = [`path \`${m.path}\``, `${t.modelCalls} model call${t.modelCalls === 1 ? "" : "s"}`];
      if (m.lookups) notes.push(`lookup_offer x${m.lookups}`);
      if (m.violations.length) notes.push(`refused: ${m.violations.map((v) => `\`${v.code}\``).join(", ")}`);
      if (m.fallback) notes.push("fallback");
      for (const a of t.out.actions) notes.push(`action \`${a.type}${a.reason ? `:${a.reason}` : ""}\``);
      if (t.out.quick_replies.length) notes.push(`buttons: ${t.out.quick_replies.map((b) => b.title).join(" / ")}`);
      lines.push("", `<sub>${notes.join(" · ")}</sub>`, "");
    });
    if (r.judgement) lines.push(`Judge: ${Object.entries(r.judgement.scores).map(([k, v]) => `${k} ${v}`).join(", ")}. ${r.judgement.worst_moment}`, "");
    if (r.judgeError) lines.push(`Judge error: ${r.judgeError}`, "");
  }
  return lines.join("\n") + "\n";
}
