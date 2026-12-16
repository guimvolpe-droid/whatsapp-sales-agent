// The business pack: what the brain knows about one business, built from two files in src/business/ (a JSON table
// and a markdown knowledge base). Prices, lead times, hours, the knowledge base, the customer texts, the quick-reply
// buttons, the quantity word ("vídeos", "reels") and the business lines of the prompt live there. Another business
// is another pair of files. The code keeps what is the same for any business that sells in pt-BR on WhatsApp: the
// guardrails, the alerts, the clock wording in hours.mjs and the owner-facing summaries. Still written for this
// business: "esse estudio" in the insult targets of flags.mjs, the offline demo model (providers/demo-model.mjs) and
// the title and opening message of the two demo pages in channel/web.
//
// The pack is plain JSON-serializable data. Patterns are kept as strings and compiled where they are used.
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

// Buttons the code itself offers or reads, so every pack must have them.
const SYSTEM_BUTTONS = ["qr.person", "qr.only-person", "qr.flag-dispute"];
function buildButtons(table) {
  const buttons = {};
  for (const [id, b] of Object.entries(table ?? {})) {
    buttons[id] = { title: b.title, ...(b.ask ? { ask: b.ask } : {}), ...(b.code ? { code: b.code } : {}), coveredWhen: [...(b.covered_when ?? [])] };
  }
  for (const id of SYSTEM_BUTTONS) if (!buttons[id]) throw new Error(`business pack: button ${id} is missing`);
  return buttons;
}

const shortHash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export function buildPack({ business = DEFAULT_BUSINESS, dir = BUSINESS_DIR } = {}) {
  const jsonText = readFileSync(join(dir, `${business}.json`), "utf8");
  const kbRaw = readFileSync(join(dir, `${business}.kb.md`), "utf8");
  const table = JSON.parse(jsonText);

  const markers = {};
  const money = new Set();
  const days = new Set();
  const offers = [];
  const qtyByCents = {}; // package price -> its quantity, for "6 vídeos por R$ 690" style mismatches

  for (const pkg of table.packages) {
    markers[`offer.${pkg.id}.name`] = pkg.name;
    markers[`offer.${pkg.id}.price`] = formatBrl(pkg.price_cents);
    markers[`offer.${pkg.id}.quantity`] = String(pkg.quantity);
    markers[`offer.${pkg.id}.max_seconds`] = String(pkg.max_seconds);
    money.add(pkg.price_cents);
    qtyByCents[pkg.price_cents] = pkg.quantity;
    offers.push({ id: pkg.id, kind: "package", name: pkg.name, quantity: pkg.quantity, max_seconds: pkg.max_seconds,
      price: formatBrl(pkg.price_cents), included: pkg.included });
  }
  for (const surcharge of table.surcharges ?? []) {
    markers[`offer.${surcharge.id}.price`] = formatBrl(surcharge.price_cents);
    money.add(surcharge.price_cents);
    offers.push({ id: surcharge.id, kind: "surcharge", name: surcharge.name, price: `${formatBrl(surcharge.price_cents)} ${surcharge.unit}` });
  }
  const plan = table.monthly_plan;
  if (plan) {
    markers[`offer.${plan.id}.price`] = formatBrl(plan.price_cents);
    markers[`offer.${plan.id}.quantity`] = String(plan.quantity);
    money.add(plan.price_cents);
    offers.push({ id: plan.id, kind: "monthly_plan", name: plan.name, quantity: plan.quantity, max_seconds: plan.max_seconds,
      price: `${formatBrl(plan.price_cents)} ${plan.unit}`, terms: plan.terms });
  }
  for (const lead of table.lead_times ?? []) {
    markers[`offer.${lead.id}.business_days`] = String(lead.business_days);
    days.add(lead.business_days);
  }
  offers.push({ id: "lead-times", kind: "lead_times",
    rows: (table.lead_times ?? []).map((lead) => `${lead.applies_to.join(", ")}: ${lead.business_days} dias úteis ${lead.counted_from}`) });
  markers["offer.revisions.rounds_per_video"] = String(table.revisions?.rounds_per_video ?? "");
  markers["offer.payment_terms"] = table.payment_terms;
  const { timezone_label: timezoneLabel, ...hoursTable } = table.hours ?? {};
  const hours = { ...DEFAULT_HOURS, ...hoursTable, ...(timezoneLabel ? { timezoneLabel } : {}) };
  markers["hours.owner"] = hours.label;
  markers["business.name"] = table.business.name;
  markers["business.city"] = table.business.city;

  // The knowledge base keeps its offer markers, so the model learns to write them. Only the business facts render.
  const kbText = kbRaw.replaceAll("{{business.city}}", table.business.city).replaceAll("{{business.name}}", table.business.name);

  return {
    id: table.id,
    version: `${table.version}+${shortHash(jsonText + kbRaw)}`,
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
    quantity: { unitPattern: table.quantity.unit_pattern, label: table.quantity.label },
    prompt: {
      audience: table.prompt.audience, packageQuantityRule: table.prompt.package_quantity_rule,
      examplesWhere: table.prompt.examples_where, backToTopic: table.prompt.back_to_topic, scamReassurance: table.prompt.scam_reassurance,
    },
    buttons: buildButtons(table.buttons),
    buttonOrder: table.button_order.map((rule) => ({ after: rule.after ?? null, ids: [...rule.ids] })),
  };
}
