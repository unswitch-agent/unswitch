// An event that was taken to another time on the calendar. It is there at once and is saved behind it. Moves wait for each
// other, because every change in the account gives the event a new version, and the next change has to name that one.
import type { NewTime } from "@unswitch/cards/tiles/react";
import type { EventField } from "@shared/page-changes";
import { type PageAccount, type PageEvent, samePageAccount } from "@shared/pages";
import { useApp } from "@/lib/store";
import { lookAtPage } from "./livePages";
import { setPage } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import type { PageT } from "./usePageT";

interface Move { id: string; account: PageAccount; to: NewTime }
/** The ID an event got when its time changed. */
const became = new Map<string, string>();
const now = (id: string): string => { const next = became.get(id); return next ? now(next) : id; };
const waiting: Move[] = [];
let turn: Promise<void> = Promise.resolve();

const eventsIn = (account: PageAccount) => useApp.getState().pages.calendar.sources.find(source => samePageAccount(source, account))?.events ?? [];
const sameTime = (a?: string, b?: string) => a === b || !!a && !!b && a.length > 10 && b.length > 10 && Date.parse(a) === Date.parse(b);
const timeOf = ({ start, end }: PageEvent): NewTime => ({ start, ...(end ? { end } : {}) });

/** Draws the event at its new time. */
function place({ id, account, to }: Move) {
  useApp.setState(s => ({ pages: { ...s.pages, calendar: { sources: s.pages.calendar.sources.map(source => samePageAccount(source, account)
    ? { ...source, events: source.events.map(event => { if (event.id !== now(id)) return event; const { end: _end, ...rest } = event; return { ...rest, ...to }; }) } : source) } } }));
}

async function save({ id, account, to }: Move, before: NewTime) {
  const event = eventsIn(account).find(item => item.id === now(id));
  if (!event?.ref) throw new Error("This event is no longer here.");
  const only: EventField[] = [...(sameTime(before.start, to.start) ? [] : ["start" as const]), ...(sameTime(before.end, to.end) ? [] : ["end" as const])];
  const { ref, untitled, title, place: where, notes } = event;
  const known = new Set(eventsIn(account).map(item => item.id));
  setPage("calendar", await pageApi.changeEvent({ account, do: "edit", ref, only, event: { title: untitled ? "" : title, ...to, ...(where ? { place: where } : {}), ...(notes ? { notes } : {}) } }));
  // Its ID comes from its time, so a longer event keeps it and a moved one has another.
  const after = eventsIn(account).find(item => !known.has(item.id) && item.title === title && sameTime(item.start, to.start));
  if (after) became.set(event.id, after.id);
}

/** `say`: how the new time reads. Taking it back is a move like any other. */
export function moveEvent(event: PageEvent, account: PageAccount, to: NewTime, t: PageT, say: (event: PageEvent) => string) {
  const move: Move = { id: event.id, account, to }, before = timeOf(event);
  place(move);
  waiting.push(move);
  turn = turn.then(() => save(move, before)).then(() => {
    const { end: _end, ...rest } = event;
    useApp.getState().toast(t("event.moved", { when: say({ ...rest, ...to }) }), "ok", { run: () => {
      const there = eventsIn(account).find(item => item.id === now(event.id));
      if (there) moveEvent(there, account, before, t, say);
    } });
  }, (err: unknown) => {
    place({ ...move, to: before });
    useApp.getState().toast(changeProblem(err, t), "bad");
    void lookAtPage("calendar", { force: true }).catch(() => undefined);
  }).finally(() => {
    waiting.splice(waiting.indexOf(move), 1);
    // What was moved meanwhile stays where the person put it, although the account doesn't know yet.
    waiting.forEach(place);
  });
}
