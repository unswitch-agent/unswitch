// When an event is, as people write it. The card a chat shows for a calendar change and the broker's own card both use this.
import { interpolate, type Variables } from "./i18n.ts";
import { labelsForLocale } from "./messages.ts";

/** Days such as 2027-01-21, with the end on the day after, instants, or clock times when their zone is not known here. */
export interface EventTimes {
  start: string;
  end?: string;
  /** The time zone the event names, whether or not it is known here. */
  zone?: string;
}

const DAY = 86_400_000;
/** Someone who reads a date without its year takes the nearest one, so the year is left out only this close to today. */
const NEAR = 182 * DAY;

/** `fixed`: the same day or clock time wherever it is read. */
interface Moment { at: number; day: boolean; fixed: boolean }
export function moment(text: string): Moment | undefined {
  const day = /^\d{4}-\d\d-\d\d$/.test(text);
  if (!day && !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(text)) return;
  const fixed = day || !/(?:Z|[+-]\d\d:?\d\d)$/.test(text);
  const at = Date.parse(fixed && !day ? text + "Z" : text);
  // February 31 is read as a day in March.
  if (!Number.isFinite(at) || fixed && !new Date(at).toISOString().startsWith(text.slice(0, 10))) return;
  return { at, day, fixed };
}

/**
 * When an event is, in the language and time zone of the person: "Thursday, January 21, 2:00 to 2:45 PM".
 * `here`: whose clock to use. The default is this device's.
 */
export function eventTime({ start, end, zone }: EventTimes, locale: string, now = Date.now(), here?: string): string {
  const words = inWords({ start, end }, locale, now, here), first = moment(start);
  return zone && first?.fixed && !first.day ? `${words} (${zone})` : words;
}

function inWords({ start, end }: EventTimes, locale: string, now: number, here: string | undefined): string {
  const labels = labelsForLocale(locale), t = (key: "allDay" | "days" | "times", vars: Variables) => interpolate(labels[`connector.calendar.${key}`], vars);
  const from = moment(start), until = end === undefined ? from : moment(end);
  // Not a time that can be read here, so it is shown the way it was written.
  if (!from || !until) return [start, end].filter(Boolean).join(" → ");
  const whole = from.day && until.day;
  const last = whole && until.at > from.at ? { ...until, at: until.at - DAY } : until;
  const year = [from, last].some(({ at }) => Math.abs(at - now) > NEAR), seconds = [from, last].some(({ at }) => at % 60_000);
  const format = ({ fixed }: Moment, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, timeZone: fixed ? "UTC" : here });
  const day = (one: Moment) => format(one, { weekday: "long", month: "long", day: "numeric", ...(year ? { year: "numeric" } : {}) }).format(one.at);
  const clock = (one: Moment) => format(one, { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
  const days = [day(from), day(last)], sameDay = days[0] === days[1];
  if (whole) return t("allDay", { day: sameDay ? day(from) : t("days", { start: day(from), end: day(last) }) });
  const full = (one: Moment) => one.day ? day(one) : `${day(one)}, ${clock(one).format(one.at)}`;
  if (from.at === last.at) return full(from);
  if (!sameDay || from.fixed !== last.fixed || from.day || last.day) return t("days", { start: full(from), end: full(last) });
  // The language decides what both times share, such as one PM. The dash between them becomes a word.
  const parts = clock(from).formatRangeToParts(from.at, last.at), dash = parts.findIndex(part => part.type === "literal" && /[–-]/.test(part.value));
  const words = (some: typeof parts) => some.map(part => part.value).join("");
  return `${day(from)}, ${dash < 0 ? words(parts) : t("times", { start: words(parts.slice(0, dash)), end: words(parts.slice(dash + 1)) })}`;
}
