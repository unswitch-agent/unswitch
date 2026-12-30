// Finds a day and time in the words of an email, so a new event can start with them. It knows the usual ways to write one in
// the app's languages and reads nothing into the rest. The person always sees the words it went by, and decides.
import { at } from "@unswitch/cards/tiles";
import { SUPPORTED_LOCALES } from "../../../shared/brand.ts";

export interface FoundTime { start: Date; end?: Date; whole: boolean; words: string }

const MAX = 20_000, DAY = 86_400_000;
const plain = (word: string) => word.toLowerCase().replace(/\.$/, "");
const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Short names of Portuguese and Italian months that are ordinary words in English. */
const WORDS = new Set(["set", "out", "ago", "gen", "mag"]);
/** Names as each language writes them, with the number they stand for. */
function names(count: number, date: (index: number) => Date, options: Intl.DateTimeFormatOptions[]) {
  const found = new Map<string, number>();
  for (const { code } of SUPPORTED_LOCALES) for (const option of options) for (let index = 0; index < count; index++) {
    const word = plain(new Intl.DateTimeFormat(code, { ...option, timeZone: "UTC" }).format(date(index)));
    // “Quinta-feira” is mostly just “quinta”.
    for (const name of [word, word.replace(/-feira$/, "")]) if (/^\p{L}/u.test(name) && !WORDS.has(name) && !found.has(name)) found.set(name, index);
  }
  return found;
}
const MONTHS = names(12, index => new Date(Date.UTC(2026, index, 15)), [{ month: "long" }, { month: "short" }]);
/** 4 January 2026 is a Sunday. Short names are too often something else. */
const WEEKDAYS = names(7, index => new Date(Date.UTC(2026, 0, 4 + index)), [{ weekday: "long" }]);
const TOMORROW = ["tomorrow", "amanhã", "утре", "demain", "morgen", "domani", "mañana"], TODAY = ["today", "hoje", "днес", "tonight", "aujourd'hui", "aujourd’hui", "ce soir", "heute", "oggi", "stasera", "hoy"];
const any = (words: Iterable<string>) => `(?:${[...words].sort((a, b) => b.length - a.length).map(escaped).join("|")})`;

/** An hour, and after it minutes, a half of the day, or a word for “hours”. */
const CLOCK = String.raw`(\d{1,2})(?:(?::|\s?[hH](?:\s(?=\d))?|\.)([0-5]\d)(?!\d|[.:/]\d))?\s*(?:([ap]\.?\s?m\b\.?)|(h(?:oras|eures?|s)?\b|Uhr\b|ore\b|ч\.?(?!\p{L})))?`;
const ZONE = String.raw`(?:\s*(?:UTC|GMT|[A-Z]{2,4}T)\b(?:[+-]\d{1,2})?)?`;
const BEFORE = String.raw`(?<![\p{L}\d.:/-])`;
const SINGLE = new RegExp(BEFORE + CLOCK + ZONE, "gu");
const RANGE = new RegExp(String.raw`${BEFORE}${CLOCK}\s*(?:-|–|—|to|until|till|às|as|a|até|до|à|bis|alle|fino alle|a las|hasta las)\s*${CLOCK}${ZONE}`, "gu");
const YEAR = String.raw`(?:,?\s+(?:de\s+)?(\d{4})(?!\d))?`;
const DATES: [RegExp, (parts: string[], sent: Date) => Date | undefined][] = [
  [/(?<![\d-])(\d{4})-(\d\d)-(\d\d)(?!\d)/gu, ([, year, month, day]) => real(Number(year), Number(month) - 1, Number(day))],
  [new RegExp(String.raw`(?<![\p{L}\d.:/])(\d{1,2})(?:st|nd|rd|th|er|º|\.)?\s+(?:de\s+|of\s+)?(${any(MONTHS.keys())})\.?(?!\p{L})${YEAR}`, "giu"), ([, day, month = "", year], sent) => named(Number(day), month, year, sent)],
  [new RegExp(String.raw`(?<!\p{L})(${any(MONTHS.keys())})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])${YEAR}`, "giu"), ([, month = "", day, year], sent) => named(Number(day), month, year, sent)],
  // Which of the two is the month is only certain when the other can't be one.
  [/(?<![\d./])(\d{1,2})[./](\d{1,2})[./](\d{4})(?!\d)/gu, ([, first, second, year]) => Number(first) > 12 ? real(Number(year), Number(second) - 1, Number(first)) : Number(second) > 12 || first === second ? real(Number(year), Number(first) - 1, Number(second)) : undefined],
];
/** These mean a day only next to a time. */
const LOOSE: [RegExp, (parts: string[], sent: Date) => Date | undefined][] = [
  [new RegExp(String.raw`(?<!\p{L})(${any([...TOMORROW, ...TODAY])})(?!\p{L})`, "giu"), ([, word = ""], sent) => day(sent, TOMORROW.includes(plain(word)) ? 1 : 0)],
  [new RegExp(String.raw`(?<!\p{L})(${any(WEEKDAYS.keys())})\.?(?![\p{L}-])`, "giu"), ([, word = ""], sent) => day(sent, ((WEEKDAYS.get(plain(word)) ?? 0) - sent.getDay() + 7) % 7 || 7)],
];

const day = (from: Date, days: number) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
function real(year: number, month: number, date: number): Date | undefined {
  const found = new Date(year, month, date);
  return found.getMonth() === month && found.getDate() === date ? found : undefined;
}
/** Without a year it is the next one after the email was sent. */
function named(date: number, month: string, year: string | undefined, sent: Date): Date | undefined {
  const index = MONTHS.get(plain(month));
  if (index === undefined) return;
  if (year) return real(Number(year), index, date);
  const found = real(sent.getFullYear(), index, date);
  return found && found.getTime() < day(sent, 0).getTime() ? real(sent.getFullYear() + 1, index, date) : found;
}

type Parts = readonly (string | undefined)[];
/** Minutes since midnight. A number alone is only a time when `sure`, because of what it stands next to. */
function minutes([hour, minute, half, unit]: Parts, sure = false): number | undefined {
  const value = Number(hour);
  if (value > (half ? 12 : 23) || half && value < 1 || !sure && minute === undefined && !half && !unit) return;
  return (half ? value % 12 + (/^p/i.test(half) ? 12 : 0) : value) * 60 + Number(minute ?? 0);
}
interface Clock { from: number; until: number; start: number; end?: number }
function clocksIn(text: string): Clock[] {
  const at = (found: RegExpExecArray) => ({ from: found.index, until: found.index + found[0].trimEnd().length });
  const ranges = [...text.matchAll(RANGE)].flatMap((found): Clock[] => {
    const first = found.slice(1, 5), last = found.slice(5, 9), end = minutes(last);
    // “3 to 4 pm” says the half of the day once.
    const start = minutes([first[0], first[1], first[2] ?? last[2], first[3]], end !== undefined);
    return start === undefined || end === undefined || end <= start ? [] : [{ ...at(found), start, end }];
  });
  const single = [...text.matchAll(SINGLE)].flatMap((found): Clock[] => {
    const start = minutes(found.slice(1, 5)), place = at(found);
    return start === undefined || ranges.some(range => place.from < range.until && place.until > range.from) ? [] : [{ ...place, start }];
  });
  return [...ranges, ...single];
}

/** Only what the sender wrote now: an answer also carries what it answers, with dates of its own. */
function ownWords(text: string): string {
  const lines = text.slice(0, MAX).split("\n");
  const quoted = lines.findIndex((line, index) => /^\s*(?:>|-{3,}|_{8,})/.test(line) || /(?:wrote|escreveu|написа|a écrit|schrieb.{0,80}|ha scritto|escribió)\s*:\s*$/i.test(line)
    || /^\s*\*?(?:from|de|от|von|da)\s*:/i.test(line) && /^\s*\*?(?:sent|date|to|enviad|data|para|изпратен|дата|до|envoyé|objet|à\s*:|gesendet|datum|an\s*:|inviato|a\s*:|fecha)/i.test(lines[index + 1] ?? ""));
  return (quoted < 0 ? lines : lines.slice(0, quoted)).join("\n");
}

/** The first day to come that has a time next to it, or else the first day to come. `sent`: what “tomorrow” is counted from. */
export function timeInMail(subject: string, text: string, sent: Date, now: Date): FoundTime | undefined {
  let bare: FoundTime | undefined;
  for (const part of [subject, ownWords(text)]) {
    const clocks = clocksIn(part);
    const found = [...DATES.map(item => [...item, false] as const), ...LOOSE.map(item => [...item, true] as const)]
      .flatMap(([pattern, read, loose]) => [...part.matchAll(pattern)].map(match => ({ from: match.index, until: match.index + match[0].length, date: read([...match], sent), loose })))
      .sort((a, b) => a.from - b.from);
    for (const { from, until, date, loose } of found) {
      if (!date || date.getTime() < day(now, 0).getTime() || date.getTime() - now.getTime() > 800 * DAY) continue;
      // “24 December at 15:00”, or “15:00 on 24 December”. A new line or sentence is about something else.
      const near = clocks.map(clock => ({ clock, gap: clock.from >= until ? part.slice(until, clock.from) : part.slice(clock.until, from) }))
        .filter(({ clock, gap }) => (clock.from >= until || clock.until <= from) && gap.length <= 24 && !/\n\s*\n|[.!?]\s|\d/.test(gap)).sort((a, b) => a.gap.length - b.gap.length)[0]?.clock;
      const start = near && new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, near.start);
      if (near && start && start > now) {
        const words = part.slice(Math.min(from, near.from), Math.max(until, near.until)).replace(/\s+/g, " ");
        return { start, ...(near.end === undefined ? {} : { end: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, near.end) }), whole: false, words };
      }
      if (!near && !loose) bare ??= { start: at(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`), whole: true, words: part.slice(from, until).replace(/\s+/g, " ") };
    }
  }
  return bare;
}
