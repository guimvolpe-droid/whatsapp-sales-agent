// The business pack: what the brain knows about one business, built from two files in src/business/ (a JSON table
// and a markdown knowledge base). Prices, lead times, the knowledge base and most customer texts live there.
// Known gap: some business-specific pieces are still in code (the quick-reply buttons in buttons.mjs, the
// "vídeos|reels" quantity pattern in guardrails.mjs, a few fixed texts in index.mjs).
//
// The pack is plain JSON-serializable data.
//
// Markers: the model never writes a price, a quantity or a lead time. It writes {{offer.reels-3.price}} and the
// code renders the value from the table. The guardrails then refuse any amount or lead time that is not in the
// table (allowedMoneyCents, allowedBusinessDays).
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { HANDOFF_REASONS, CODE_ONLY_REASONS } from "../contracts.mjs";
import { DEFAULT_HOURS } from "./hours.mjs";

const BUSINESS_DIR = fileURLToPath(new URL("../business/", import.meta.url));
export const DEFAULT_BUSINESS = "estudio-lume";

// 69000 -> "R$ 690", 129000 -> "R$ 1.290", 12345 -> "R$ 123,45"
export function formatBrl(cents) {
  const int = Math.floor(cents / 100);
  const dec = cents % 100;
  const s = String(int).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${s}${dec ? "," + String(dec).padStart(2, "0") : ""}`;
}

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export function buildPack({ business = DEFAULT_BUSINESS, dir = BUSINESS_DIR } = {}) {
  const jsonText = readFileSync(join(dir, `${business}.json`), "utf8");
  const kbRaw = readFileSync(join(dir, `${business}.kb.md`), "utf8");
  const table = JSON.parse(jsonText);

  const markers = {};
  const money = new Set();
  const days = new Set();
  const offers = [];
  const qtyByCents = {}; // package price -> its quantity, for "6 vídeos por R$ 690" style mismatches

  for (const p of table.packages) {
    markers[`offer.${p.id}.name`] = p.name;
    markers[`offer.${p.id}.price`] = formatBrl(p.price_cents);
    markers[`offer.${p.id}.quantity`] = String(p.quantity);
    markers[`offer.${p.id}.max_seconds`] = String(p.max_seconds);
    money.add(p.price_cents);
    qtyByCents[p.price_cents] = p.quantity;
    offers.push({ id: p.id, kind: "package", name: p.name, quantity: p.quantity, max_seconds: p.max_seconds,
      price: formatBrl(p.price_cents), included: p.included });
  }
  for (const s of table.surcharges ?? []) {
    markers[`offer.${s.id}.price`] = formatBrl(s.price_cents);
    money.add(s.price_cents);
    offers.push({ id: s.id, kind: "surcharge", name: s.name, price: `${formatBrl(s.price_cents)} ${s.unit}` });
  }
  const mp = table.monthly_plan;
  if (mp) {
    markers[`offer.${mp.id}.price`] = formatBrl(mp.price_cents);
    markers[`offer.${mp.id}.quantity`] = String(mp.quantity);
    money.add(mp.price_cents);
    offers.push({ id: mp.id, kind: "monthly_plan", name: mp.name, quantity: mp.quantity, max_seconds: mp.max_seconds,
      price: `${formatBrl(mp.price_cents)} ${mp.unit}`, terms: mp.terms });
  }
  for (const l of table.lead_times ?? []) {
    markers[`offer.${l.id}.business_days`] = String(l.business_days);
    days.add(l.business_days);
  }
  offers.push({ id: "lead-times", kind: "lead_times",
    rows: (table.lead_times ?? []).map((l) => `${l.applies_to.join(", ")}: ${l.business_days} dias úteis ${l.counted_from}`) });
  markers["offer.revisions.rounds_per_video"] = String(table.revisions?.rounds_per_video ?? "");
  markers["offer.payment_terms"] = table.payment_terms;
  const hours = { ...DEFAULT_HOURS, ...(table.hours ?? {}) };
  markers["hours.owner"] = hours.label;
  markers["business.name"] = table.business.name;
  markers["business.city"] = table.business.city;

  // The knowledge base keeps its offer markers, so the model learns to write them. Only the business facts render.
  const kbText = kbRaw.replaceAll("{{business.city}}", table.business.city).replaceAll("{{business.name}}", table.business.name);

  return {
    id: table.id,
    version: `${table.version}+${sha(jsonText + kbRaw)}`,
    business: { ...table.business },
    kbText,
    texts: { ...table.texts },
    hours,
    markers,
    allowedMoneyCents: [...money].sort((a, b) => a - b),
    allowedBusinessDays: [...days].sort((a, b) => a - b),
    qtyByCents,
    offers,
    handoffReasons: [...HANDOFF_REASONS],
    codeOnlyReasons: [...CODE_ONLY_REASONS],
    interestProducts: [...table.interest_products],
  };
}
