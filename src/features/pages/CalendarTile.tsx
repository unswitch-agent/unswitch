// The Calendar page: every calendar in one, with its events to open, change and add to.
import { at, dayKey, isDay, type TileContentMap } from "@unswitch/cards/tiles";
import { type NewTime, TileView } from "@unswitch/cards/tiles/react";
import { CalendarPlus } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import type { CalendarSource, PageEvent } from "@shared/pages";
import type { ScreenView } from "@shared/screen";
import { Button } from "@/design/ui";
import { askPerson } from "@/features/screen/confirm";
import { matching } from "@/features/screen/match";
import { useScreenPart } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { newTimeOf, showDay } from "./calendarVoice";
import { EventDialog, type FirstEvent, NewEvent, placesIn, useWhen, writable } from "./EventDialog";
import type { SetFocus } from "./focus";
import { moveEvent } from "./moveEvent";
import { type ShownAccount, usePageAccounts } from "./pageAccounts";
import { SkillsHere } from "./SkillsHere";
import { Steady } from "./Steady";
import { usePageT } from "./usePageT";

/** As it was when it was opened, so nothing that arrives meanwhile closes it or changes what the person fills in. */
/** `ask`: it was spoken, so the question whether to save it comes right away. */
type Opened = { event: PageEvent; to?: NewTime; ask?: true; item?: ShownAccount; can?: CalendarSource["can"] } | { first: FirstEvent };

const nextHour = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1); };

export function CalendarTile({ content, view, onView, onFocus }: { content: TileContentMap["calendar"]; view?: string; onView: (view: string) => void; onFocus: SetFocus }) {
  const t = usePageT(), when = useWhen();
  const accounts = usePageAccounts("calendar").filter(item => item.source);
  const sources = useApp(s => s.pages.calendar.sources);
  const [open, setOpen] = useState<Opened>();
  const root = useRef<HTMLDivElement>(null);
  const range = useRef<{ from: Date; to: Date }>(undefined), picked = useRef<string>(undefined);
  const onRange = useCallback((from: Date, to: Date) => { range.current = { from, to }; onFocus({ from: from.getTime(), to: to.getTime() }); }, [onFocus]);
  const places = placesIn(accounts, sources);
  const close = () => setOpen(undefined);
  const events: readonly PageEvent[] = content.events;
  const homeOf = (id: string) => {
    const source = sources.find(item => item.events.some(event => event.id === id));
    return { source, item: source && accounts.find(({ known }) => known.app === source.app && known.accountId === source.accountId) };
  };
  const openEvent = (id: string, to?: NewTime, ask?: true) => { const event = events.find(item => item.id === id), { source, item } = homeOf(id); if (event) setOpen({ event, to, ask, item, can: source?.can }); };
  /** The account of an event that can be changed from here. */
  const changed = ({ id }: { id: string }) => { const home = homeOf(id); return events.some(event => event.id === id && event.ref) && home.item && writable(home.item) && home.source?.can?.includes("edit") ? home.item.known : undefined; };
  /** What is in view comes first, then what is still to come. */
  const named = () => {
    const now = Date.now(), { from = new Date(), to = new Date() } = range.current ?? {};
    const rank = ({ start }: PageEvent) => { const time = at(start); return time >= from && time < to ? 0 : time.getTime() >= now ? 1 : 2; };
    return events.toSorted((a, b) => rank(a) - rank(b) || at(a.start).getTime() - at(b.start).getTime())
      .map(event => ({ event, words: [event.title, event.place, event.tag, when(event)], open: () => openEvent(event.id) }));
  };
  const current: ScreenView = view === "day" || view === "month" ? view : "week";
  useScreenPart({
    root: () => root.current,
    items: named,
    step: by => { const step = [...root.current?.querySelectorAll<HTMLElement>(".uc-steps .uc-step") ?? []].at(by < 0 ? 0 : -1); step?.click(); return step ? "done" : "not_here"; },
    calendar: ({ view: next, day }) => {
      if (!day) { if (next) onView(next); return "done"; }
      return showDay(root.current, day, next ?? current, onView) ? "done" : "not_found";
    },
    write: (draft, { title, start, end, place, repeat }) => {
      if (draft !== "event") return "not_here";
      if (!places.length || repeat && !places.some(({ repeats }) => repeats)) return "not_allowed";
      const whole = !!start && isDay(start);
      setOpen({ first: { title, place, repeat, whole, start: start ? at(start) : nextHour(), ...(end && isDay(end) === whole ? { end: at(end) } : {}) } });
      return "done";
    },
    move: (what, start, end) => {
      const found = what ? matching(what, named()).map(item => item.event) : events.filter(event => event.id === picked.current), [event] = found;
      if (!event) return what ? "not_found" : "not_here";
      if (found.length > 1) return "several";
      const account = changed(event), to = newTimeOf(event, start, end);
      if (!account) return "not_allowed";
      // Which ones it is for, and who may hear of it, is for the person to see first. The form asks by itself.
      if (event.repeats || event.guests) { openEvent(event.id, to, true); return "asked"; }
      showDay(root.current, dayKey(at(to.start)), current, onView);
      const { end: _end, ...rest } = event, says = when({ ...rest, ...to });
      return askPerson({
        kind: "write", app: account.app, account: homeOf(event.id).item?.name, title: event.title,
        fields: [{ label: t("event.now"), value: when(event) }, { label: t("event.newTime"), value: says }],
        run: () => moveEvent(event, account, to, t, when),
      });
    },
  });
  return <div ref={root}>
    <Steady within={root} rows=".uc-clock span"><TileView content={content} view={view} onView={onView} onRange={onRange} onPick={id => { picked.current = id; onFocus({ picked: id }); }} onOpen={id => openEvent(id)}
      onCreate={places.length ? (start, end) => setOpen({ first: { start, end } }) : undefined}
      movable={event => !!changed(event)}
      onMove={({ id }, to) => { const account = changed({ id }), event = events.find(item => item.id === id); if (!account || !event) return;
        // Which ones it is for, and who may hear of it, is for the person to see first.
        if (event.repeats || event.guests) openEvent(id, to); else void moveEvent(event, account, to, t, when); }}
      tools={places.length > 0 && <Button className="max-sm:px-3" icon={<CalendarPlus className="size-4" aria-hidden />} onClick={() => setOpen({ first: { start: nextHour() } })}>{t("event.new")}</Button>}
      eventActions={event => <><Button size="sm" onClick={() => openEvent(event.id)}>{t("event.open")}</Button><SkillsHere small items={[event]} /></>} /></Steady>
    {places.length > 0 && view !== "month" && <p className="mt-3 text-sm text-ink-3 pointer-coarse:hidden">{t("event.hint")}</p>}
    {open && "event" in open && <EventDialog key={open.event.id} {...open} onClose={close} />}
    {open && "first" in open && <NewEvent places={places} first={open.first} onClose={close} />}
  </div>;
}
