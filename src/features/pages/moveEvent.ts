// An event that was taken to another time on the calendar. It is there at once and is saved behind it. Moves wait for each
// other, because every change in the account gives the event a new version, and the next change has to name that one.
import type { NewTime } from "@unswitch/cards/tiles/react";
import { create } from "zustand";
import type { EventField } from "@shared/page-changes";
import { type CalendarSource, type EventRef, type PageAccount, type PageEvent, samePageAccount } from "@shared/pages";
import { useApp } from "@/lib/store";
import { lookAtPage, setPage } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import type { PageT } from "./usePageT";

interface Move { id: string; account: PageAccount; to: NewTime }
/** The ID an event got when its time changed. */
const became = new Map<string, string>();
const now = (id: string): string => { const next = became.get(id); return next ? now(next) : id; };
/** The version an event got when the person moved it, by the one it had. */
const renewed = new Map<string, EventRef>();
/** What a change has to name for an event that was opened before a move of it was saved. */
export const latestRef = (ref: EventRef): EventRef => { const next = renewed.get(JSON.stringify(ref)); return next ? latestRef(next) : ref; };
/** An event that goes back to an earlier time can get its earlier ID and version again. That one is the latest then, so it leads nowhere else. */
function follow<T>(steps: Map<string, T>, from: string, to: string, value: T) {
  steps.delete(to);
  if (from !== to) steps.set(from, value);
}
const useMoves = create<{ waiting: readonly Move[] }>(() => ({ waiting: [] }));
let turn: Promise<unknown> = Promise.resolve();

const eventsIn = (account: PageAccount) => useApp.getState().pages.calendar.sources.find(source => samePageAccount(source, account))?.events ?? [];
const sameTime = (a?: string, b?: string) => a === b || !!a && !!b && a.length > 10 && b.length > 10 && Date.parse(a) === Date.parse(b);
const timeOf = ({ start, end }: PageEvent): NewTime => ({ start, ...(end ? { end } : {}) });

/** The calendars with every event where the person put it, although its account doesn't know yet. */
export function useMovedEvents(): readonly CalendarSource[] {
  const sources = useApp(s => s.pages.calendar.sources), { waiting } = useMoves();
  if (!waiting.length) return sources;
  return sources.map(source => {
    const places = new Map(waiting.flatMap(({ id, account, to }) => samePageAccount(source, account) ? [[now(id), to] as const] : []));
    return places.size ? { ...source, events: source.events.map(event => { const to = places.get(event.id), { end: _end, ...rest } = event; return to ? { ...rest, ...to } : event; }) } : source;
  });
}

async function save({ id, account, to }: Move, before: NewTime) {
  const event = eventsIn(account).find(item => item.id === now(id));
  if (!event?.ref) throw new Error("This event is no longer here.");
  const only: EventField[] = [...(sameTime(before.start, to.start) ? [] : ["start" as const]), ...(sameTime(before.end, to.end) ? [] : ["end" as const])];
  const { ref, untitled, title, place: where, notes } = event;
  const known = new Set(eventsIn(account).map(item => item.id));
  setPage("calendar", await pageApi.changeEvent({ account, do: "edit", ref, only, event: { title: untitled ? "" : title, ...to, ...(where ? { place: where } : {}), ...(notes ? { notes } : {}) } }));
  // Its ID comes from its time, so a longer event keeps it and a moved one has another.
  const later = eventsIn(account), after = later.find(item => !known.has(item.id) && item.title === title && sameTime(item.start, to.start));
  if (after) follow(became, event.id, after.id, after.id);
  const { ref: next } = after ?? later.find(item => item.id === event.id) ?? {};
  if (next) follow(renewed, JSON.stringify(ref), JSON.stringify(next), next);
}

/** `say`: how the new time reads. Taking it back is a move like any other. It says when the calendar has it, and nothing if that failed. */
export function moveEvent(event: PageEvent, account: PageAccount, to: NewTime, t: PageT, say: (event: PageEvent) => string): Promise<string | undefined> {
  const move: Move = { id: event.id, account, to }, before = timeOf(event);
  useMoves.setState(({ waiting }) => ({ waiting: [...waiting, move] }));
  const saved = turn.then(() => save(move, before)).then(() => {
    const { end: _end, ...rest } = event, words = t("event.moved", { when: say({ ...rest, ...to }) });
    useApp.getState().toast(words, "ok", { run: () => {
      const there = eventsIn(account).find(item => item.id === now(event.id));
      if (there) void moveEvent(there, account, before, t, say);
    } });
    return words;
  }, (err: unknown) => {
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
