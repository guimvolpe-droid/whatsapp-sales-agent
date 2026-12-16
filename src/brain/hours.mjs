// Owner hours: when a person of the team answers. Always computed in the business time zone, never in the
// server's local time zone. The business pack can override every field (holidays included).

export const DEFAULT_HOURS = Object.freeze({
  timezone: "America/Sao_Paulo",
  weekdays: ["mon", "tue", "wed", "thu", "fri"],
  start: "09:00",
  end: "18:00",
  label: "em dias úteis, das 9h às 18h, no horário de Brasília",
  holidays: [],
});

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

// Wall clock parts of an instant in a time zone.
export function wallClock(date, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const wd = get("weekday").toLowerCase().slice(0, 3);
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    hour: Number(get("hour")), minute: Number(get("minute")),
    dow: DAY_KEYS.indexOf(wd),
  };
}

const pad = (n) => String(n).padStart(2, "0");
const ymd = (w) => `${w.year}-${pad(w.month)}-${pad(w.day)}`;
const hm = (w) => `${pad(w.hour)}:${pad(w.minute)}`;

function isWorkday(w, cfg) {
  return cfg.weekdays.includes(DAY_KEYS[w.dow]) && !(cfg.holidays ?? []).includes(ymd(w));
}

export function isOwnerHours(date, cfg = DEFAULT_HOURS) {
  const w = wallClock(date, cfg.timezone);
  return isWorkday(w, cfg) && hm(w) >= cfg.start && hm(w) < cfg.end;
}

// Calendar day arithmetic on a wall date (no time zone involved).
function addDays(w, n) {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), dow: d.getUTCDay(), hour: 0, minute: 0 };
}

// Next opening of the owner's hours, worded for the customer, e.g.
// "hoje, a partir das 9h", "amanhã, terça-feira, a partir das 9h",
// "na segunda-feira, 14/12, a partir das 9h". Null when inside the hours.
export function nextSlot(date, cfg = DEFAULT_HOURS) {
  const now = wallClock(date, cfg.timezone);
  const startH = `${Number(cfg.start.slice(0, 2))}h${cfg.start.slice(3) === "00" ? "" : cfg.start.slice(3)}`;
  if (isWorkday(now, cfg) && hm(now) >= cfg.start && hm(now) < cfg.end) return null;
  if (isWorkday(now, cfg) && hm(now) < cfg.start) return { when: "today", text: `hoje, a partir das ${startH}` };
  let n = 1;
  let d = addDays(now, n);
  while (!isWorkday(d, cfg)) d = addDays(now, ++n);
  const name = DAY_NAMES[d.dow];
  const article = d.dow === 0 || d.dow === 6 ? "no" : "na";
  if (n === 1) return { when: "tomorrow", text: `amanhã, ${name}, a partir das ${startH}` };
  return { when: "later", text: `${article} ${name}, ${pad(d.day)}/${pad(d.month)}, a partir das ${startH}` };
}

// Wall time line for the prompt, e.g. "segunda-feira, 07/12/2026, 19:45 (horário de Brasília)".
export function nowLine(date, cfg = DEFAULT_HOURS) {
  const w = wallClock(date, cfg.timezone);
  return `${DAY_NAMES[w.dow]}, ${pad(w.day)}/${pad(w.month)}/${w.year}, ${hm(w)} (horário de Brasília)`;
}

// Sentence appended to any handoff text out of the owner's hours, empty inside them. Shared with the channel's own
// error text, so every handoff the customer reads says when the person answers, in the same words.
export function ownerHoursSentence(date, cfg = DEFAULT_HOURS) {
  const slot = nextSlot(date, cfg);
  if (!slot) return "";
  const when = slot.when === "today" ? slot.text : `no próximo dia útil, ${slot.text}`;
  return `O atendimento de pessoas é ${cfg.label}, e ela responde ${when}.`;
}
