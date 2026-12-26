// The Calendar page: every calendar in one, with its events to open, change and add to.
import type { TileContentMap } from "@unswitch/cards/tiles";
import { type NewTime, TileView } from "@unswitch/cards/tiles/react";
import { CalendarPlus } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import type { CalendarSource, PageEvent } from "@shared/pages";
import { Button } from "@/design/ui";
import { useApp } from "@/lib/store";
import { EventDialog, type FirstEvent, NewEvent, placesIn, useWhen, writable } from "./EventDialog";
import type { SetFocus } from "./focus";
import { moveEvent } from "./moveEvent";
import { type ShownAccount, usePageAccounts } from "./pageAccounts";
import { Steady } from "./Steady";
import { usePageT } from "./usePageT";

/** As it was when it was opened, so nothing that arrives meanwhile closes it or changes what the person fills in. */
type Opened = { event: PageEvent; to?: NewTime; item?: ShownAccount; can?: CalendarSource["can"] } | { first: FirstEvent };

const nextHour = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1); };

export function CalendarTile({ content, view, onView, onFocus }: { content: TileContentMap["calendar"]; view?: string; onView: (view: string) => void; onFocus: SetFocus }) {
  const t = usePageT(), when = useWhen();
  const accounts = usePageAccounts("calendar").filter(item => item.source);
  const sources = useApp(s => s.pages.calendar.sources);
  const [open, setOpen] = useState<Opened>();
  const root = useRef<HTMLDivElement>(null);
  const onRange = useCallback((from: Date, to: Date) => onFocus({ from: from.getTime(), to: to.getTime() }), [onFocus]);
  const places = placesIn(accounts, sources);
  const close = () => setOpen(undefined);
  const events: readonly PageEvent[] = content.events;
  const homeOf = (id: string) => {
    const source = sources.find(item => item.events.some(event => event.id === id));
    return { source, item: source && accounts.find(({ known }) => known.app === source.app && known.accountId === source.accountId) };
  };
  const openEvent = (id: string, to?: NewTime) => { const event = events.find(item => item.id === id), { source, item } = homeOf(id); if (event) setOpen({ event, to, item, can: source?.can }); };
  /** The account of an event that can be changed from here. */
  const changed = ({ id }: { id: string }) => { const home = homeOf(id); return events.some(event => event.id === id && event.ref) && home.item && writable(home.item) && home.source?.can?.includes("edit") ? home.item.known : undefined; };
  return <div ref={root}>
    <Steady within={root} rows=".uc-clock span"><TileView content={content} view={view} onView={onView} onRange={onRange} onPick={picked => onFocus({ picked })} onOpen={id => openEvent(id)}
      onCreate={places.length ? (start, end) => setOpen({ first: { start, end } }) : undefined}
      movable={event => !!changed(event)}
      onMove={({ id }, to) => { const account = changed({ id }), event = events.find(item => item.id === id); if (!account || !event) return;
        // Which ones it is for, and who may hear of it, is for the person to see first.
        if (event.repeats || event.guests) openEvent(id, to); else moveEvent(event, account, to, t, when); }}
      tools={places.length > 0 && <Button className="max-sm:px-3" icon={<CalendarPlus className="size-4" aria-hidden />} onClick={() => setOpen({ first: { start: nextHour() } })}>{t("event.new")}</Button>}
      eventActions={({ id }) => <Button size="sm" onClick={() => openEvent(id)}>{t("event.open")}</Button>} /></Steady>
    {places.length > 0 && view !== "month" && <p className="mt-3 text-sm text-ink-3 pointer-coarse:hidden">{t("event.hint")}</p>}
    {open && "event" in open && <EventDialog key={open.event.id} {...open} onClose={close} />}
    {open && "first" in open && <NewEvent places={places} first={open.first} onClose={close} />}
  </div>;
}
