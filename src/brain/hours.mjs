// Owner hours: when a person of the team answers. Always computed in the business time zone, never in the
// server's local time zone. The business pack can override every field (holidays included). The wording is pt-BR,
// the same for any business.

export const DEFAULT_HOURS = Object.freeze({
  timezone: "America/Sao_Paulo",
  timezoneLabel: "horário de Brasília",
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
  const weekday = get("weekday").toLowerCase().slice(0, 3);
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    hour: Number(get("hour")), minute: Number(get("minute")),
    dow: DAY_KEYS.indexOf(weekday),
  };
}

const pad = (n) => String(n).padStart(2, "0");
const isoDate = (wall) => `${wall.year}-${pad(wall.month)}-${pad(wall.day)}`;
const hourMinute = (wall) => `${pad(wall.hour)}:${pad(wall.minute)}`;

function isWorkday(wall, config) {
  return config.weekdays.includes(DAY_KEYS[wall.dow]) && !(config.holidays ?? []).includes(isoDate(wall));
}

export function isOwnerHours(date, config = DEFAULT_HOURS) {
  const wall = wallClock(date, config.timezone);
  return isWorkday(wall, config) && hourMinute(wall) >= config.start && hourMinute(wall) < config.end;
}

// Calendar day arithmetic on a wall date (no time zone involved).
function addDays(wall, n) {
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + n));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), dow: date.getUTCDay(), hour: 0, minute: 0 };
}

// Next opening of the owner's hours, worded for the customer, e.g.
// "hoje, a partir das 9h", "amanhã, terça-feira, a partir das 9h",
// "na segunda-feira, 14/12, a partir das 9h". Null when inside the hours.
export function nextSlot(date, config = DEFAULT_HOURS) {
  const now = wallClock(date, config.timezone);
  const startLabel = `${Number(config.start.slice(0, 2))}h${config.start.slice(3) === "00" ? "" : config.start.slice(3)}`;
  if (isWorkday(now, config) && hourMinute(now) >= config.start && hourMinute(now) < config.end) return null;
  if (isWorkday(now, config) && hourMinute(now) < config.start) return { when: "today", text: `hoje, a partir das ${startLabel}` };
  let daysAhead = 1;
  let day = addDays(now, daysAhead);
  while (!isWorkday(day, config)) day = addDays(now, ++daysAhead);
  const name = DAY_NAMES[day.dow];
  const article = day.dow === 0 || day.dow === 6 ? "no" : "na";
  if (daysAhead === 1) return { when: "tomorrow", text: `amanhã, ${name}, a partir das ${startLabel}` };
  return { when: "later", text: `${article} ${name}, ${pad(day.day)}/${pad(day.month)}, a partir das ${startLabel}` };
}

// Wall time line for the prompt, e.g. "segunda-feira, 07/12/2026, 19:45 (horário de Brasília)". The part in
// parentheses is the pack's timezoneLabel, or the IANA time zone when the pack has no label.
export function nowLine(date, config = DEFAULT_HOURS) {
  const wall = wallClock(date, config.timezone);
  return `${DAY_NAMES[wall.dow]}, ${pad(wall.day)}/${pad(wall.month)}/${wall.year}, ${hourMinute(wall)} (${config.timezoneLabel ?? config.timezone})`;
}

// Sentence appended to any handoff text out of the owner's hours, empty inside them. Shared with the channel's own
// error text, so every handoff the customer reads says when the person answers, in the same words.
export function ownerHoursSentence(date, config = DEFAULT_HOURS) {
  if (!nextSlot(date, config)) return "";
  return `O atendimento de pessoas é ${config.label}, e ela responde ${slotFromNowText(date, config)}.`;
}

// Text of the {{hours.next_slot}} marker in pack texts. Inside the hours there is no next slot, so it says "now".
export function slotText(date, config = DEFAULT_HOURS) {
  return nextSlot(date, config)?.text ?? "agora, no horário de atendimento";
}

// Text of the {{hours.next_slot_from_now}} marker: the next slot, after "no próximo dia útil" unless it is today.
export function slotFromNowText(date, config = DEFAULT_HOURS) {
  const slot = nextSlot(date, config);
  if (!slot) return slotText(date, config);
  return slot.when === "today" ? slot.text : `no próximo dia útil, ${slot.text}`;
}
