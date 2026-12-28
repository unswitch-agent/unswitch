// An event that was taken to another time on the calendar. It is there at once and is saved behind it. Moves wait for each
// other, because every change in the account gives the event a new version, and the next change has to name that one.
import type { NewTime } from "@unswitch/cards/tiles/react";
import { create } from "zustand";
import type { EventField } from "@shared/page-changes";
import { type CalendarPage, type CalendarSource, type EventRef, type PageAccount, type PageEvent, samePageAccount } from "@shared/pages";
import { ApiError } from "@/lib/api";
import { registerLogoutCleanup, sameSession, useApp } from "@/lib/store";
import { lookAtPage, setPage } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import type { PageT } from "./usePageT";

interface Move { event: PageEvent; account: PageAccount; to: NewTime }
/** The ID comes from the time an event is at, so an event that moves has another one afterwards. */
const nameOf = ({ identity, id }: PageEvent) => identity ?? id;
/** What the person's own moves made of an event: every version it had before them, the one it got last, and where that one is. */
interface Moved { was: ReadonlySet<string>; ref: EventRef; at: NewTime }
const ownMoves = new Map<string, Moved>();
const useMoves = create<{ waiting: readonly Move[] }>(() => ({ waiting: [] }));
let turn: Promise<unknown> = Promise.resolve();
registerLogoutCleanup(() => { ownMoves.clear(); useMoves.setState({ waiting: [] }); turn = Promise.resolve(); });

const versionOf = (ref: EventRef) => JSON.stringify(ref);
const sameTime = (a?: string, b?: string) => a === b || !!a && !!b && a.length > 10 && b.length > 10 && Date.parse(a) === Date.parse(b);
const timeOf = ({ start, end }: NewTime): NewTime => ({ start, ...(end ? { end } : {}) });
/** The event as its account has it now. Nothing when it is gone, or when two of them could be meant. */
export function inCalendar(event: PageEvent, account: PageAccount): PageEvent | undefined {
  const source = useApp.getState().pages.calendar.sources.find(item => samePageAccount(item, account));
  const found = source?.events.filter(item => nameOf(item) === nameOf(event)) ?? [];
  return found.length === 1 ? found[0] : undefined;
}

/**
 * What a change has to name for an event that was opened before a move of it was saved. Once the calendar shows anything but
 * what that move made, it is the version the person saw, and the account says whether that one is still there.
 */
export function latestRef(seen: EventRef, event: PageEvent, account: PageAccount): EventRef {
  const own = ownMoves.get(nameOf(event)), now = inCalendar(event, account)?.ref;
  return own?.was.has(versionOf(seen)) && now && versionOf(now) === versionOf(own.ref) ? own.ref : seen;
}

/** Nothing that the page shows of an event is different. */
function looksSame(a: PageEvent, b: PageEvent) {
  const words = ({ title, untitled, place, notes, repeats, guests }: PageEvent) => JSON.stringify([title, untitled, place, notes, repeats, guests]);
  return sameTime(a.start, b.start) && sameTime(a.end, b.end) && words(a) === words(b);
}

/** How often a change goes out again. A look that was already on its way can still have the old version, so once isn't enough. */
const AGAIN = 2;
/**
 * Sends a change of an event the person saw. A calendar that syncs gives an event a new version by itself, often a moment after
 * a change, and refuses the one this page knows. Then the page looks again, and the change goes out under the new version as long
 * as the event still looks the same. Anything else about it that is different is for the person to see first.
 */
export async function sendChange(seen: PageEvent, account: PageAccount, first: EventRef, here: () => boolean, send: (ref: EventRef) => Promise<CalendarPage>): Promise<{ page: CalendarPage; ref: EventRef }> {
  for (let ref = first, left = AGAIN; ; left--) {
    try {
      return { page: await send(ref), ref };
    } catch (err) {
      if (!left || !here() || !(err instanceof ApiError) || err.status !== 404) throw err;
      await lookAtPage("calendar", { force: true }).catch(() => { throw err; });
      const now = here() ? inCalendar(seen, account) : undefined;
      if (!now?.ref || !looksSame(now, seen)) throw err;
      ref = now.ref;
    }
  }
}

/** The calendars with every event where the person put it, although its account doesn't know yet. */
export function useMovedEvents(): readonly CalendarSource[] {
  const sources = useApp(s => s.pages.calendar.sources), { waiting } = useMoves();
  if (!waiting.length) return sources;
  return sources.map(source => {
    const places = new Map(waiting.flatMap(({ event, account, to }) => samePageAccount(source, account) ? [[nameOf(event), to] as const] : []));
    return places.size ? { ...source, events: source.events.map(event => { const to = places.get(nameOf(event)), { end: _end, ...rest } = event; return to ? { ...rest, ...to } : event; }) } : source;
  });
}

/** Where the event was, and whether it is certain that it can go back there. Nothing once the window was locked. */
async function save({ event, account, to }: Move, here: () => boolean): Promise<{ before: NewTime; certain: boolean } | undefined> {
  if (!here()) return;
  const there = inCalendar(event, account), known = event.ref && latestRef(event.ref, event, account);
  // What someone else changed meanwhile is for the person to see first.
  if (!there?.ref || !event.ref || !known || versionOf(there.ref) !== versionOf(known) && !looksSame(there, event)) throw new ApiError("This event changed or moved.", 404);
  const only: EventField[] = [...(sameTime(there.start, to.start) ? [] : ["start" as const]), ...(sameTime(there.end, to.end) ? [] : ["end" as const])];
  const { untitled, title, place: where, notes } = there, name = nameOf(there);
  const { page, ref } = await sendChange(there, account, there.ref, here, ref =>
    pageApi.changeEvent({ account, do: "edit", ref, only, event: { title: untitled ? "" : title, ...to, ...(where ? { place: where } : {}), ...(notes ? { notes } : {}) } }));
  if (!here()) return;
  setPage("calendar", page);
  const after = inCalendar(event, account), next = after && sameTime(after.start, to.start) && (!to.end || sameTime(after.end, to.end)) ? after.ref : undefined;
  const own = ownMoves.get(name), was = own && versionOf(own.ref) === versionOf(there.ref) ? own.was : [];
  if (after && next) ownMoves.set(name, { was: new Set([...was, ...[event.ref, there.ref, ref].map(versionOf)]), ref: next, at: timeOf(after) });
  else ownMoves.delete(name);
  return { before: timeOf(there), certain: !!next };
}

/** `say`: how the new time reads. Taking it back is a move like any other. It says when the calendar has it, and nothing if that failed. */
export function moveEvent(event: PageEvent, account: PageAccount, to: NewTime, t: PageT, say: (event: PageEvent) => string): Promise<string | undefined> {
  const move: Move = { event, account, to }, here = sameSession();
  useMoves.setState(({ waiting }) => ({ waiting: [...waiting, move] }));
  const saved = turn.then(() => save(move, here)).then(done => {
    if (!done) return;
    const { before, certain } = done;
    const { end: _end, ...rest } = event, words = t("event.moved", { when: say({ ...rest, ...to }) });
    useApp.getState().toast(words, "ok", certain ? { run: () => {
      const there = inCalendar(event, account), own = ownMoves.get(nameOf(event));
      // Only from where the person put it last. Moved by someone else, it stays there.
      if (there && own && sameTime(there.start, own.at.start) && sameTime(there.end, own.at.end)) void moveEvent(there, account, before, t, say);
      else useApp.getState().toast(t("change.gone"), "bad");
    } } : undefined);
    return words;
  }, (err: unknown) => {
    if (!here()) return;
    useApp.getState().toast(changeProblem(err, t), "bad");
    void lookAtPage("calendar", { force: true }).catch(() => undefined);
    return undefined;
  }).finally(() => {
    // What was moved meanwhile stays where the person put it. This one is there now, or back where it was.
    useMoves.setState(({ waiting }) => ({ waiting: waiting.filter(other => other !== move) }));
  });
  turn = saved;
  return saved;
}
