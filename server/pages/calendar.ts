// The Calendar page's events, from about a month back to three months ahead.
import { createHash } from "node:crypto";
import { MAX_NOTES } from "../../shared/page-changes.ts";
import { accountOnly, type CalendarSource, MAX_PAGE_EVENTS, type PageAccount, type PageEvent } from "../../shared/pages.ts";
import { translator } from "../../shared/messages.ts";
import { calDavCan, calDavRange } from "../connectors/direct/caldav-page.ts";
import type { Occurrence } from "../connectors/direct/calendar-occurrences.ts";
import { macCalendarRange } from "../connectors/direct/mac-calendar.ts";
import { listDirectSecrets } from "../connectors/direct/store.ts";
import { user } from "../store/db.ts";
import { hostedReader } from "./hosted.ts";
import { hostedCalendar } from "./hosted-calendar.ts";
import { type Look, pageRefresher } from "./refresh.ts";
import { calendarShelf } from "./shown-accounts.ts";

const DAY = 86_400_000, BACK = 31, AHEAD = 92;

const previousDay = (day: string) => new Date(Date.parse(day + "T00:00:00Z") - DAY).toISOString().slice(0, 10);

/** One event as an account gave it, with what a change to it would need. */
type Row = Omit<Occurrence, "occurrence"> & Pick<PageEvent, "ref" | "kept" | "fixed" | "link" | "guests"> & { watchID?: string };
type Found = { rows: Row[]; partial?: boolean } & Pick<CalendarSource, "can" | "calendars">;

const MAX_LINE = 500;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const line = (value: string) => value.replace(/\s+/g, " ").trim();

function shown(rows: readonly Row[], account: PageAccount, untitled: string, now: number): { events: PageEvent[]; partial: boolean } {
  const when = (value: string) => new Date(value).getTime();
  const events = rows.map(({ uid, title, start, end, place = "", notes = "", ref, kept = ref, watchID, fixed, link, repeats, alone, guests }): PageEvent => {
    // Calendars end a whole-day event on the morning after it. The page wants its last day.
    const last = end && start.length === 10 && end.length === 10 ? previousDay(end) : end;
    const name = line(title), where = line(place), words = notes.replace(/\r\n?/g, "\n").trim();
    // What isn't shown in full, or has no fixed place in time, can't be put back the way it was.
    const whole = name.length <= MAX_LINE && where.length <= MAX_LINE && words.length <= MAX_NOTES && (start.length === 10 || start.endsWith("Z"));
    const itself = ref && ("url" in ref ? [ref.url, ref.occurrence] : watchID);
    return {
      id: digest([account, uid, start]),
      title: name.slice(0, MAX_LINE) || untitled, ...(name ? {} : { untitled: true }), start,
      ...(last && last > start ? { end: last } : {}), ...(where ? { place: where.slice(0, MAX_LINE) } : {}), ...(words ? { notes: words.slice(0, MAX_NOTES) } : {}),
      ...(link ? { link } : {}), ...(repeats ? { repeats: alone ? "alone" : "series" } : {}), ...(guests ? { guests } : {}),
      ...(ref && whole ? { ref, ...(itself ? { identity: digest([account, itself]) } : {}) } : { fixed: fixed ?? "calendar", ...(kept ? { kept } : {}) }),
    };
  }).sort((a, b) => when(a.start) - when(b.start));
  if (events.length <= MAX_PAGE_EVENTS) return { events, partial: false };
  // What is coming matters more than what has been.
  const next = events.findIndex(event => when(event.end ?? event.start) >= now - DAY);
  const from = Math.max(0, Math.min(next < 0 ? events.length : next, events.length - MAX_PAGE_EVENTS));
  return { events: events.slice(from, from + MAX_PAGE_EVENTS), partial: true };
}

export function calendarSecret(account: PageAccount) {
  const { app } = account;
  if (app !== "mac-calendar" && app !== "icloud-calendar" && app !== "caldav-calendar") throw new Error("This account has no calendar.");
  const secret = listDirectSecrets(app).find(item => item.id === account.accountId && item.connectedAt === account.connectedAt);
  if (!secret) throw new Error("This account is no longer connected.");
  return { app, secret };
}

async function found(userId: string, { account, signal, run }: Look, now: number): Promise<Found> {
  const from = new Date(now - BACK * DAY), to = new Date(now + AHEAD * DAY);
  if (account.app === "google-calendar" || account.app === "outlook") {
    const { app } = account;
    const { rows, partial } = await run(() => hostedCalendar(app, hostedReader(userId, account.accountId, signal), from, to));
    return { rows, partial, can: app === "google-calendar" ? ["create", "repeat"] : [] };
  }
  const { app, secret } = calendarSecret(account);
  if (app === "mac-calendar") {
    const { authorize, read } = macCalendarRange(secret, from, to);
    const { events, repeats: canRepeat } = await run(read, authorize);
    return { can: ["create", "edit", "delete", ...(canRepeat ? ["repeat" as const] : [])], rows: events.map(({ key, version, summary, start, end, location, editable, watchID, change = editable, repeats, series, guests }) => ({
      uid: key, ...(watchID ? { watchID } : {}), title: summary === "(untitled event)" ? "" : summary, start, end, place: location,
      ...(repeats ? { repeats: true as const, ...(repeats === "alone" ? { alone: true as const } : {}) } : {}), ...(guests ? { guests: { count: guests } } : {}),
      // An older helper says nothing about repeats and guests. Then only an event without either can be changed.
      ...(change ? { ref: { key, version, start, ...(series ? { series } : {}) } } : { kept: { key, version, start }, fixed: guests ? "invited" as const : repeats || watchID ? "calendar" as const : "repeats" as const }),
    })) };
  }
  const { authorize, read } = calDavRange(app, secret, from, to);
  const { rows, calendars, usual } = await run(read, authorize);
  return {
    can: calDavCan(secret), calendars: calendars.sort((a, b) => Number(b.url === usual) - Number(a.url === usual)).slice(0, 50),
    rows,
  };
}

export const refreshCalendar = pageRefresher(calendarShelf, async (userId, look, now): Promise<CalendarSource> => {
  const { rows, partial, can, calendars } = await found(userId, look, now);
  const { events, partial: cut } = shown(rows, look.account, translator(user(userId).settings.locale)("pages.untitled"), now);
  return { ...accountOnly(look.account), events, ...(can ? { can } : {}), ...(calendars ? { calendars } : {}), ...(partial || cut ? { partial: true } : {}) };
});
